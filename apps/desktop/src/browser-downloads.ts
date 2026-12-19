/**
 * Where a download of the Browser goes: the person's Downloads folder, under a plain file name that is never one already there, and
 * marked as a file that came from the Internet. Electron is never imported and the file system comes in through `DownloadFiles`, so
 * the rules run under plain node in tests (browser-downloads.test.mjs) and main.ts gives the real folder and the real calls.
 *
 * The page names the file (Content-Disposition, the address), so the name is reduced: a plain name of one folder, nothing before its
 * last separator, no control or direction characters, no leading dot, and short enough for the file system with room for a ` (n)`.
 * Whatever the page says, the path is `<folder>/<name>` and nothing else.
 *
 * The mark is the `com.apple.quarantine` attribute, the one a browser puts on what it downloads (Gatekeeper asks before a marked
 * program or document is opened), with this app as the agent. Electron does not write it for a file saved to a path (measured, 45.5).
 * It is written with `/usr/bin/xattr` (`createXattr`), by argument list and never through a shell, once the file is whole and before
 * anything is said of it, and read back; a file that has no mark is removed (only if it is still the file that was there when the download ended), so none
 * is left unmarked and called saved.
 */
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { quoteBrowserText } from "@jai/plugin-api/browser-text";

export type DownloadFiles = {
  /** The folder every download goes into (`app.getPath("downloads")`). */
  folder: string;
  /** Whether anything is at this path, a link included (it is not followed): a name that is taken is never written over. */
  exists(path: string): boolean;
  /** What is at this path, a link not followed (`lstat`): null when nothing is. The same file is the same `dev` and `ino`. */
  stat(path: string): FileId | null;
  /**
   * Writes the quarantine attribute `value` on the file at `path` (an absolute one): resolves when it was written, rejects when it was not.
   * `timeoutMs` is how long the process may run (it is ended then); time spent waiting for a turn is not part of it. `createXattr` is the
   * real one.
   */
  mark(path: string, value: string, timeoutMs: number): Promise<void>;
  /** The quarantine attribute of the file at `path`, null when it has none; rejects when that could not be told. */
  read(path: string, timeoutMs: number): Promise<string | null>;
  /** Removes that one file (never a folder, and not what a link points to); resolves when it is gone or was not there. */
  remove(path: string): Promise<void>;
  /** The clock (milliseconds) and the id of a mark. Tests only: they default to the system's. */
  now?(): number;
  uuid?(): string;
};

/** What `lstat` says of a file: which one it is, and whether it is a regular file (not a link, not a folder). */
export type FileId = { dev: number; ino: number; regular: boolean };
/** `DownloadFiles.stat` over `fs.lstatSync`: null for "no such file", an error for anything else. */
export const createStat =
  (lstat: (path: string) => { dev: number; ino: number; isFile(): boolean }) =>
  (path: string): FileId | null => {
    try {
      const found = lstat(path);
      return { dev: found.dev, ino: found.ino, regular: found.isFile() };
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "ENOENT") return null;
      throw error;
    }
  };

/** The attribute a browser puts on a file that came from the Internet. */
export const QUARANTINE = "com.apple.quarantine";
/** Where macOS keeps `xattr`: a path, so nothing on the PATH stands in for it. */
export const XATTR = "/usr/bin/xattr";
/** How long `xattr` may run (it is ended then); a turn in the queue is not part of it. */
export const MARK_TIMEOUT_MS = 5_000;
/** How many `xattr` run at once. */
const XATTR_AT_ONCE = 4;
/** How long a removal may take: after that the name is let go and the failure said, whatever became of the file. */
export const REMOVE_TIMEOUT_MS = 5_000;

/**
 * The value of the mark: `0081` (a download from the Internet, not yet opened), the time in seconds as lower-case hex, the agent
 * (this app) and an id as the system writes it (upper case).
 */
export const quarantineValue = (seconds: number, id: string): string =>
  `0081;${Math.floor(seconds).toString(16)};JAI;${id.toUpperCase()}`;
/** A new mark's value, from the clock and ids `files` gives. */
export const newMark = (files: DownloadFiles): string =>
  quarantineValue((files.now ?? Date.now)() / 1000, (files.uuid ?? randomUUID)());

/**
 * The arguments of `xattr` that write the mark. `--` ends the options (a relative name that began with a dash would otherwise be read as
 * one: measured, `xattr -w name value -r` reads `-r`), and the path is absolute, so it cannot begin with one in any case.
 */
export function xattrArgs(path: string, value: string): string[] {
  if (!isAbsolute(path)) throw new Error("not an absolute path");
  return ["-w", "--", QUARANTINE, value, path];
}

/** The arguments of `xattr` that read the mark. */
export function xattrReadArgs(path: string): string[] {
  if (!isAbsolute(path)) throw new Error("not an absolute path");
  return ["-p", "--", QUARANTINE, path];
}

/** The part of `child_process.execFile` the mark uses. */
export type ExecFileLike = (
  file: string,
  args: string[],
  options: { timeout: number; killSignal: "SIGKILL"; windowsHide: true },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => unknown;
/**
 * `DownloadFiles.mark` and `.read` over `/usr/bin/xattr`, run by argument list (no shell). One queue for both, of at most XATTR_AT_ONCE
 * at a time; the time limit is `execFile`'s own (it ends the process: there is no other timer, which could answer "too late" for a
 * process that had finished), and starts when the process does, not when the call waited for its turn.
 */
export function createXattr(execFile: ExecFileLike) {
  let running = 0;
  const waiting: (() => void)[] = [];
  const turn = () =>
    new Promise<void>((go) => {
      if (running < XATTR_AT_ONCE) {
        running++;
        go();
      } else waiting.push(go);
    });
  const done = () => {
    const next = waiting.shift();
    if (next) next();
    else running--;
  };
  const run = async (args: string[], timeoutMs: number) => {
    await turn();
    try {
      return await new Promise<{ stdout: string; stderr: string }>((finish, fail) => {
        try {
          execFile(
            XATTR,
            args,
            { timeout: timeoutMs, killSignal: "SIGKILL", windowsHide: true },
            (error, stdout, stderr) =>
              error ? fail(Object.assign(error, { stderr })) : finish({ stdout, stderr }),
          );
        } catch (error) {
          fail(error);
        }
      });
    } finally {
      done();
    }
  };
  return {
    mark: async (path: string, value: string, timeoutMs: number): Promise<void> => {
      await run(xattrArgs(path, value), timeoutMs);
    },
    read: async (path: string, timeoutMs: number): Promise<string | null> => {
      try {
        return (await run(xattrReadArgs(path), timeoutMs)).stdout.trim();
      } catch (error) {
        // `xattr -p` says "No such xattr" and ends with 1 for a file that has none: that is an answer, not a failure.
        if (/No such xattr/.test(String((error as { stderr?: unknown } | null)?.stderr)))
          return null;
        throw error;
      }
    },
  };
}

/** `files.remove(path)`, but not waited for longer than REMOVE_TIMEOUT_MS (the caller goes on and says the download failed). */
async function removeWithin(files: DownloadFiles, path: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      files.remove(path),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, REMOVE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch {
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Marks the whole file at `path` and says whether it ended up marked. The file is the one there when the download has ended (while it
 * downloads Chromium may hold the path with a placeholder and rename its own file over it, measured), and a regular file, never a link:
 * anything else is left alone, and the download has failed. The mark is written, once more on any failure, and read back; only a file
 * that has no mark is removed, and only if it is still that file. Never throws.
 */
export async function sealDownload(
  files: DownloadFiles,
  path: string,
  value: string,
): Promise<boolean> {
  try {
    const whole = files.stat(path);
    if (!whole?.regular) return false;
    const still = () => {
      const now = files.stat(path);
      return now !== null && now.regular && now.dev === whole.dev && now.ino === whole.ino;
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await files.mark(path, value, MARK_TIMEOUT_MS);
        break;
      } catch {}
    }
    if ((await files.read(path, MARK_TIMEOUT_MS)) !== null) return true;
    if (still()) await removeWithin(files, path);
  } catch {}
  return false;
}

/* ---------- What an agent is told ---------- */

/** The longest a name is written in a note: it only says which download. */
const NOTE_NAME_CHARS = 100;
/** A path is written whole: more than a path can be (PATH_MAX is 1024). */
const NOTE_PATH_CHARS = 1100;
/**
 * The agent's notes of a download. The name is the page's and the path has it in it, so each is one quoted token (`quoteBrowserText`, as
 * every page-derived name in the agent's outcome is): a quote or a line break in it cannot end the token, and a text like
 * `a.pdf \u00b7 the user used this page since your last call` stays inside the quotes. The one escape that is not JSON's is a backslash
 * before a "[" that begins what could be an element's number (`"\[2024-01] invoice.pdf"`): a note that has one says so, and the
 * driver puts a download's note in the outcome as it is (it is not escaped again).
 */
const ESCAPE_SAID =
  ' (inside the quotes, a backslash before "[" is an escape added by JAI, not part of the name)';
const said = (sentence: string) => (sentence.includes("\\[") ? sentence + ESCAPE_SAID : sentence);
export const startedNote = (name: string): string =>
  said(
    `a download of ${quoteBrowserText(name, NOTE_NAME_CHARS)} started; the outcome of a later call says how it ended`,
  );
export const savedNote = (path: string): string =>
  said(`a download was saved to ${quoteBrowserText(path, NOTE_PATH_CHARS)}`);
export const failedNote = (name: string, how: "failed" | "was cancelled"): string =>
  said(`a download ${how}: ${quoteBrowserText(name, NOTE_NAME_CHARS)} was not saved`);

/** The name given to a file that has none. */
export const FALLBACK_NAME = "download";
/**
 * The longest name, in UTF-8 bytes: a file system allows 255 for one name, and a taken name gets ` (n)` after it (Chromium writes to the
 * saved path itself, as measured, so there is no longer name for a partial file). Not in characters: 100 of them can be 300 bytes.
 */
export const MAX_NAME_BYTES = 200;
/** The longest extension that is kept whole when a name is cut; a longer "extension" is part of the name. */
const MAX_EXTENSION_BYTES = 16;
/**
 * How many names one `reserve` looks at before it gives up: a guard against a check that is never satisfied, not a limit on downloads
 * (a call starts at the next number for its name, so it looks at a few; see `createDownloadNames`).
 */
const MAX_LOOKS = 100_000;

/** Control characters, line and paragraph separators, and the characters that change the direction text is drawn in. */
const UNSAFE = /[\p{Cc}\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

/** At most `limit` bytes of `text`, cut between code points. */
function cut(text: string, limit: number): string {
  let out = "";
  let used = 0;
  for (const char of text) {
    used += bytes(char);
    if (used > limit) break;
    out += char;
  }
  return out;
}

/** The name and its extension (`.tar.gz` is one), or the whole name when there is none. */
function split(name: string): [string, string] {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || bytes(name.slice(dot)) > MAX_EXTENSION_BYTES) return [name, ""];
  let base = name.slice(0, dot);
  let extension = name.slice(dot);
  if (/\.tar$/i.test(base)) {
    base = base.slice(0, -4);
    extension = name.slice(base.length);
  }
  return [base, extension];
}

/**
 * What a page's file name is reduced to: only what follows its last `/` or `\` (so `../../x` is `x`), no control or direction
 * characters, `:` as `-` (Finder draws the one as the other), no leading dot and no trailing dot or space, cut to MAX_NAME_BYTES with
 * its extension kept, and FALLBACK_NAME when nothing is left. Never throws, whatever it is given.
 */
export function plainFileName(raw: unknown): string {
  const text = typeof raw === "string" ? raw : "";
  const last = text.split(/[\\/]+/).findLast((part) => part.trim() !== "") ?? "";
  const name = last
    .normalize("NFC")
    .replace(UNSAFE, "")
    .replaceAll(":", "-")
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
  if (!name) return FALLBACK_NAME;
  if (bytes(name) <= MAX_NAME_BYTES) return name;
  const [base, extension] = split(name);
  return (
    cut(base, MAX_NAME_BYTES - bytes(extension)).replace(/[.\s]+$/, "") + extension || FALLBACK_NAME
  );
}

/**
 * What the file system treats as one name: APFS ignores case (by Unicode's folding, which is more than lower-casing: ß and SS, ſ and s,
 * ς and σ, ﬁ and fi, µ and μ, ŉ and ʼn are each one name) and how an accent is written. Folded as NFD, then lower, upper, lower, then NFD again (the cases change what is composed).
 */
const same = (name: string) =>
  name.normalize("NFD").toLowerCase().toUpperCase().toLowerCase().normalize("NFD");

/**
 * `DownloadFiles.exists` over a `lstat` (`fs.lstatSync`: a link is not followed). Only "no such file" (ENOENT) means the name is free.
 * Any other answer (no permission, a folder that is not one, an I/O error) is thrown, so the download fails and nothing is ever written
 * over a name that could not be looked at.
 */
export const createExists =
  (lstat: (path: string) => unknown) =>
  (path: string): boolean => {
    try {
      lstat(path);
      return true;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "ENOENT") return false;
      throw error;
    }
  };

export type Reserved = {
  /** The name the file is saved under: the plain name, or `name (1)` and so on when that was taken. */
  name: string;
  /** `<folder>/<name>`. */
  path: string;
  /** The name is free again for the next download. Safe to call more than once. */
  release(): void;
};

/**
 * The names the downloads in flight hold. A name is held from the moment it is chosen until `release`, so two downloads that start
 * at the same moment (before either has a file to find) never choose one name. Synchronous, because Electron asks where to save in
 * the same tick as the download begins and shows its own Save panel when it is not told.
 *
 * The plain name is looked at first; when it is taken, `name (n)` from the number after the last one given for that name (a number
 * that is released again is given first), so a folder with thousands of copies costs a few `exists` calls, not thousands. The number
 * is only where the look starts: a name below it that was freed outside this app is not found again.
 *
 * Not atomic: a program that makes the name between the look and Chromium's write is written over (the window is the moment between
 * `will-download` and the first bytes).
 */
export function createDownloadNames(files: DownloadFiles) {
  const folder = resolve(files.folder);
  const held = new Set<string>();
  /** For each folded plain name, the number to start at. It is a hint and is dropped when it grows large. */
  const next = new Map<string, number>();
  return {
    /** Throws when no name is free, when `exists` cannot say, or when the folder cannot take a plain name; nothing is held then. */
    reserve(raw: unknown): Reserved {
      const wanted = plainFileName(raw);
      const [base, extension] = split(wanted);
      const first = same(wanted);
      for (let looked = 0, n = 0; looked < MAX_LOOKS; looked++) {
        if (looked === 1) n = next.get(first) ?? 1;
        const name = n === 0 ? wanted : `${base} (${n})${extension}`;
        const key = same(name);
        const at = n++;
        if (held.has(key)) continue;
        const path = join(folder, name);
        // A plain name makes `<folder>/<name>`; if it ever did not, nothing is saved there.
        if (dirname(path) !== folder) throw new Error("not a plain file name");
        if (files.exists(path)) continue;
        held.add(key);
        if (at > 0) {
          if (next.size > 1000) next.clear();
          next.set(first, at + 1);
        }
        let released = false;
        return {
          name,
          path,
          release() {
            if (released) return;
            released = true;
            held.delete(key);
            // A number that was given and is free again is the next one given, as the lowest free number was before.
            if (at > 0 && (next.get(first) ?? 0) > at) next.set(first, at);
          },
        };
      }
      throw new Error("no free name");
    },
  };
}
