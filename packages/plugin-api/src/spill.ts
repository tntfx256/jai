import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import type { SpillMeta } from "./contracts.ts";

export const maxResultChars = 16_000;
/** Maximum raw bytes written to disk for a single oversized tool call (2 MiB). */
export const MAX_SPILL_BYTES = 2 * 1024 * 1024;
/** Per-chat spill retention limits to bound disk growth on long-lived chats. */
export const MAX_CHAT_SPILL_FILES = 32;
export const MAX_CHAT_SPILL_BYTES = 16 * 1024 * 1024;
const validChatId = (chatId: unknown): chatId is string =>
  typeof chatId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(chatId);
const cleanToolName = (name: string): string =>
  String(name || "tool")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 32) || "tool";
const SPILL_FILENAME_RE =
  /^[a-zA-Z0-9_-]+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.log$/;

export const cleanHead = (text: string, maxLen: number): string => {
  if (maxLen <= 0) return "";
  let head = text.slice(0, maxLen);
  if (head.length && /[\uD800-\uDBFF]/.test(head.at(-1)!)) head = head.slice(0, -1);
  return head;
};

export const cleanTail = (text: string, maxLen: number): string => {
  if (maxLen <= 0) return "";
  let tail = text.slice(-maxLen);
  if (tail.length && /[\uDC00-\uDFFF]/.test(tail[0]!)) tail = tail.slice(1);
  return tail;
};

export const countLines = (text: string): number => {
  if (!text.length) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
  return text.charCodeAt(text.length - 1) === 10 ? count : count + 1;
};

function capSpillPayload(
  text: string,
  observed?: { bytes?: number; lines?: number },
): { data: Buffer; bytes: number; lines: number; capped: boolean } {
  const raw = Buffer.from(text, "utf8");
  const bytes =
    observed?.bytes !== undefined && observed.bytes >= raw.length ? observed.bytes : raw.length;
  const lines = observed?.lines !== undefined ? observed.lines : countLines(text);
  if (raw.length <= MAX_SPILL_BYTES) {
    return { data: raw, bytes, lines, capped: bytes > MAX_SPILL_BYTES };
  }
  let end = MAX_SPILL_BYTES;
  while (end > 0 && (raw[end]! & 0b1100_0000) === 0b1000_0000) end--;
  return { data: raw.subarray(0, end), bytes, lines, capped: true };
}

function ensureSpillDirSync(spillRoot: string, chatId: unknown): string {
  if (typeof spillRoot !== "string" || !path.isAbsolute(spillRoot))
    throw new Error("Invalid spillRoot");
  if (!validChatId(chatId)) throw new Error("Invalid chatId");
  fs.mkdirSync(spillRoot, { recursive: true, mode: 0o700 });
  const rootStat = fs.lstatSync(spillRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
    throw new Error("Refused symlink or non-directory spillRoot");
  const realRoot = fs.realpathSync(spillRoot);
  const chatDir = path.join(realRoot, chatId);
  fs.mkdirSync(chatDir, { recursive: true, mode: 0o700 });
  const chatStat = fs.lstatSync(chatDir);
  if (chatStat.isSymbolicLink() || !chatStat.isDirectory())
    throw new Error("Refused symlink or non-directory chat spill path");
  if (fs.realpathSync(chatDir) !== chatDir) throw new Error("Spill path escaped chat boundary");
  return chatDir;
}

async function ensureSpillDir(spillRoot: string, chatId: unknown): Promise<string> {
  if (typeof spillRoot !== "string" || !path.isAbsolute(spillRoot))
    throw new Error("Invalid spillRoot");
  if (!validChatId(chatId)) throw new Error("Invalid chatId");
  await fsp.mkdir(spillRoot, { recursive: true, mode: 0o700 });
  const rootStat = await fsp.lstat(spillRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
    throw new Error("Refused symlink or non-directory spillRoot");
  const realRoot = await fsp.realpath(spillRoot);
  const chatDir = path.join(realRoot, chatId);
  await fsp.mkdir(chatDir, { recursive: true, mode: 0o700 });
  const chatStat = await fsp.lstat(chatDir);
  if (chatStat.isSymbolicLink() || !chatStat.isDirectory())
    throw new Error("Refused symlink or non-directory chat spill path");
  if ((await fsp.realpath(chatDir)) !== chatDir)
    throw new Error("Spill path escaped chat boundary");
  return chatDir;
}

function pruneSpillDirSync(chatDir: string, keepPath: string): void {
  const entries = fs
    .readdirSync(chatDir, { withFileTypes: true })
    .filter((e) => SPILL_FILENAME_RE.test(e.name));
  if (entries.length <= 1) return;
  const files: { path: string; size: number; mtimeMs: number; name: string }[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const p = path.join(chatDir, entry.name);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    totalBytes += st.size;
    files.push({ path: p, size: st.size, mtimeMs: st.mtimeMs, name: entry.name });
  }
  if (files.length <= MAX_CHAT_SPILL_FILES && totalBytes <= MAX_CHAT_SPILL_BYTES) return;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  let remaining = files.length;
  for (const file of files) {
    if (remaining <= MAX_CHAT_SPILL_FILES && totalBytes <= MAX_CHAT_SPILL_BYTES) break;
    if (remaining <= 1 || file.path === keepPath) continue;
    try {
      fs.unlinkSync(file.path);
      totalBytes -= file.size;
      remaining--;
    } catch {}
  }
}

async function pruneSpillDir(chatDir: string, keepPath: string): Promise<void> {
  const entries = (await fsp.readdir(chatDir, { withFileTypes: true }).catch(() => [])).filter(
    (e) => SPILL_FILENAME_RE.test(e.name),
  );
  if (entries.length <= 1) return;
  const files: { path: string; size: number; mtimeMs: number; name: string }[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const p = path.join(chatDir, entry.name);
    const st = await fsp.lstat(p).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile()) continue;
    totalBytes += st.size;
    files.push({ path: p, size: st.size, mtimeMs: st.mtimeMs, name: entry.name });
  }
  if (files.length <= MAX_CHAT_SPILL_FILES && totalBytes <= MAX_CHAT_SPILL_BYTES) return;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  let remaining = files.length;
  for (const file of files) {
    if (remaining <= MAX_CHAT_SPILL_FILES && totalBytes <= MAX_CHAT_SPILL_BYTES) break;
    if (remaining <= 1 || file.path === keepPath) continue;
    try {
      await fsp.unlink(file.path);
      totalBytes -= file.size;
      remaining--;
    } catch {}
  }
}

/** Synchronously writes up to MAX_SPILL_BYTES of raw output to `<spillRoot>/<chatId>/<tool>-<uuid>.log`. */
export function writeSpillSync(
  spillRoot: string,
  chatId: unknown,
  name: string,
  text: string,
  observed?: { bytes?: number; lines?: number },
): SpillMeta {
  const chatDir = ensureSpillDirSync(spillRoot, chatId);
  const { data, bytes, lines, capped } = capSpillPayload(text, observed);
  const filePath = path.join(chatDir, `${cleanToolName(name)}-${randomUUID()}.log`);
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(
    filePath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
    0o600,
  );
  try {
    fs.writeFileSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
  try {
    pruneSpillDirSync(chatDir, filePath);
  } catch {}
  return { path: filePath, bytes, lines, capped };
}

/** Asynchronously writes up to MAX_SPILL_BYTES of raw output to `<spillRoot>/<chatId>/<tool>-<uuid>.log`. */
export async function writeSpill(
  spillRoot: string,
  chatId: unknown,
  name: string,
  text: string,
  observed?: { bytes?: number; lines?: number },
): Promise<SpillMeta> {
  const chatDir = await ensureSpillDir(spillRoot, chatId);
  const { data, bytes, lines, capped } = capSpillPayload(text, observed);
  const filePath = path.join(chatDir, `${cleanToolName(name)}-${randomUUID()}.log`);
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const handle = await fsp.open(
    filePath,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
    0o600,
  );
  try {
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
  await pruneSpillDir(chatDir, filePath).catch(() => {});
  return { path: filePath, bytes, lines, capped };
}

/** Removes only JAI-owned spill files inside `<spillRoot>/<chatId>` without following symlinks or deleting foreign files. */
export async function cleanupSpillDirs(
  spillRoot: string | null | undefined,
  chatIds: readonly string[],
): Promise<void> {
  if (!spillRoot || !path.isAbsolute(spillRoot)) return;
  const rootStat = await fsp.lstat(spillRoot).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
  const realRoot = await fsp.realpath(spillRoot).catch(() => null);
  if (!realRoot) return;
  for (const chatId of chatIds) {
    if (!validChatId(chatId)) continue;
    const chatDir = path.join(realRoot, chatId);
    const chatStat = await fsp.lstat(chatDir).catch(() => null);
    if (!chatStat) continue;
    if (chatStat.isSymbolicLink()) {
      await fsp.unlink(chatDir).catch(() => {});
      continue;
    }
    if (!chatStat.isDirectory()) continue;
    if ((await fsp.realpath(chatDir).catch(() => null)) !== chatDir) continue;
    const entries = await fsp.readdir(chatDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!SPILL_FILENAME_RE.test(entry.name)) continue;
      const target = path.join(chatDir, entry.name);
      const st = await fsp.lstat(target).catch(() => null);
      if (st && !st.isSymbolicLink() && st.isFile()) {
        await fsp.unlink(target).catch(() => {});
      }
    }
    await fsp.rmdir(chatDir).catch(() => {});
  }
}

/** Formats an oversized output into a surrogate-safe head/tail preview with exact spill path, bytes and line counts. */
export function formatSpillPreview(
  name: string,
  text: string,
  spill: SpillMeta | null,
  maxChars = maxResultChars,
): string {
  if (text.length <= maxChars && !spill?.capped) return text;
  const note = spill
    ? `\n[output truncated: ${name} output (${spill.bytes} bytes, ${spill.lines} lines${spill.capped ? `, capped at ${MAX_SPILL_BYTES} bytes` : ""}) spilled to ${spill.path} — inspect slices with sed -n, head, or tail]\n`
    : "\n[output truncated]\n";
  const keep = maxChars - note.length;
  if (keep <= 0) return cleanHead(note.trim(), maxChars);
  const headLen = Math.floor(keep * 0.6);
  const tailLen = keep - headLen;
  return cleanHead(text, headLen) + note + (tailLen > 0 ? cleanTail(text, tailLen) : "");
}

/**
 * What a plain command's result ends with when the command went on as a job (bash-jobs.ts), and the job it names. A result that ends so
 * is never a command's own output: that is followed by how it ended.
 */
export const KEPT_END = "Do not run it again.]";
export const keptNote = (jobId: string, seconds: number) =>
  `[Still running after ${seconds} seconds. It goes on as background job ${jobId}: use action "wait" with this jobId to wait for it, "tail" to read it, "stop" to end it. ${KEPT_END}`;
export const keptJob = (end: unknown): string | undefined =>
  typeof end === "string"
    ? /\[Still running after \d+ seconds\. It goes on as background job ([0-9a-f-]{36}):[^\n]*\]$/.exec(
        end,
      )?.[1]
    : undefined;
