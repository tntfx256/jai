/**
 * The update notice. The official app asks GitHub once a day which releases exist and says when there is a newer one; it downloads and
 * installs nothing. Of a reply only each release's tag, draft flag and asset names are read: a version is shown only if it fits the grammar
 * here, and the link to it is built from that version, never taken from the reply.
 */

import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";

const REPOSITORY = "tntfx256/jai";
export const RELEASES_ADDRESS = `https://api.github.com/repos/${REPOSITORY}/releases?per_page=10`;
export const releasePage = (version: string) =>
  `https://github.com/${REPOSITORY}/releases/tag/v${version}`;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const REPLY_MAX_BYTES = 1024 * 1024;
const STORED_MAX_BYTES = 4096;

type Version = { numbers: number[]; preview?: number };
const NUMBER = "(0|[1-9]\\d{0,5})";
const GRAMMAR = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-preview\\.${NUMBER})?$`);

/** `N.N.N` or `N.N.N-preview.N`, and at most 32 characters with the `v` of its tag. */
export function parseVersion(text: unknown): Version | null {
  if (typeof text !== "string" || text.length > 31) return null;
  const found = GRAMMAR.exec(text);
  if (!found) return null;
  return {
    numbers: [Number(found[1]), Number(found[2]), Number(found[3])],
    ...(found[4] === undefined ? {} : { preview: Number(found[4]) }),
  };
}

/** Three numbers, then a stable release above its previews, then the preview's number. */
function compare(a: Version, b: Version): number {
  for (let part = 0; part < 3; part++)
    if (a.numbers[part] !== b.numbers[part]) return a.numbers[part] - b.numbers[part];
  if (a.preview === b.preview) return 0;
  if (a.preview === undefined) return 1;
  if (b.preview === undefined) return -1;
  return a.preview - b.preview;
}

/** A preview is offered newer previews and stable releases; a stable version is offered stable releases only. */
const offered = (version: Version, running: Version) =>
  compare(version, running) > 0 && (running.preview !== undefined || version.preview === undefined);

/** The newest release of a reply worth telling `current` about, or null. A draft, or a release without the Mac app, is not one. */
export function newestUpdate(releases: unknown[], current: string): string | null {
  const running = parseVersion(current);
  if (!running) return null;
  let best: { text: string; version: Version } | null = null;
  for (const release of releases) {
    const { tag_name, draft, assets } = (release ?? {}) as Record<string, unknown>;
    if (draft !== false || typeof tag_name !== "string" || !tag_name.startsWith("v")) continue;
    const text = tag_name.slice(1);
    const version = parseVersion(text);
    if (!version || !offered(version, running) || !Array.isArray(assets)) continue;
    const archive = `JAI-v${text}-mac-arm64.zip`;
    if (!assets.some((asset) => (asset as { name?: unknown } | null)?.name === archive)) continue;
    if (!best || compare(version, best.version) > 0) best = { text, version };
  }
  return best?.text ?? null;
}

/**
 * Only the official packaged app checks: not a run from source, a fork or the hidden test app. `app.isPackaged` can't say this (main.ts).
 */
export function checksForUpdates(app: {
  cleanSlatePackage: boolean;
  installed: boolean;
  name: string;
  hiddenFixture: boolean;
  version: string;
}): boolean {
  return (
    app.cleanSlatePackage &&
    app.installed &&
    app.name === "jai-desktop" &&
    !app.hiddenFixture &&
    parseVersion(app.version) !== null
  );
}

/** `update-check.json`. A missing file means on; a damaged one means off until the person turns the check on again. */
type Stored = {
  enabled: boolean;
  lastAttempt?: number;
  announced?: string;
  /** Kept so that the menu item is still there after a restart on the same day. */
  available?: string;
};

function load(file: string, log: (line: string) => void): Stored {
  try {
    const descriptor = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let text: string;
    try {
      const stats = fstatSync(descriptor);
      if (!stats.isFile() || stats.size > STORED_MAX_BYTES) throw new Error("Not a settings file");
      text = readFileSync(descriptor, "utf8");
    } finally {
      closeSync(descriptor);
    }
    const { enabled, lastAttempt, announced, available } = JSON.parse(text);
    if (
      typeof enabled !== "boolean" ||
      (lastAttempt !== undefined && !Number.isFinite(lastAttempt)) ||
      [announced, available].some((value) => value !== undefined && !parseVersion(value))
    )
      throw new Error("Unexpected values");
    return { enabled, lastAttempt, announced, available };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { enabled: true };
    log("Update check: update-check.json is damaged, so nothing is checked until it is turned on.");
    return { enabled: false };
  }
}

/** A failure whose message is safe to log: it holds nothing from the reply but a status. */
class CheckFailure extends Error {}

async function readReply(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > REPLY_MAX_BYTES) throw new CheckFailure("the reply is over 1 MB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createUpdateCheck({
  file,
  version,
  ghost,
  announce,
  changed,
  fetch = globalThis.fetch,
  log = (line) => console.error(line),
  timeout = 10_000,
}: {
  file: string;
  /** The running version, without a `v`. */
  version: string;
  /** Ghost mode is on: nothing is asked. */
  ghost: () => boolean;
  /** Posts the macOS notification (system-notifications.ts `post`): nothing is posted while JAI's window is in front. */
  announce: (version: string) => { focused: boolean; paused?: boolean };
  /** What the menu shows has changed. */
  changed: () => void;
  /** Node's fetch, not Electron's: it has no cookies of JAI's Browser to send. */
  fetch?: typeof globalThis.fetch;
  log?: (line: string) => void;
  timeout?: number;
}) {
  let stored = load(file, log);
  /** The request under way. One that is no longer this was cancelled, and its answer is dropped. */
  let request: AbortController | undefined;
  let first: ReturnType<typeof setTimeout> | undefined;
  let repeat: ReturnType<typeof setInterval> | undefined;
  let stopped = false;

  function save() {
    const temporary = `${file}.tmp`;
    try {
      rmSync(temporary, { force: true });
      writeFileSync(temporary, JSON.stringify(stored), { mode: 0o600, flag: "wx" });
      renameSync(temporary, file);
    } catch {
      log("Update check: update-check.json was not saved.");
    }
  }

  function cancel() {
    request?.abort();
    request = undefined;
  }

  /** Asks, unless it is off, Ghost mode is on, or it was asked within the day. A failure is one line in the log. */
  async function check(): Promise<void> {
    if (stopped || request || !stored.enabled || ghost()) return;
    const now = Date.now();
    const last = stored.lastAttempt;
    // A time ahead of the clock (it was set back) does not hold checks off.
    if (last !== undefined && now >= last && now - last < DAY) return;
    const own = (request = new AbortController());
    // Written before the answer, so a restart does not ask again.
    stored = { ...stored, lastAttempt: now };
    save();
    try {
      const response = await fetch(RELEASES_ADDRESS, {
        headers: { "User-Agent": "JAI" },
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.any([own.signal, AbortSignal.timeout(timeout)]),
      });
      if (!response.ok) throw new CheckFailure(`HTTP ${response.status}`);
      const releases: unknown = JSON.parse(await readReply(response));
      if (!Array.isArray(releases)) throw new CheckFailure("the reply is not a list of releases");
      if (request !== own) return;
      const available = newestUpdate(releases, version) ?? undefined;
      stored = { ...stored, available };
      save();
      changed();
      if (!available || available === stored.announced || ghost()) return;
      // Not said yet if JAI was in front, since then nothing was posted: the next check tries again.
      const posted = announce(available);
      if (posted.focused || posted.paused) return;
      stored = { ...stored, announced: available };
      save();
    } catch (error) {
      if (request !== own) return;
      const failure = error as Error & { cause?: { code?: unknown } };
      const reason =
        failure instanceof CheckFailure ? failure.message : (failure.cause?.code ?? failure.name);
      log(`Update check failed: ${String(reason)}`);
    } finally {
      if (request === own) request = undefined;
    }
  }

  function setEnabled(enabled: boolean) {
    stored = { ...stored, enabled };
    if (!enabled) cancel();
    save();
    changed();
    if (enabled) void check();
  }

  return {
    check,
    setEnabled,
    /** About a minute after start, then hourly: `check` itself keeps it to once a day, also after the Mac has slept. */
    start() {
      if (stopped || first) return;
      first = setTimeout(() => {
        void check();
        repeat = setInterval(() => void check(), HOUR);
        repeat.unref();
      }, MINUTE);
      first.unref();
    },
    stop() {
      stopped = true;
      clearTimeout(first);
      clearInterval(repeat);
      cancel();
    },
    /** What the Help menu shows (app-menu.ts). */
    menu(openExternal: (address: string) => void) {
      const running = parseVersion(version);
      const found = parseVersion(stored.available);
      const available =
        stored.enabled && running && found && offered(found, running) ? stored.available! : null;
      return {
        enabled: stored.enabled,
        available,
        open: () => {
          if (available) openExternal(releasePage(available));
        },
        toggle: () => setEnabled(!stored.enabled),
      };
    },
  };
}
