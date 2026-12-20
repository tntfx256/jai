/**
 * The logger slot's contract: what a logger is given, what it gives back, and the host-side
 * redaction and cap presets shared across Core, desktop, mobile, and logger plugins.
 */
import { createHash } from "node:crypto";

/** The File logger's caps. Each has a few fixed values, chosen in Settings > Plugins. */
export interface LogCaps {
  /** Days of files kept, today included. */
  keepDays: number;
  /**
   * The largest a day's file grows. Wire traffic (requests and responses, nearly all of a file's size) stops at seven eighths of
   * it, so the last eighth still records the day's events, failures among them; past the cap nothing more is recorded that day.
   */
  fileMB: number;
  /** All files together: the oldest days are removed first. */
  totalMB: number;
}

export const LOG_PRESETS: Readonly<Record<keyof LogCaps, readonly number[]>> = Object.freeze({
  keepDays: Object.freeze([3, 7, 14, 30, 90]),
  fileMB: Object.freeze([16, 64, 256]),
  totalMB: Object.freeze([256, 1024, 5120]),
});

/** Nick, 6 December 2026: 14 days, 64 MB a file, 1 GB in total. */
export const LOG_DEFAULTS: Readonly<LogCaps> = Object.freeze({
  keepDays: 14,
  fileMB: 64,
  totalMB: 1024,
});

/** Whether a value is one of a cap's presets. */
export const isLogPreset = (key: keyof LogCaps, value: unknown) =>
  typeof value === "number" && LOG_PRESETS[key].includes(value);

/** The local date of a moment, as a day file is named. */
export function dayOf(time: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
}

// --- Host-side secret redaction (ADR 0003 D46) -------------------------------------------------------------------------------------

/** Field names whose values are secrets. Usage counts (`input_tokens`, `max_output_tokens`) are not. */
const SECRET_KEY =
  /^(?:authorization|proxy-authorization|x-api-key|api[-_]?key|apikey|cookie|set-cookie|password|passwd|secret|client[-_]?secret|credentials?|token|(?:access|refresh|id|auth|bearer|session|oauth)[-_]?token)$/i;
/** Secret values that can sit inside any text: bearer headers, provider keys, OAuth access tokens and JWTs. */
const SECRET_TEXT: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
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
 * base64 files become `{mime, bytes, sha256}`. Done in Core/host, not trusted to adapters or plugins.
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

// --- Slot contract -----------------------------------------------------------------------------------------------------------------

/** What the engine knows of the reply a log is opened for. */
export interface TurnInfo {
  chatId: string;
  title: string;
  replyId: string;
}

/** Where a logger writes, and the caps a file logger keeps. */
export interface LogEnv {
  /** The logs folder; null when the host gave none, so `file@1` records nothing. */
  root: string | null;
  caps: LogCaps;
}

export interface LogUsage {
  bytes: number;
  days: number;
}

export interface LogsOverCaps {
  files: number;
  bytes: number;
  days: number;
}

export interface PruneLogsResult {
  files: number;
  bytes: number;
}

/** A host-redacted non-chat plugin lifecycle event (ADR 0003 D46). */
export interface PluginLifecycleEvent {
  t: string;
  pluginId: string;
  event: string;
  fields?: Record<string, unknown>;
}

/** One reply's log. The engine stamps each event with the reply, round, attempt and purpose. */
export interface TurnLog {
  write(kind: string, fields?: Record<string, unknown>): void | Promise<void>;
  /** Ends the log. A file logger keeps its day file open while another reply of the chat still writes to it. */
  close(): void | Promise<void>;
  /** The day files this reply wrote to: two when it crossed midnight. */
  readonly paths: readonly string[];
}

export interface Logger {
  id: string;
  version: number;
  /** Opens a reply's log, or null when this logger records nothing. */
  open(turn: TurnInfo, env: LogEnv): TurnLog | null | Promise<TurnLog | null>;
  /** Optional management methods for out-of-process logger plugins. */
  usage?(root: string): LogUsage | Promise<LogUsage>;
  overCaps?(root: string, caps: LogCaps, now?: Date): LogsOverCaps | Promise<LogsOverCaps>;
  prune?(root: string, caps: LogCaps, now?: Date): PruneLogsResult | Promise<PruneLogsResult>;
  chatFolder?(root: string, chatId: string): string | null | Promise<string | null>;
  removeChat?(root: string, chatId: string): void | Promise<void>;
  writeError?(root: string): string | null | Promise<string | null>;
  /** Records a non-chat plugin lifecycle event (already redacted by the host). */
  writePluginEvent?(event: PluginLifecycleEvent, env: LogEnv): void | Promise<void>;
}

/** The engine's logger when none is given: records nothing. */
export const DEFAULT_LOGGER = "none@1";

export const loggerTag = (l: Pick<Logger, "id" | "version">) => `${l.id}@${l.version}`;

/** Core built-in no-op Logger used when no Logger plugin is installed (ADR 0001 D23). */
export const NONE_LOGGER: Logger = Object.freeze({
  id: "none",
  version: 1,
  open: () => null,
});
