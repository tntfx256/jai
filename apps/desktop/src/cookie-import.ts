import { createHash } from "node:crypto";
import {
  ChromeCookiesError,
  FIRST_HASHED_VERSION,
  decrypt,
  kindOf,
  listSites,
  readChromePassword,
} from "./chrome-cookies.ts";
import type { ChromeCookieRead, ChromeCookies, CryptoDeps, RunBuffer } from "./chrome-cookies.ts";
import {
  ChromeProfilesError,
  chromeCookiesPath,
  listChromeProfiles,
  validProfileId,
} from "./chrome-profiles.ts";
import type { ChromeProfilesEnv } from "./chrome-profiles.ts";
import { encodeCookiePath, mapCookie, removalUrl, siteOf } from "./cookie-map.ts";
import type { CookieDetails, SourceCookie } from "./cookie-map.ts";

/**
 * Importing a person's Chrome cookies into the Browser's cookie store: every site of one Chrome profile, with no choosing of sites. The
 * window asks in three steps (what there is to import from, a scan of one profile for its sites and counts, and the import), can Cancel,
 * and is told how far an import has got. Everything the window is given is a site, a count or a code, and (from `sources()`, by design) the
 * names Chrome shows for its profiles. A cookie's name and value, a key and a path on disk are never in an answer, an event, an error or a
 * log line, and neither is a profile's name apart from that one answer.
 *
 * What it does, and why:
 * - **The key is asked for only when it is needed.** A scan reads no encrypted value. An import asks the Keychain once, and only when the
 *   profile has an encrypted (`v10`) value; a profile whose values are all plain needs no key. Every `v10` row of that one profile is
 *   decrypted, and no other profile's file is opened.
 * - **One job at a time.** A scan or an import that starts while another runs is told `busy`. An import reads the file again, so
 *   nothing is carried from the scan: the scan is a summary for the person to see before they click Import.
 * - **A site's cookies are set, then the stale ones removed (D7).** Every mapped cookie is set first. Only if every one was taken, the
 *   cookies the site had that the import does not carry are removed, so a re-import replaces a site's cookies. A cookie is removed by
 *   address and name (`removalUrl`), which also takes a same-named cookie that address is sent: so a removal that would take another
 *   site's cookie is skipped and counted as left (`staleLeft`), judged from a read of the cookies of that name made just before the removal
 *   (a page or an agent may have set one since the import began), and after any removal the site's cookies are read again and any imported
 *   cookie the removal took is set again. There is no snapshot and restore. The store is read once, whole, when the import starts and
 *   kept (names, domains and paths only, never a value) as a list of cookies per site, which each site then updates from one read of its
 *   own: a profile can hold thousands of sites, and a whole-store read for each would be thousands of reads of tens of thousands of
 *   cookies. A site's HttpOnly cookie is removed to make room for an imported one only when the store refused the set for that reason
 *   (its message names the HttpOnly rule) and the imported cookie is not itself HttpOnly.
 * - **A site that imported nothing says whether its cookies may have changed.** What each walked site held when the import began is kept in
 *   memory as a key and a digest of each cookie's value (`fingerprint`), and a site that imported nothing is compared with it after the whole
 *   walk (a page or an agent may change a site's cookies while later sites are walked): `changed` when they differ (a cookie removed to
 *   make room shows so) or the store cannot be read, and when a set resolved and is not read back, which a comparison cannot see. The digests
 *   are not returned, logged or sent.
 * - **One clock for an import.** What the scan counts, the sites that are walked and what each cookie maps to are judged at one time, so a
 *   cookie that expires while the sites are walked is still the cookie its site was counted for.
 * - **A session cookie is imported with a lifetime** (`SESSION_LIFETIME_SECONDS`, Chromium's own limit): Electron cannot keep a session
 *   cookie across a restart, so one imported without an expiry would be gone at the next quit.
 * - **Cancel** ends a wait for the Keychain at once (nothing was read) and is checked between sites, never inside one.
 *
 * Plaintext values are JavaScript strings for as long as the import runs and cannot be zeroed: the references are dropped when it ends.
 * The whole profile's cookies are held at once, as the decrypted values of every row; no limit is set on how many (a profile of tens of
 * thousands of cookies is some tens of megabytes).
 */

/** Chromium limits a cookie's lifetime to 400 days, so this is the longest an imported session cookie can last. */
export const SESSION_LIFETIME_SECONDS = 400 * 86_400;

/** A cookie as the store lists it: what the import reads to match, never to return. Electron's `Cookie` has more. */
export type ImportCookie = {
  name: string;
  /** Read to tell whether a site holds what it held before (`fingerprint`): never kept, returned or logged. */
  value?: string;
  domain?: string;
  hostOnly?: boolean;
  path?: string;
  httpOnly?: boolean;
};
/** Electron's `session.cookies`, as far as the import uses it. */
export type ImportCookies = {
  /** `domain` limits the answer to cookies of that domain and its subdomains, `name` to cookies of that name, as Electron's filter does. */
  get(filter: { domain?: string; name?: string }): Promise<ImportCookie[]>;
  set(details: CookieDetails): Promise<void>;
  remove(url: string, name: string): Promise<void>;
  flushStore(): Promise<void>;
};

export type ImportProgress =
  | { phase: "keychain" }
  | { phase: "site"; site: string; index: number; total: number };

export type CookieImportDeps = {
  chromeProfilesEnv: ChromeProfilesEnv;
  chromeCookies: Pick<ChromeCookies, "read">;
  /** The Keychain runner (keychain-runner.ts), bound to the import's abort signal. */
  keychain: (signal: AbortSignal) => RunBuffer;
  cookies: ImportCookies;
  nowSeconds(): number;
  emit(progress: ImportProgress): void;
  /** A fixed code and counts, never a name or a value. */
  log(code: string, counts?: Record<string, number>): void;
  /** Whether the Browser's cookies are encrypted at rest here: not in a run from source. */
  encrypted: boolean;
  /** Replaces the crypto `decrypt` uses: a test counts the deciphers. */
  crypto?: CryptoDeps;
};

export type ScanSite = {
  site: string;
  /** Cookies that map to a cookie JAI Browser takes. */
  importable: number;
  total: number;
  /** Cookies with no expiry (imported with a lifetime of `SESSION_LIFETIME_SECONDS`). */
  session: number;
  /** Cookies this reader cannot decrypt (`v11` and unknown prefixes) or whose value is not UTF-8. */
  unreadable: number;
};
export type ScanTotals = {
  sites: number;
  total: number;
  importable: number;
  session: number;
  unreadable: number;
};
export type ScanFailureCode =
  | "not-installed"
  | "no-cookie-file"
  | "file-in-use"
  | "unreadable"
  | "blocked"
  | "too-old"
  | "busy"
  | "bad-request"
  | "failed";
export type ScanResult =
  | {
      ok: true;
      sites: ScanSite[];
      totals: ScanTotals;
      /** Whether an import will ask the Keychain for Chrome's key: the profile has an encrypted (`v10`) value. The window shows its guidance only then. */
      needsKey: boolean;
    }
  | { ok: false; code: ScanFailureCode };

/**
 * `ok`: everything the site had was imported (cookies that had already expired are not counted against it). `partial`: some was not.
 * `none`: nothing to set, every row being expired, partitioned or otherwise left out, and the site's cookies in the store untouched.
 * `failed`: the store refused every cookie that was set, or the site's import threw.
 */
export type SiteStatus = "ok" | "partial" | "none" | "failed";
export type SiteResult = {
  site: string;
  /** Cookies now in the store from this import. */
  imported: number;
  /** Cookies that could not be read (not decrypted, or not UTF-8). */
  unreadable: number;
  /** Cookies JAI Browser did not accept: left out by a rule (a partitioned one, one the store would not take) or refused by the store. */
  rejected: number;
  /** Cookies Chrome still held that had already expired: left out, and not counted against the site. */
  expired: number;
  /** Cookies the site had before that are still there and are not part of the import. */
  staleLeft: number;
  /** Of the imported ones, those that had no expiry in Chrome. */
  session: number;
  status: SiteStatus;
  /**
   * Only on a `failed` site, and only when what JAI had for it may differ from before: what the site holds now is not what it held when the
   * import began (a cookie or a value), a cookie was set or removed to make room, or the site threw or could not be read and what it left
   * is not known. A `failed` site without it was left as it was.
   */
  changed?: true;
};
export type ImportFailureCode =
  | "bad-request"
  | "busy"
  | "refused"
  | "needs-guidance"
  | "cancelled"
  | "decrypt"
  | "file-in-use"
  | "unreadable"
  | "blocked"
  | "too-old"
  | "no-cookie-file"
  | "not-installed"
  | "failed";
export type ImportResult =
  | { ok: true; results: SiteResult[]; cancelled: string[] }
  | { ok: false; code: ImportFailureCode };

export type SourcesResult =
  | {
      ok: true;
      chrome: { profiles: { id: string; name: string; hasCookies: boolean }[] } | null;
      safari: null;
      encrypted: boolean;
    }
  | { ok: false; code: "unreadable" | "blocked" | "failed" };

export type CookieImport = ReturnType<typeof createCookieImport>;

/** What the store held for each site, as last known. */
type Model = Map<string, ImportCookie[]>;

/** The store's name for the cookie, the same way for one that is imported and one that is there: name, host, host-only or not, and path. */
const cookieKey = (name: string, host: string, hostOnly: boolean, path: string): string =>
  `${name}\u0000${hostOnly ? "h" : "d"}\u0000${siteOf(host)}\u0000${encodeCookiePath(path)}`;
const keyOfStored = (cookie: ImportCookie): string =>
  cookieKey(
    cookie.name,
    cookie.domain ?? "",
    cookie.hostOnly ?? !(cookie.domain ?? "").startsWith("."),
    cookie.path?.startsWith("/") ? cookie.path : "/",
  );
const keyOfDetails = (details: CookieDetails): string =>
  cookieKey(
    details.name,
    details.domain ?? new URL(details.url).hostname,
    details.domain === undefined,
    details.path ?? "/",
  );
const inSite = (cookie: ImportCookie, site: string): boolean =>
  Boolean(cookie.domain) && siteOf(cookie.domain as string) === site;

/**
 * A cookie's key and a digest of its value, which is what a site is compared by before the import and after it. In memory only: the digest
 * is not the value, and neither is returned, logged or sent.
 */
const fingerprint = (cookie: ImportCookie): string =>
  `${keyOfStored(cookie)}\u0000${createHash("sha256")
    .update(cookie.value ?? "")
    .digest("base64")}`;

/** A cookie as the store lists it, cut to the fields the import matches on: its value is not kept. */
const stored = (cookie: ImportCookie): ImportCookie => ({
  name: cookie.name,
  domain: cookie.domain,
  hostOnly: cookie.hostOnly,
  path: cookie.path,
  httpOnly: cookie.httpOnly,
});

// What Chromium's message says when a cookie is refused because it would overwrite an HttpOnly one (`EXCLUDE_OVERWRITE_HTTP_ONLY`, or its
// description "The cookie would have overwritten an HttpOnly cookie").
const HTTP_ONLY_RULE = /OVERWRITE_HTTP_ONLY|overwritten an HttpOnly/i;

/** Whether the store would send `cookie` to a request for `host` and `pathname`, which is what removing by address and name reaches. */
function sentTo(cookie: ImportCookie, host: string, pathname: string): boolean {
  const domain = (cookie.domain ?? "").toLowerCase();
  if (!domain) return false;
  const hostMatch = domain.startsWith(".")
    ? host === domain.slice(1) || host.endsWith(domain)
    : host === domain;
  if (!hostMatch) return false;
  const path = cookie.path?.startsWith("/") ? cookie.path : "/";
  return (
    pathname === path ||
    (pathname.startsWith(path) && (path.endsWith("/") || pathname[path.length] === "/"))
  );
}

/**
 * Whether reading this file needs Chrome's key from the Keychain: it holds a `v10` value. The one test: the scan says it (`needsKey`),
 * the import refuses to go on without the window's word that it showed the guidance, and the import asks the Keychain, all by this.
 */
export const needsKey = (rows: readonly { encrypted: Buffer }[]): boolean =>
  rows.some((row) => kindOf(row.encrypted) === "v10");

const readFailure = (
  error: unknown,
): "file-in-use" | "no-cookie-file" | "unreadable" | "blocked" => {
  if (error instanceof ChromeCookiesError) {
    if (error.code === "torn") return "file-in-use";
    if (error.code === "not-found") return "no-cookie-file";
    if (error.code === "blocked") return "blocked";
  }
  return "unreadable";
};

export function createCookieImport(deps: CookieImportDeps) {
  const env = deps.chromeProfilesEnv;
  let job: { controller: AbortController; done: Promise<void> } | null = null;

  const emit = (progress: ImportProgress) => {
    try {
      deps.emit(progress);
    } catch {
      // The window is not what the import is for.
    }
  };
  const log = (code: string, counts?: Record<string, number>) => {
    try {
      deps.log(code, counts);
    } catch {
      // A logger that throws is not worth losing an import for.
    }
  };

  /**
   * Runs `work` as the one job, or answers `busy`. A throw is an unexpected failure and is answered as a code: nothing the work threw is
   * passed on.
   */
  async function exclusive<T extends { ok: boolean }>(
    busy: T,
    failed: T,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (job) return busy;
    const controller = new AbortController();
    const slot = { controller, done: Promise.resolve() };
    job = slot;
    const running = work(controller.signal)
      .catch(() => {
        log("unexpected");
        return failed;
      })
      .finally(() => {
        // Before the caller hears of the result, so that its next request is not told `busy`.
        if (job === slot) job = null;
      });
    slot.done = running.then(
      () => {},
      () => {},
    );
    return running;
  }

  /** Ends the job that runs: a wait for the Keychain at once, an import after the site it is on. */
  function cancel(): void {
    job?.controller.abort();
  }

  /**
   * Would removing `name` at `url` also take a cookie of another site? Removing by address and name takes every cookie of that name the
   * address would be sent, whichever site it belongs to (`removalUrl`). The cookies of that name are read now, not taken from what
   * the import saw when it began: a page may have set one since. A store that cannot be read says yes (the removal is not made).
   */
  async function takesOtherSite(site: string, url: string, name: string): Promise<boolean> {
    try {
      const { hostname, pathname } = new URL(url);
      for (const other of await deps.cookies.get({ name }))
        if (!inSite(other, site) && sentTo(other, hostname, pathname)) return true;
      return false;
    } catch {
      return true;
    }
  }

  /**
   * The HttpOnly cookie that a set was refused for, as the store holds it now: the site's cookie of that name with the same key (host-only
   * or domain, and path) that is HttpOnly. None when there is none, or when the store cannot be read (then the cookie counts as refused).
   */
  async function currentBlocker(
    site: string,
    key: string,
    name: string,
  ): Promise<ImportCookie | null> {
    try {
      for (const cookie of await deps.cookies.get({ name }))
        if (inSite(cookie, site) && cookie.httpOnly === true && keyOfStored(cookie) === key)
          return stored(cookie);
    } catch {
      // Not read: no blocker is known, and the cookie is counted as refused.
    }
    return null;
  }

  /** The cookies of one site, from the store: a read of its domain and the subdomains under it, which is cut to the site. */
  async function readSite(site: string): Promise<ImportCookie[]> {
    return (await deps.cookies.get({ domain: site }))
      .filter((cookie) => inSite(cookie, site))
      .map(stored);
  }

  /**
   * Whether a site holds what it held when the import began: the same cookies with the same values, compared by `fingerprint`. A store
   * that cannot be read says no.
   */
  async function holdsStill(
    site: string,
    before: ReadonlySet<string> | undefined,
  ): Promise<boolean> {
    try {
      const now = new Set<string>();
      for (const cookie of await deps.cookies.get({ domain: site }))
        if (inSite(cookie, site)) now.add(fingerprint(cookie));
      return now.size === (before?.size ?? 0) && [...now].every((entry) => before?.has(entry));
    } catch {
      return false;
    }
  }

  /** What a site's decrypted rows come to as cookies, without touching the store. */
  function mapSite(cookies: SourceCookie[], rowCount: number, nowSeconds: number) {
    const unreadable = Math.max(0, rowCount - cookies.length);
    const mapped = new Map<string, { details: CookieDetails; session: boolean }>();
    let notAccepted = 0;
    let expired = 0;
    for (const cookie of cookies) {
      const result = mapCookie(cookie, {
        nowSeconds,
        sessionLifetimeSeconds: SESSION_LIFETIME_SECONDS,
      });
      if (!result.ok) {
        // A cookie that has expired is not one the site lost: it is counted apart and does not make the site partial.
        if (result.reason === "expired") expired += 1;
        else notAccepted += 1;
        continue;
      }
      const key = keyOfDetails(result.details);
      // Two rows of one cookie (Chrome keeps one per scheme and port): the store has one, so one is imported, and nothing was lost: the
      // other row is not counted against the site.
      mapped.set(key, { details: result.details, session: cookie.expires === null });
    }
    return { mapped, unreadable, notAccepted, expired };
  }

  /** A site the scan did not count (nothing in it maps): nothing is set or read, and it is not walked. */
  function skippedSite(
    site: string,
    cookies: SourceCookie[],
    rowCount: number,
    nowSeconds: number,
  ): SiteResult {
    const { unreadable, notAccepted, expired } = mapSite(cookies, rowCount, nowSeconds);
    return {
      site,
      imported: 0,
      unreadable,
      rejected: notAccepted,
      expired,
      staleLeft: 0,
      session: 0,
      status: "none",
    };
  }

  /**
   * One site: D7. A site with nothing to set comes back `none`: the caller says what that means (for a site the scan counted, nothing
   * imported).
   */
  async function importSite(
    site: string,
    cookies: SourceCookie[],
    rowCount: number,
    model: Model,
    nowSeconds: number,
  ): Promise<SiteResult> {
    const mapping = mapSite(cookies, rowCount, nowSeconds);
    const { mapped, unreadable, notAccepted, expired } = mapping;

    // Nothing to set: the site's cookies are not touched and not read, and a profile of many such sites costs no reads of the store.
    if (mapped.size === 0)
      return {
        site,
        imported: 0,
        unreadable,
        rejected: notAccepted,
        expired,
        staleLeft: 0,
        session: 0,
        status: "none",
      };
    return writeSite(site, mapping, model);
  }

  /** The sets and removals of one site that has cookies to set, and what came of them (steps 1 to 5 of D7). */
  async function writeSite(
    site: string,
    { mapped, unreadable, notAccepted, expired }: ReturnType<typeof mapSite>,
    model: Model,
  ): Promise<SiteResult> {
    const existing = model.get(site) ?? [];
    const importedKeys = new Set(mapped.keys());
    let removedAny = false;
    let setAny = false;
    const failedKeys = new Set<string>();
    // Whether the store took the cookie, and if not whether its message names the HttpOnly rule. The message is read for that and no more.
    const set = (details: CookieDetails): Promise<{ ok: boolean; httpOnlyRule: boolean }> =>
      deps.cookies.set(details).then(
        () => {
          setAny = true;
          return { ok: true, httpOnlyRule: false };
        },
        (error: unknown) => ({
          ok: false,
          httpOnlyRule: HTTP_ONLY_RULE.test(
            String((error as { message?: unknown } | null)?.message ?? ""),
          ),
        }),
      );
    const remove = (url: string, name: string) =>
      deps.cookies.remove(url, name).then(
        () => true,
        () => false,
      );

    // 1. Set every mapped cookie. A set the store refuses because an equal cookie is HttpOnly (a cookie that is not HttpOnly cannot overwrite
    //    one that is) is tried again once that one is removed, unless removing it would take another site's cookie too. Any other refusal
    //    (too big, a bad name) and an HttpOnly cookie that is refused leave what the site has as it is.
    for (const [key, { details }] of mapped) {
      const first = await set(details);
      if (first.ok) continue;
      if (first.httpOnlyRule && details.httpOnly !== true) {
        // The cookie in the way is looked for in the store now: a page may have set it after the import read the store.
        const blocker = await currentBlocker(site, key, details.name);
        const url = blocker ? removalUrl(blocker) : null;
        if (blocker && url && !(await takesOtherSite(site, url, blocker.name))) {
          await remove(url, blocker.name);
          removedAny = true;
          if ((await set(details)).ok) continue;
        }
      }
      failedKeys.add(key);
    }

    // 2. Only when every cookie was taken (and there was one), the cookies the site had that the import does not carry are removed.
    if (mapped.size > 0 && failedKeys.size === 0) {
      const removed = new Set<string>();
      for (const cookie of existing) {
        if (importedKeys.has(keyOfStored(cookie))) continue;
        const url = removalUrl(cookie);
        if (!url || (await takesOtherSite(site, url, cookie.name))) continue;
        if (removed.has(`${url} ${cookie.name}`)) continue;
        removed.add(`${url} ${cookie.name}`);
        await remove(url, cookie.name);
        removedAny = true;
      }
    }

    // 3 to 5. A removal can have taken a cookie that was just set (same name, an address that reaches both): read, set what is
    //    missing again, and read again for the count.
    let after = await readSite(site);
    if (removedAny) {
      const present = new Set(after.map(keyOfStored));
      for (const [key, { details }] of mapped)
        if (!failedKeys.has(key) && !present.has(key) && !(await set(details)).ok)
          failedKeys.add(key);
      after = await readSite(site);
    }
    model.set(site, after);
    const finalKeys = new Set(after.map(keyOfStored));
    let imported = 0;
    let session = 0;
    for (const [key, entry] of mapped) {
      // A refused cookie is not imported even when the store holds one by that name: the one that was in the way.
      if (failedKeys.has(key) || !finalKeys.has(key)) continue;
      imported += 1;
      if (entry.session) session += 1;
    }
    const rejected = notAccepted + (mapped.size - imported);
    // Nothing imported leaves the site's cookies as they were, and says nothing about old ones.
    const staleLeft =
      imported === 0 ? 0 : after.filter((cookie) => !importedKeys.has(keyOfStored(cookie))).length;
    const status: SiteStatus =
      imported === 0
        ? "failed"
        : rejected === 0 && unreadable === 0 && staleLeft === 0
          ? "ok"
          : "partial";
    return {
      site,
      imported,
      unreadable,
      rejected,
      expired,
      staleLeft,
      session,
      status,
      // Nothing imported: the site's cookies are as they were, unless this site's import set one (a set that went again, or that the store
      // answered and does not show) or removed one to make room (a cookie a page set after the import began is not in what it is compared
      // with). What else changed them (a page, an agent) is found by comparing the site after the walk.
      ...(status === "failed" && (setAny || removedAny) ? { changed: true as const } : {}),
    };
  }

  /** The profile's cookie file, or why there is none. Never throws what the file system threw. */
  async function fileOf(
    profile: string,
  ): Promise<
    | { file: string }
    | { code: "not-installed" | "no-cookie-file" | "bad-request" | "unreadable" | "blocked" }
  > {
    try {
      const profiles = await listChromeProfiles(env);
      if (profiles.length === 0) return { code: "not-installed" };
      if (!profiles.some((entry) => entry.id === profile)) return { code: "bad-request" };
      const file = await chromeCookiesPath(env, profile);
      return file ? { file } : { code: "no-cookie-file" };
    } catch (error) {
      if (error instanceof ChromeProfilesError && error.code === "bad-profile")
        return { code: "bad-request" };
      if (error instanceof ChromeProfilesError && error.code === "blocked")
        return { code: "blocked" };
      return { code: "unreadable" };
    }
  }

  async function scanWork(profile: string): Promise<ScanResult> {
    const found = await fileOf(profile);
    if ("code" in found) {
      if (found.code === "unreadable" || found.code === "blocked") log(`scan-${found.code}`);
      return { ok: false, code: found.code };
    }
    let sites: ScanSite[];
    let wantsKey: boolean;
    try {
      const read = await deps.chromeCookies.read(found.file);
      if (read.version < FIRST_HASHED_VERSION) return { ok: false, code: "too-old" };
      // The one test an import makes before it asks for the key (`importWork`), so the window can say so first.
      wantsKey = needsKey(read.rows);
      sites = listSites(read, {
        nowSeconds: deps.nowSeconds(),
        sessionLifetimeSeconds: SESSION_LIFETIME_SECONDS,
      }).map((summary) => ({
        site: summary.site,
        importable: summary.importable,
        total: summary.total,
        session: summary.session,
        unreadable: summary.unsupported,
      }));
    } catch (error) {
      const code = readFailure(error);
      log(`scan-${code}`);
      return { ok: false, code };
    }
    const totals: ScanTotals = {
      sites: sites.length,
      total: 0,
      importable: 0,
      session: 0,
      unreadable: 0,
    };
    for (const entry of sites) {
      totals.total += entry.total;
      totals.importable += entry.importable;
      totals.session += entry.session;
      totals.unreadable += entry.unreadable;
    }
    log("scan", { sites: totals.sites, cookies: totals.total });
    return { ok: true, sites, totals, needsKey: wantsKey };
  }

  async function importWork(
    profile: string,
    guided: boolean,
    signal: AbortSignal,
  ): Promise<ImportResult> {
    const found = await fileOf(profile);
    if ("code" in found) {
      if (found.code === "unreadable" || found.code === "blocked") log(`import-${found.code}`);
      return { ok: false, code: found.code };
    }
    let read: ChromeCookieRead;
    try {
      read = await deps.chromeCookies.read(found.file);
    } catch (error) {
      const code = readFailure(error);
      log(`import-${code}`);
      return { ok: false, code };
    }
    if (read.version < FIRST_HASHED_VERSION) return { ok: false, code: "too-old" };
    if (signal.aborted) return { ok: false, code: "cancelled" };

    const rows = read.rows;
    // Only a `v10` value needs the key. A profile whose cookies are all plain is imported with no prompt. The window shows the guidance
    // (choose Allow, never Always Allow) before the prompt, and says so when it asks: a file that needs the key now, though the window's
    // scan said it did not (Chrome wrote to it in between), is not read until the window has shown it. Nothing was asked of the Keychain.
    const wantsKey = needsKey(rows);
    if (wantsKey && !guided) return { ok: false, code: "needs-guidance" };
    let password: Buffer;
    if (wantsKey) {
      emit({ phase: "keychain" });
      try {
        password = await readChromePassword(deps.keychain(signal));
      } catch (error) {
        // A cancel is told by the signal, not by what the runner threw.
        if (signal.aborted) return { ok: false, code: "cancelled" };
        log(
          "keychain-refused",
          error instanceof ChromeCookiesError && error.exitCode !== undefined
            ? { exit: error.exitCode }
            : undefined,
        );
        return { ok: false, code: "refused" };
      }
      if (signal.aborted) {
        password.fill(0);
        return { ok: false, code: "cancelled" };
      }
    } else password = Buffer.alloc(0);

    const decrypted = decrypt(read, password, deps.crypto);
    if (decrypted.status === "too-old") return { ok: false, code: "too-old" };
    // From schema 24 a value that decrypts carries the hash of its host: if none did, the key was wrong, and nothing is set.
    if (decrypted.stats.v10 > 0 && !decrypted.keyVerified) {
      log("decrypt-failed", { rows: decrypted.stats.v10 });
      return { ok: false, code: "decrypt" };
    }
    // The sites the window was told of (the scan's: a site with a cookie that maps) are the ones walked, reported in progress and listed as
    // cancelled, so the count on the confirm step, the total while importing and the done step agree. The rest have nothing to bring in.
    // One clock for the whole import, for what is counted and for what is mapped: a cookie that expires while the sites are walked is still
    // the cookie the site was counted for.
    const nowSeconds = deps.nowSeconds();
    const counted = new Set(
      listSites(read, {
        nowSeconds,
        sessionLifetimeSeconds: SESSION_LIFETIME_SECONDS,
      })
        .filter((summary) => summary.importable > 0)
        .map((summary) => summary.site),
    );
    // Per site, in the order the sites first appear.
    const bySite = new Map<string, { cookies: SourceCookie[]; rows: number }>();
    for (const row of rows) {
      const site = siteOf(row.host);
      const entry = bySite.get(site) ?? { cookies: [], rows: 0 };
      entry.rows += 1;
      bySite.set(site, entry);
    }
    for (const cookie of decrypted.cookies) bySite.get(siteOf(cookie.host))?.cookies.push(cookie);
    decrypted.cookies.length = 0;
    read.rows.length = 0;

    const model: Model = new Map();
    // What each site that is walked held when the import began, so that one that imported nothing can say whether that changed.
    const before = new Map<string, Set<string>>();
    for (const cookie of await deps.cookies.get({})) {
      if (!cookie.domain) continue;
      const site = siteOf(cookie.domain);
      const list = model.get(site);
      if (list) list.push(stored(cookie));
      else model.set(site, [stored(cookie)]);
      if (counted.has(site)) {
        const prints = before.get(site);
        if (prints) prints.add(fingerprint(cookie));
        else before.set(site, new Set([fingerprint(cookie)]));
      }
    }

    const sites = [...bySite.keys()].filter((site) => counted.has(site));
    const results: SiteResult[] = [];
    const cancelled: string[] = [];
    for (const [index, site] of sites.entries()) {
      if (signal.aborted) {
        cancelled.push(...sites.slice(index));
        break;
      }
      emit({ phase: "site", site, index: index + 1, total: sites.length });
      const entry = bySite.get(site) as { cookies: SourceCookie[]; rows: number };
      try {
        const result = await importSite(site, entry.cookies, entry.rows, model, nowSeconds);
        // A site the scan counted that has nothing to set (its cookies could not be read, or none was accepted) is a site with nothing
        // imported, not one with nothing to import: the person was told it would come, so it is listed, with its reason.
        results.push(result.status === "none" ? { ...result, status: "failed" } : result);
      } catch {
        log("site-failed");
        results.push({
          site,
          imported: 0,
          unreadable: entry.rows - entry.cookies.length,
          rejected: 0,
          expired: 0,
          staleLeft: 0,
          session: 0,
          status: "failed",
          // What it did before it threw is not known.
          changed: true,
        });
      }
      // The values of this site are not needed any more.
      entry.cookies.length = 0;
    }
    // A site that imported nothing says whether what JAI had for it may differ from before. It is compared once the whole walk is over, so
    // that a change a page or an agent made while the later sites were walked shows too.
    for (const [index, result] of results.entries())
      if (
        result.status === "failed" &&
        result.changed !== true &&
        !(await holdsStill(result.site, before.get(result.site)))
      )
        results[index] = { ...result, changed: true };
    // The sites with nothing that maps: not walked, not touched, and said to have nothing to import.
    for (const [site, entry] of bySite)
      if (!counted.has(site))
        results.push(skippedSite(site, entry.cookies, entry.rows, nowSeconds));
    bySite.clear();

    try {
      await deps.cookies.flushStore();
    } catch {
      log("flush-failed");
    }
    log("import", {
      sites: results.length,
      ok: results.filter((result) => result.status === "ok").length,
      partial: results.filter((result) => result.status === "partial").length,
      none: results.filter((result) => result.status === "none").length,
      failed: results.filter((result) => result.status === "failed").length,
      cancelled: cancelled.length,
    });
    return { ok: true, results, cancelled };
  }

  return {
    /** What there is to import from: Chrome's profiles (null when Chrome is not there), and whether the Browser's cookies are encrypted. */
    async sources(): Promise<SourcesResult> {
      try {
        const profiles = await listChromeProfiles(env);
        if (profiles.length === 0)
          return { ok: true, chrome: null, safari: null, encrypted: deps.encrypted };
        const listed: { id: string; name: string; hasCookies: boolean }[] = [];
        for (const profile of profiles)
          listed.push({
            id: profile.id,
            name: profile.name,
            hasCookies: (await chromeCookiesPath(env, profile.id)) !== null,
          });
        return { ok: true, chrome: { profiles: listed }, safari: null, encrypted: deps.encrypted };
      } catch (error) {
        return {
          ok: false,
          code:
            error instanceof ChromeProfilesError &&
            (error.code === "unreadable" || error.code === "blocked")
              ? error.code
              : "failed",
        };
      }
    },

    /** The sites of one profile with their cookie counts, and the totals. Reads no encrypted value and asks for no key. */
    scan(request: { source: unknown; profile: unknown }): Promise<ScanResult> {
      if (request?.source !== "chrome" || !validProfileId(request.profile))
        return Promise.resolve({ ok: false, code: "bad-request" });
      const profile = request.profile;
      return exclusive<ScanResult>({ ok: false, code: "busy" }, { ok: false, code: "failed" }, () =>
        scanWork(profile),
      );
    },

    /**
     * Imports every site of one profile that the scan counts. Asks for the key once, if the profile has an encrypted value, and only when
     * `guided` says the guidance was shown: otherwise it answers `needs-guidance` and asks for nothing.
     */
    import(request: {
      source: unknown;
      profile: unknown;
      /** True when the window showed the Keychain guidance for this import. Anything else is "not shown". */
      guided?: unknown;
    }): Promise<ImportResult> {
      if (request?.source !== "chrome" || !validProfileId(request.profile))
        return Promise.resolve({ ok: false, code: "bad-request" });
      const profile = request.profile;
      const guided = request.guided === true;
      return exclusive<ImportResult>(
        { ok: false, code: "busy" },
        { ok: false, code: "failed" },
        (signal) => importWork(profile, guided, signal),
      );
    },

    cancel,

    /** Cancels, and resolves when the job has ended (the app asks this when it quits, and does not wait long). */
    async stop(): Promise<void> {
      const running = job;
      cancel();
      await running?.done;
    },
  };
}
