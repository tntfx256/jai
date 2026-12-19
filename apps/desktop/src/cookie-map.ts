/**
 * From a cookie read out of Chrome or Safari to what Electron's `session.cookies.set` takes, or to a counted reason it
 * is not imported. Pure: no files, no clock (the caller passes `nowSeconds`), and no cookie value is ever put in a
 * skip reason, a count or an error.
 */

/** One cookie as a browser stored it, with its value decoded. Times are Unix seconds. */
export type SourceCookie = {
  /** Chrome's `host_key` and Safari's domain: a leading dot means a domain cookie, none means host-only. */
  host: string;
  name: string;
  value: string;
  path: string;
  /** Unix seconds, or null for a session cookie. */
  expires: number | null;
  secure: boolean;
  httpOnly: boolean;
  /** Chrome's code: -1 unspecified, 0 none, 1 lax, 2 strict. Safari's cookies carry none: -1. */
  sameSite: number;
  /** Chrome's `top_frame_site_key`: non-empty means a partitioned (CHIPS) cookie. Safari: "". */
  partitionKey: string;
};

/** Electron's `CookiesSetDetails`, restated so this module needs no electron import. */
export type CookieDetails = {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expirationDate?: number;
  sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
};

export const skipReasons = [
  "expired",
  "partitioned",
  "invalid-host",
  "invalid-cookie",
  "samesite-none-insecure",
  "host-prefix-insecure",
  "host-prefix-domain",
  "host-prefix-path",
  "secure-prefix-insecure",
] as const;
export type SkipReason = (typeof skipReasons)[number];

export type MapOptions = {
  /** The current time in Unix seconds. */
  nowSeconds: number;
  /**
   * Session cookies have no expiry and Electron drops them when the app quits. By default they map to no
   * `expirationDate`. With this set they get `nowSeconds + sessionLifetimeSeconds`, so they survive a restart.
   */
  sessionLifetimeSeconds?: number;
};

export type MapResult = { ok: true; details: CookieDetails } | { ok: false; reason: SkipReason };

const SAME_SITE = ["no_restriction", "lax", "strict"] as const;
// Hosts as the browsers store them: lower-case ASCII (punycode for names outside it), digits, hyphen, underscore.
const HOST = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/;
// A cookie name or value Chromium's own cookie parser would refuse: control characters, `;`, and `=` in a name.
const unusable = (text: string, extra: string): boolean => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || text[index] === ";" || extra.includes(text[index]))
      return true;
  }
  return false;
};

// Whether the URL parser leaves a character of a path as it is (it does not for `?` and `#`, which end the path, for `\`, which it
// reads as `/`, for a space, a quote, `<`, `>`, a backtick, braces, controls and non-ASCII, which it percent-encodes). The parser is the
// one asked, so this follows it and not a list written here. `%` stays: the parser does not touch it.
const kept = new Map<string, boolean>();
function parserKeeps(char: string): boolean {
  let answer = kept.get(char);
  if (answer === undefined) {
    try {
      const url = new URL(`https://h/x${char}y`);
      answer = url.pathname === `/x${char}y` && url.search === "" && url.hash === "";
    } catch {
      answer = false;
    }
    kept.set(char, answer);
  }
  return answer;
}
const encoder = new TextEncoder();
/**
 * A cookie's path as it can be written in the path of an address: each character the URL parser would rewrite or cut at is
 * percent-encoded as UTF-8, and the rest is left as it is, a `%` included.
 *
 * Seen in the real store (Electron 45.5): the cookie's stored path is compared
 * with the address's path as the parser leaves it, so a `%` must not be encoded (with `%25` the cookies `/a%41`, `/a%2Fb` and `/50%`
 * were not reached). And `cookies.set` stores a path canonicalised the same way (`/account?mode=private` is kept as
 * `/account%3Fmode=private`, `/a b` as `/a%20b`, `/a\b` as `/a/b`, `/a/../b` as `/b`), `cookies.get` gives that stored path back, and
 * the address built here removed all fifteen paths tried, where the path put in as it is (`https://host/account?mode=private`, a
 * query) left the ones with a `?` or a `#`.
 */
export function encodeCookiePath(path: string): string {
  let out = "";
  for (const char of path)
    out += parserKeeps(char)
      ? char
      : [...encoder.encode(char)]
          .map((byte) => "%" + byte.toString(16).toUpperCase().padStart(2, "0"))
          .join("");
  return out;
}

/**
 * The site a cookie is listed under: its host, lower-cased, with a domain cookie's leading dot dropped, so `.a.com` and
 * `a.com` are one site. This is NOT the registrable domain: `a.com` and `www.a.com` are two sites. The repository has
 * no public-suffix list among its dependencies, and this change adds none.
 */
export function siteOf(host: string): string {
  return host.toLowerCase().replace(/^\.+/, "");
}

/**
 * The address a cookie is removed by (the import removes one to make room for an imported cookie of the same name). Always https: a
 * cookie that is Secure is only reached by one, and any other is reached by it too. The path is the cookie's, encoded so that it stays a
 * path (`/account?mode=private` is not `/account` with a query). Null when no address says the cookie's host and path as they are: the
 * parser resolves a dot segment away (`/a/../b` is `/b`), so the address would be another cookie's, and the cookie is left where it is.
 * Removing by address and name also reaches a same-named cookie that address is sent (`www.a.com` takes a `.a.com` cookie of the same
 * name and path), which is why the import checks what else a removal would take before it makes one.
 */
export function removalUrl(cookie: { domain?: string; path?: string }): string | null {
  if (!cookie.domain) return null;
  const host = siteOf(cookie.domain);
  if (!host) return null;
  const hostPart = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const path = encodeCookiePath(cookie.path?.startsWith("/") ? cookie.path : "/");
  const url = `https://${hostPart}${path}`;
  try {
    const parsed = new URL(url);
    if (
      parsed.host !== hostPart ||
      parsed.pathname !== path ||
      parsed.search !== "" ||
      parsed.hash !== ""
    )
      return null;
  } catch {
    return null;
  }
  return url;
}

function validSessionLifetime(seconds: number | undefined): number | undefined {
  if (seconds === undefined) return undefined;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new RangeError("sessionLifetimeSeconds must be a positive number of seconds");
  }
  return seconds;
}

/** The first rule a cookie breaks, in the order a reader would care: unusable, dead, not ours to set, then policy. */
export function mapCookie(cookie: SourceCookie, options: MapOptions): MapResult {
  const sessionLifetime = validSessionLifetime(options.sessionLifetimeSeconds);
  const lowerHost = cookie.host.toLowerCase();
  const isDomain = lowerHost.startsWith(".");
  const host = isDomain ? lowerHost.slice(1) : lowerHost;
  if (!HOST.test(host)) return { ok: false, reason: "invalid-host" };
  const path = cookie.path === "" ? "/" : cookie.path;
  // A backslash in a path is left out: the store keeps `/a\b` as `/a/b`, so the cookie would be stored under a path the import's own
  // key (and any address built from the path as Chrome wrote it) never names.
  if (
    !path.startsWith("/") ||
    path.includes("\\") ||
    unusable(cookie.name, "=") ||
    unusable(cookie.value, "")
  ) {
    return { ok: false, reason: "invalid-cookie" };
  }
  if (cookie.expires !== null && !(cookie.expires > options.nowSeconds)) {
    return { ok: false, reason: "expired" };
  }
  // A partitioned cookie is only sent with its top-level site. Set unpartitioned it would go to every site.
  if (cookie.partitionKey !== "") return { ok: false, reason: "partitioned" };
  if (cookie.sameSite === 0 && !cookie.secure)
    return { ok: false, reason: "samesite-none-insecure" };
  // Cookie prefixes are case-insensitive in Chromium.
  const lowerName = cookie.name.toLowerCase();
  if (lowerName.startsWith("__host-")) {
    if (!cookie.secure) return { ok: false, reason: "host-prefix-insecure" };
    if (isDomain) return { ok: false, reason: "host-prefix-domain" };
    if (path !== "/") return { ok: false, reason: "host-prefix-path" };
  } else if (lowerName.startsWith("__secure-") && !cookie.secure) {
    return { ok: false, reason: "secure-prefix-insecure" };
  }

  // The url is always https and carries the cookie's path, written the way `removalUrl` writes it, so the
  // address a cookie is imported by is the address it is removed by. The pathname setter would read `\` as `/` and resolve
  // `/a/../b` to `/b`, an address that is another cookie's: such a path has no address, and the cookie is left out. The path is also
  // passed on its own: left out, Electron derives it from the url by the default-path rule, which drops the last segment
  // (`/app/x` would become `/app`).
  const encoded = encodeCookiePath(path);
  let url: URL;
  try {
    url = new URL(`https://${host}${encoded}`);
  } catch {
    return { ok: false, reason: "invalid-host" };
  }
  if (url.host !== host) return { ok: false, reason: "invalid-host" };
  if (url.pathname !== encoded || url.search !== "" || url.hash !== "")
    return { ok: false, reason: "invalid-cookie" };
  const details: CookieDetails = {
    url: url.href,
    name: cookie.name,
    value: cookie.value,
    path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: SAME_SITE[cookie.sameSite] ?? "unspecified",
  };
  // `domain` only for a domain cookie. Left out, the cookie is host-only, as a `__Host-` cookie must be.
  if (isDomain) details.domain = lowerHost;
  if (cookie.expires !== null) details.expirationDate = cookie.expires;
  else if (sessionLifetime !== undefined)
    details.expirationDate = options.nowSeconds + sessionLifetime;
  return { ok: true, details };
}

export type MappedCookies = {
  details: CookieDetails[];
  /** How many cookies each rule left out. Counts only. */
  skipped: Partial<Record<SkipReason, number>>;
};

export function mapCookies(cookies: SourceCookie[], options: MapOptions): MappedCookies {
  const details: CookieDetails[] = [];
  const skipped: Partial<Record<SkipReason, number>> = {};
  for (const cookie of cookies) {
    const result = mapCookie(cookie, options);
    if (result.ok) details.push(result.details);
    else skipped[result.reason] = (skipped[result.reason] ?? 0) + 1;
  }
  return { details, skipped };
}

export type SiteSummary = {
  site: string;
  total: number;
  /** Cookies that map to a set call. */
  importable: number;
  /** Cookies with no expiry, whether or not another rule leaves them out. */
  session: number;
  skipped: Partial<Record<SkipReason, number>>;
};

/** Counts per site, largest first. Holds no cookie value, so it can be shown and logged. */
export function summarizeSites(cookies: SourceCookie[], options: MapOptions): SiteSummary[] {
  const sites = new Map<string, SiteSummary>();
  for (const cookie of cookies) {
    const site = siteOf(cookie.host);
    let summary = sites.get(site);
    if (!summary) {
      summary = { site, total: 0, importable: 0, session: 0, skipped: {} };
      sites.set(site, summary);
    }
    summary.total += 1;
    if (cookie.expires === null) summary.session += 1;
    const result = mapCookie(cookie, options);
    if (result.ok) summary.importable += 1;
    else summary.skipped[result.reason] = (summary.skipped[result.reason] ?? 0) + 1;
  }
  return [...sites.values()].sort((a, b) => b.total - a.total || a.site.localeCompare(b.site));
}
