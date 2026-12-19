/**
 * The logging slot: what JAI records of each reply (docs/logging-slot-plan.md, docs/design/settings-logger.md). A logger is chosen by
 * `<id>@<version>` like the Instructions choice or a memory system, recorded on each reply, and replaceable on its own. `none@1` records nothing,
 * `console@1` writes a line per event to the main process's output, `file@1` keeps the full record: one JSONL file per chat per local
 * day under the logs folder, with what JAI sent each round and every event that came back.
 *
 * Logging never fails or slows a turn: a write that fails is dropped, and the folder's status says why until a write works again.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  rmdirSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { LogCaps, TurnInfo, LogEnv, TurnLog, Logger } from "@jai/plugin-api/logger";

export const LOG_PRESETS: Readonly<Record<keyof LogCaps, readonly number[]>> = Object.freeze({
  keepDays: Object.freeze([3, 7, 14, 30, 90]),
  fileMB: Object.freeze([16, 64, 256]),
  totalMB: Object.freeze([256, 1024, 5120]),
});

/** Retention: 14 days, 64 MB a file, 1 GB in total. */
export const LOG_DEFAULTS: Readonly<LogCaps> = Object.freeze({
  keepDays: 14,
  fileMB: 64,
  totalMB: 1024,
});

const logger = (l: Logger) => Object.freeze(l);

/** The local date of a moment, as a day file is named. */
export function dayOf(time: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
}

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
/** Chat ids are UUIDs, and any other name in the folder is left alone. */
const CHAT_FOLDER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// --- Redaction ---------------------------------------------------------------------------------------------------------------------

/** Field names whose values are secrets. Usage counts (`input_tokens`, `max_output_tokens`) are not. */
const SECRET_KEY =
  /^(?:authorization|proxy-authorization|x-api-key|api[-_]?key|apikey|cookie|set-cookie|password|passwd|secret|client[-_]?secret|credentials?|token|(?:access|refresh|id|auth|bearer|session|oauth)[-_]?token)$/i;
/** Secret values that can sit inside any text: bearer headers, provider keys, OAuth access tokens and JWTs. */
const SECRET_TEXT: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bsk-(?:or-|proj-)?[A-Za-z0-9_-]{20,}/g,
  /\bya29\.[A-Za-z0-9._-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];
const DATA_URL = /data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=]{16,})/g;
const BASE64 = /^[A-Za-z0-9+/=\s]+$/;
/** Field names that carry file contents as base64 in the providers' formats. */
const MEDIA_KEY = /^(?:data|file_data|b64_json|image_base64|audio|bytes|blob)$/i;

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const media = (mime: string | undefined, base64: string) => ({
  base64: true,
  ...(mime ? { mime } : {}),
  bytes: Math.floor((base64.replace(/[\s=]/g, "").length * 3) / 4),
  sha256: sha(base64),
});

/**
 * Secrets named in a process's own words, such as its error output: the name stays and its value goes. `NAME=value` with a secret-like
 * name, a `key: value` or `"key":"value"` pair with one, Basic auth, and a password in a URL. Only the fields in `DIAGNOSTIC_KEY` get
 * these: in prose and code (wire bodies) they would take ordinary words for values. Every quantifier is bounded, so no text makes
 * them slow.
 */
const SECRET_PAIRS: [RegExp, string][] = [
  // Upper case, as environment names are; TOKENS (MAX_TOKENS=4096) is a count.
  [
    /\b([A-Z0-9_]{0,64}(?:TOKEN(?!S)|SECRET|PASSWORD|PASSWD|API_?KEY)[A-Z0-9_]{0,64})=[^\s"'&]{1,4096}/g,
    "$1=[redacted]",
  ],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,4096}/g, "[redacted]"],
  [
    /("?\b(?:x-api-key|api[-_]?key|authorization|proxy-authorization|cookie|password|client[-_]?secret|(?:access|refresh|id|auth|session)[-_]?token)"?\s{0,8}[:=]\s{0,8}"?)(?!\[redacted\])[^"\s,}]{1,4096}/gi,
    "$1[redacted]",
  ],
  [/\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s/@:]{1,256}):[^\s/@]{1,256}@/gi, "$1:[redacted]@"],
];
/** Fields that hold a provider's or a process's own diagnostic text. */
const DIAGNOSTIC_KEY = /^(?:stderr|detail)$/;

function redactDiagnostic(text: string): string {
  let out = redactText(text);
  for (const [pattern, replacement] of SECRET_PAIRS) out = out.replace(pattern, replacement);
  return out;
}

function redactText(text: string): string {
  let out = text.replace(
    DATA_URL,
    (_all, mime: string, data: string) => `[${JSON.stringify(media(mime, data))}]`,
  );
  for (const pattern of SECRET_TEXT) out = out.replace(pattern, "[redacted]");
  return out;
}

/**
 * A copy of a value fit for the log: secret-named fields are dropped to "[redacted]", secrets inside text are replaced, and
 * base64 files become `{mime, bytes, sha256}`. Done here, not trusted to adapters.
 */
export function redact(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactText(value);
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redact(item, seen));
  const object = value as Record<string, unknown>;
  const mime =
    typeof object.media_type === "string"
      ? object.media_type
      : typeof object.mime_type === "string"
        ? object.mime_type
        : typeof object.mimeType === "string"
          ? object.mimeType
          : undefined;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(object)) {
    if (SECRET_KEY.test(key)) out[key] = "[redacted]";
    else if (typeof item === "string" && DIAGNOSTIC_KEY.test(key))
      out[key] = redactDiagnostic(item);
    else if (
      typeof item === "string" &&
      MEDIA_KEY.test(key) &&
      item.length >= 256 &&
      BASE64.test(item.slice(0, 4096))
    )
      out[key] = media(mime, item);
    else out[key] = redact(item, seen);
  }
  return out;
}

// --- Files -------------------------------------------------------------------------------------------------------------------------

/** One open day file, shared by every reply of the chat that writes to it that day. */
interface DayFile {
  fd: number;
  bytes: number;
  /** Wire traffic is still recorded: false once it reached its share of the cap and its marker was written. */
  wire: boolean;
  /** Past the file cap: the last marker was written and the rest of the day is not. */
  full: boolean;
  users: number;
}

/** Wire traffic's share of a day file: the rest is kept for the day's other events (chat 359ec878 lost its failures, 9 December 2026). */
const wireShare = (capBytes: number) => Math.floor((capBytes * 7) / 8);

/** What a marker stops: `wire` stops wire traffic only, `all` (or a marker from before there were two) the rest of the day. */
type MarkerScope = "wire" | "all";

/** The writers of one logs folder: one per chat-day path, kept open while a reply uses it. */
class LogFolder {
  readonly files = new Map<string, DayFile>();
  /** Why the last write failed; cleared by the next write that works. */
  writeError: string | null = null;
  readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  /** Opens (or shares) a chat's day file. Returns null when the folder can't be written. */
  acquire(chatId: string, day: string): string | null {
    const path = join(this.root, chatId, `${day}.jsonl`);
    const open = this.files.get(path);
    if (open) {
      open.users++;
      return path;
    }
    try {
      mkdirSync(join(this.root, chatId), { recursive: true, mode: 0o700 });
      const fd = openSync(path, "a", 0o600);
      const bytes = fstatSync(fd).size;
      // A file that reached a cap earlier today stays that way when it is opened again: its markers say which.
      this.files.set(path, { fd, bytes, ...capState(path, bytes), users: 1 });
      return path;
    } catch (error) {
      this.fail(error);
      return null;
    }
  }

  release(path: string) {
    const open = this.files.get(path);
    if (!open || --open.users > 0) return;
    this.files.delete(path);
    try {
      closeSync(open.fd);
    } catch {
      // A file that can't be closed is already gone.
    }
  }

  /**
   * Appends one line. A wire line past wire traffic's share writes the `wire` marker once instead, and any line past the cap the
   * `all` marker. The markers are small and may go past the share or the cap by their own length.
   */
  append(
    path: string,
    line: string,
    wire: boolean,
    capBytes: number,
    marker: (scope: MarkerScope) => string,
  ) {
    const open = this.files.get(path);
    if (!open || open.full || (wire && !open.wire)) return;
    const bytes = Buffer.byteLength(line);
    try {
      // A wire line too large for its share stops wire traffic only, even when it would not fit the cap either.
      const scope: MarkerScope | null = wire
        ? open.bytes + bytes > wireShare(capBytes)
          ? "wire"
          : null
        : open.bytes + bytes > capBytes
          ? "all"
          : null;
      if (scope) {
        let note = marker(scope);
        // A wire marker that would itself cross the cap ends the day instead, so a file passes its cap by one marker at most.
        if (scope === "wire" && open.bytes + Buffer.byteLength(note) > capBytes)
          note = marker("all");
        open.wire = false;
        if (!note.includes('"scope":"wire"')) open.full = true;
        writeSync(open.fd, note);
        open.bytes += Buffer.byteLength(note);
        return;
      }
      writeSync(open.fd, line);
      open.bytes += bytes;
      this.writeError = null;
    } catch (error) {
      this.fail(error);
    }
  }

  fail(error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    this.writeError =
      code === "ENOSPC"
        ? "the disk is full"
        : code === "EACCES" || code === "EPERM"
          ? "JAI isn’t allowed to write there"
          : code === "EROFS"
            ? "the disk is read-only"
            : ((error as Error)?.message ?? String(error));
  }
}

/** A line's own kind: the first `kind` key, after the time and, on an event's line, the chat and reply. */
const LINE_KIND = /^\{"t":"[^"]*"(?:,"chat":"[^"]*")?(?:,"reply":"[^"]*")?,"kind":"([^"]*)"/;
/** How far back a reopened file is read for its last wire line or marker. */
const SCAN_BYTES = 64 * 1024 * 1024;
const SCAN_CHUNK = 1024 * 1024;

/**
 * Which caps a day file reached, read from its end: the last line that is wire traffic or a marker decides. After a `wire` marker
 * only other events are written, so the scan reads back through those to it.
 */
function capState(path: string, bytes: number): { wire: boolean; full: boolean } {
  const open = { wire: true, full: false };
  if (bytes === 0) return open;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    let end = bytes;
    let carry = Buffer.alloc(0);
    while (end > 0 && bytes - end < SCAN_BYTES) {
      const length = Math.min(end, SCAN_CHUNK);
      const chunk = Buffer.alloc(length);
      readSync(fd, chunk, 0, length, end - length);
      end -= length;
      // Whole lines only: the part before the chunk's first newline is finished by the next (earlier) chunk.
      const text = Buffer.concat([chunk, carry]);
      const first = end > 0 ? text.indexOf(0x0a) : -1;
      if (end > 0 && first < 0) {
        carry = text; // One line longer than a chunk: read on until its start.
        continue;
      }
      carry = end > 0 ? text.subarray(0, first) : Buffer.alloc(0);
      const lines = text
        .subarray(first + 1)
        .toString("utf8")
        .split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        const kind = LINE_KIND.exec(lines[i])?.[1];
        if (kind === "wire") return open;
        if (kind === "truncated")
          return lines[i].includes('"scope":"wire"')
            ? { wire: false, full: false }
            : { wire: false, full: true };
      }
    }
    return open;
  } catch {
    return open;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const folders = new Map<string, LogFolder>();
const folderOf = (root: string) => {
  let folder = folders.get(root);
  if (!folder) folders.set(root, (folder = new LogFolder(root)));
  return folder;
};

/** Why the logs folder can't be written, while it can't; null once a write works. */
export const logWriteError = (root: string) => folders.get(root)?.writeError ?? null;

const MB = 1024 * 1024;

function fileLog(turn: TurnInfo, env: LogEnv): TurnLog | null {
  if (!env.root) return null;
  const folder = folderOf(env.root);
  const paths: string[] = [];
  let day = "";
  let path: string | null = null;
  let closed = false;
  // The day file of this moment: a reply that crosses midnight moves on to the new day's file.
  const fileFor = (now: Date) => {
    const today = dayOf(now);
    if (today === day) return path;
    if (path) folder.release(path);
    day = today;
    path = folder.acquire(turn.chatId, today);
    if (path) {
      if (!paths.includes(path)) paths.push(path);
      // A new day's file starts with what it belongs to, so a file read on its own says which chat it is.
      if (folder.files.get(path)!.bytes === 0)
        folder.append(
          path,
          `${JSON.stringify({ t: now.toISOString(), kind: "file", chat: turn.chatId, title: turn.title, format: 1 })}\n`,
          false,
          Infinity,
          () => "",
        );
    }
    return path;
  };
  return {
    paths,
    write(kind, fields = {}) {
      if (closed) return;
      const now = new Date();
      const target = fileFor(now);
      if (!target) return;
      let line: string;
      try {
        // The line's own keys come first and can't be overwritten by a field of the same name.
        const {
          t: _t,
          chat: _c,
          reply: _r,
          kind: _k,
          ...rest
        } = redact(fields) as Record<string, unknown>;
        line = `${JSON.stringify({ t: now.toISOString(), chat: turn.chatId, reply: turn.replyId, kind, ...rest })}\n`;
      } catch (error) {
        line = `${JSON.stringify({ t: now.toISOString(), chat: turn.chatId, reply: turn.replyId, kind, unloggable: String((error as Error)?.message ?? error) })}\n`;
      }
      folder.append(target, line, kind === "wire", env.caps.fileMB * MB, (scope) => {
        const share = Math.floor(wireShare(env.caps.fileMB * MB) / MB);
        return (
          JSON.stringify({
            t: now.toISOString(),
            kind: "truncated",
            chat: turn.chatId,
            scope,
            note:
              scope === "wire"
                ? `This day's file reached ${share} MB of its ${env.caps.fileMB}: from here it keeps the day's events, but not the requests and responses.`
                : `This day's file reached ${env.caps.fileMB} MB; the rest of the day is not recorded.`,
          }) + "\n"
        );
      });
    },
    close() {
      if (closed) return;
      closed = true;
      if (path) folder.release(path);
      path = null;
    },
  };
}

/** A short line per event, for live debugging. Bodies are summarised by size, never printed. */
function consoleLog(turn: TurnInfo): TurnLog {
  const head = `[jai-log] ${turn.chatId.slice(0, 8)} ${turn.replyId.slice(0, 8)}`;
  let closed = false;
  return {
    paths: [],
    write(kind, fields = {}) {
      if (closed) return;
      const parts: string[] = [];
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          const text = String(redact(String(value)));
          parts.push(`${key}=${text.length > 80 ? `${text.slice(0, 77)}…` : text}`);
        } else
          try {
            parts.push(`${key}=<${JSON.stringify(value)?.length ?? 0} chars>`);
          } catch {
            parts.push(`${key}=<unprintable>`);
          }
      }
      try {
        console.log(`${head} ${kind}${parts.length ? ` ${parts.join(" ")}` : ""}`);
      } catch {
        // The output closed: nothing to do.
      }
    },
    close() {
      closed = true;
    },
  };
}

export const loggers: Readonly<Record<string, Logger>> = Object.freeze({
  /** Records nothing beyond the reply's own records. The engine's default. */
  "none@1": logger({ id: "none", version: 1, open: () => null }),
  "console@1": logger({ id: "console", version: 1, open: (turn) => consoleLog(turn) }),
  "file@1": logger({ id: "file", version: 1, open: fileLog }),
});

/** The engine's logger when none is given: tests and evals record nothing. */
export const DEFAULT_LOGGER = "none@1";
/** The app's logger when neither `--jai-log` nor Settings > Plugins chooses one. */
export const APP_LOGGER = "file@1";

/** The logger of a tag, or an error that names the known ones. */
export function loggerByTag(tag: string): Logger {
  const found = Object.hasOwn(loggers, tag) ? loggers[tag] : undefined;
  if (!found)
    throw new Error(`Unknown logger ${tag}. Known loggers: ${Object.keys(loggers).join(", ")}.`);
  return found;
}

export const loggerTag = (l: Logger) => `${l.id}@${l.version}`;

// --- The folder as a whole: usage, retention, removal ------------------------------------------------------------------------------

interface DayEntry {
  path: string;
  chatId: string;
  day: string;
  bytes: number;
}

function listDays(root: string): DayEntry[] {
  const entries: DayEntry[] = [];
  let chats: string[];
  try {
    chats = readdirSync(root);
  } catch {
    return entries;
  }
  for (const chatId of chats) {
    if (!CHAT_FOLDER.test(chatId)) continue;
    let names: string[];
    try {
      names = readdirSync(join(root, chatId));
    } catch {
      continue;
    }
    for (const name of names) {
      const match = DAY_FILE.exec(name);
      if (!match) continue;
      const path = join(root, chatId, name);
      try {
        entries.push({ path, chatId, day: match[1], bytes: statSync(path).size });
      } catch {
        // Removed meanwhile.
      }
    }
  }
  return entries;
}

/** What the logs folder holds: its size in bytes and how many days have files. */
export function logUsage(root: string): { bytes: number; days: number } {
  const entries = listDays(root);
  return {
    bytes: entries.reduce((sum, e) => sum + e.bytes, 0),
    days: new Set(entries.map((e) => e.day)).size,
  };
}

/** The oldest day kept under `keepDays`, today counting as one. */
const firstKept = (keepDays: number, now: Date) => {
  const first = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (keepDays - 1));
  return dayOf(first);
};

/** The files these caps remove: those older than `keepDays`, then the oldest days until the rest fits `totalMB`. */
function overCaps(root: string, caps: LogCaps, now: Date, keep: Set<string>): DayEntry[] {
  const entries = listDays(root).sort(
    (a, b) => a.day.localeCompare(b.day) || a.path.localeCompare(b.path),
  );
  const first = firstKept(caps.keepDays, now);
  const gone = new Set<DayEntry>();
  for (const e of entries) if (e.day < first && !keep.has(e.path)) gone.add(e);
  let total = entries.reduce((sum, e) => (gone.has(e) ? sum : sum + e.bytes), 0);
  const limit = caps.totalMB * MB;
  // The oldest day goes first, a whole day at a time: half a day's chats is no record of that day.
  for (const day of new Set(entries.map((e) => e.day))) {
    if (total <= limit) break;
    for (const e of entries) {
      if (e.day !== day || gone.has(e) || keep.has(e.path)) continue;
      gone.add(e);
      total -= e.bytes;
    }
  }
  return [...gone];
}

/** What lowering the caps to these would remove now, for the confirmation: files, bytes and days. */
export function logsOverCaps(
  root: string,
  caps: LogCaps,
  now = new Date(),
): { files: number; bytes: number; days: number } {
  const keep = new Set(folders.get(root)?.files.keys() ?? []);
  const gone = overCaps(root, caps, now, keep);
  return {
    files: gone.length,
    bytes: gone.reduce((sum, e) => sum + e.bytes, 0),
    days: new Set(gone.map((e) => e.day)).size,
  };
}

/** Removes what the caps don't keep. A file open for writing is never removed. Returns what went. */
export function pruneLogs(
  root: string,
  caps: LogCaps,
  now = new Date(),
): { files: number; bytes: number } {
  const keep = new Set(folders.get(root)?.files.keys() ?? []);
  let files = 0,
    bytes = 0;
  const touched = new Set<string>();
  for (const e of overCaps(root, caps, now, keep)) {
    try {
      rmSync(e.path, { force: true });
      files++;
      bytes += e.bytes;
      touched.add(e.chatId);
    } catch {
      // Left for the next sweep.
    }
  }
  for (const chatId of touched) removeIfEmpty(join(root, chatId));
  return { files, bytes };
}

function removeIfEmpty(folder: string) {
  try {
    if (readdirSync(folder).length === 0) rmdirSync(folder);
  } catch {
    // Not empty, or gone.
  }
}

/** The chat's folder of day files, when it has any. */
export function chatLogFolder(root: string, chatId: string): string | null {
  if (!CHAT_FOLDER.test(chatId)) return null;
  try {
    return readdirSync(join(root, chatId)).some((name) => DAY_FILE.test(name))
      ? join(root, chatId)
      : null;
  } catch {
    return null;
  }
}

/** Removes a chat's logs, when the chat itself is removed for good. Its open files are closed first. */
export function removeChatLogs(root: string, chatId: string) {
  if (!CHAT_FOLDER.test(chatId)) return;
  const folder = folders.get(root);
  const prefix = join(root, chatId) + "/";
  for (const [path, open] of folder?.files ?? []) {
    if (!path.startsWith(prefix)) continue;
    folder!.files.delete(path);
    try {
      closeSync(open.fd);
    } catch {
      // Already closed.
    }
  }
  try {
    rmSync(join(root, chatId), { recursive: true, force: true });
  } catch {
    // Left for retention.
  }
}

/** Whether a value is one of a cap's presets. */
export const isLogPreset = (key: keyof LogCaps, value: unknown) =>
  typeof value === "number" && LOG_PRESETS[key].includes(value);
