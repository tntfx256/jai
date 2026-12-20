import { createHmac, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { maxResultChars } from "@jai/plugin-api/spill";
import { resolve } from "@jai/plugin-api/workspace";
import type { ToolResult } from "@jai/plugin-api/contracts";
import type { ToolImplementation } from "@jai/plugin-api/tools";

// File tools have the authority Bash already has: they act as the Mac user, and a relative path starts in the attached folder
// (or the chat's scratch folder). What they add is shape: a read comes back as numbered lines with a way to read on, an edit
// names the exact text it replaces, and a search returns matches instead of a command's raw output.
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_LINES = 400;
const MAX_MATCHES = 100,
  MAX_SEARCHED_FILES = 5000,
  MAX_LINE_CHARS = 240;
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "target",
  ".venv",
]);
const failed = (content: string): ToolResult => ({ content, isError: true });

/** Strict UTF-8: a file in another encoding is refused, never decoded with replacement characters and written back changed. */
const decode = (data: Buffer): string | undefined => {
  if (data.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return undefined;
  }
};

/** Installed tools use the approved canonical path and reject a final symlink or a growing file. */
async function readBounded(file: string, strict: boolean): Promise<Buffer> {
  if (!strict) return fs.readFile(file);
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("File changed before read");
    const buffer = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const after = await handle.stat();
    if (used !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)
      throw new Error("File changed while reading");
    return buffer.subarray(0, used);
  } finally {
    await handle.close();
  }
}

async function readText(
  file: string,
  strict = false,
): Promise<{ text: string; data: Buffer } | ToolResult> {
  let stat;
  try {
    stat = await fs.stat(file);
  } catch {
    return failed(`No such file: ${file}`);
  }
  if (stat.isDirectory())
    return failed(`${file} is a directory. Use search_files, or bash with ls, to look inside it.`);
  if (!stat.isFile()) return failed(`${file} is not a regular file.`);
  if (stat.size > MAX_FILE_BYTES)
    return failed(
      `${file} is ${stat.size} bytes, more than the ${MAX_FILE_BYTES} this tool reads. Read part of it with bash (head, tail, sed -n).`,
    );
  const data = await readBounded(file, strict),
    text = decode(data);
  if (text === undefined)
    return failed(`${file} is not UTF-8 text. Read or change it with bash (iconv, xxd).`);
  return { text, data };
}

// Edits of one file run one after another, so two calls in the same answer cannot each read the old text and lose the other's change.
const editing = new Map<string, Promise<unknown>>();
function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (editing.get(key) ?? Promise.resolve()).then(work, work);
  const settled = run.catch(() => {});
  editing.set(key, settled);
  void settled.then(() => {
    if (editing.get(key) === settled) editing.delete(key);
  });
  return run;
}

/** beforeReplace runs after an edit read its file and before it writes: a seam for tests of a file that changes in between. */
export function createFileTools({
  workspaceRoot,
  beforeReplace,
  beforeCreate,
  authorizePath,
}: {
  workspaceRoot: string;
  beforeReplace?: (file: string) => Promise<void> | void;
  beforeCreate?: (file: string) => Promise<void> | void;
  authorizePath?: (file: string) => Promise<void> | void;
}): Record<string, ToolImplementation> {
  if (!path.isAbsolute(workspaceRoot || "")) throw new Error("workspaceRoot must be absolute");
  return {
    read_file: {
      id: "mac-files",
      version: "1",
      async execute({ path: target, offset = 1, limit = DEFAULT_LINES }, execution) {
        const file = await resolve(workspaceRoot, target, execution);
        await authorizePath?.(file);
        const read = await readText(file, Boolean(authorizePath));
        if (!("text" in read)) return read;
        const lines = read.text.split("\n");
        if (lines.at(-1) === "") lines.pop();
        if (offset > Math.max(lines.length, 1))
          return failed(`${file} has ${lines.length} lines; line ${offset} is past its end.`);
        const header = `${file} (${lines.length} lines)\n`;
        // Lines are numbered so an edit can quote them exactly and a later read can start where this one stopped.
        const out: string[] = [];
        let used = header.length,
          next = offset;
        for (; next <= lines.length && next < offset + limit; next++) {
          const line = `${next}\t${lines[next - 1]}\n`;
          if (used + line.length > maxResultChars - 120) break;
          out.push(line);
          used += line.length;
        }
        if (!out.length && lines.length)
          return failed(
            `Line ${offset} of ${file} is longer than one result holds. Read it with bash (cut -c).`,
          );
        const more =
          next <= lines.length
            ? `[lines ${offset}-${next - 1} of ${lines.length}; read on with offset ${next}]`
            : "";
        return { content: header + out.join("") + more };
      },
    },
    edit_file: {
      id: "mac-files",
      version: "1",
      async execute(
        { path: target, old_text: oldText, new_text: newText, replace_all: replaceAll = false },
        execution,
      ) {
        const named = await resolve(workspaceRoot, target, execution);
        await authorizePath?.(named);
        // Written beside the file first, so a reader never sees half a file.
        const beside = async (file: string, content: string, mode: number) => {
          const temporary = path.join(
            path.dirname(file),
            `.${path.basename(file)}.${randomUUID()}.tmp`,
          );
          await fs.writeFile(temporary, content, { mode, flag: "wx" });
          return temporary;
        };
        if (oldText === "") {
          const exists = `${named} exists. Give the exact text to replace as old_text; an empty old_text only creates a new file.`;
          try {
            await fs.lstat(named);
            return failed(exists);
          } catch {
            /* new file */
          }
          await fs.mkdir(path.dirname(named), { recursive: true });
          await authorizePath?.(named);
          const temporary = await beside(named, newText, 0o644);
          // Linked into place, which fails when the name was taken in the meantime: a file that appeared is never replaced.
          try {
            await beforeCreate?.(named);
            try {
              await fs.link(temporary, named);
            } catch (error) {
              // A volume without hard links: written in place instead, still only when the name is free.
              if (
                !["ENOTSUP", "EPERM", "EOPNOTSUPP"].includes((error as NodeJS.ErrnoException).code!)
              )
                throw error;
              await fs.writeFile(named, newText, { mode: 0o644, flag: "wx" });
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") return failed(exists);
            throw error;
          } finally {
            await fs.rm(temporary, { force: true });
          }
          return { content: `Created ${named} (${newText.split("\n").length} lines).` };
        }
        // A link is edited through to its target: replacing the link itself would leave the real file unchanged and the link gone.
        let file: string;
        try {
          file = await fs.realpath(named);
        } catch {
          return failed(`No such file: ${named}`);
        }
        return inTurn(file, async () => {
          await authorizePath?.(file);
          const read = await readText(file, Boolean(authorizePath));
          if (!("text" in read)) return read;
          const { text, data } = read;
          const count = text.split(oldText).length - 1;
          if (!count)
            return failed(
              `old_text was not found in ${named}. It must match the file exactly, including spaces and line breaks; read the lines again with read_file.`,
            );
          if (count > 1 && !replaceAll)
            return failed(
              `old_text occurs ${count} times in ${named}. Add surrounding lines so it matches once, or set replace_all.`,
            );
          const { mode } = await fs.stat(file);
          const temporary = await beside(
            file,
            replaceAll ? text.split(oldText).join(newText) : text.replace(oldText, () => newText),
            mode & 0o777,
          );
          try {
            await beforeReplace?.(file);
            // Something else may have written the file since it was read: its change is kept, and the model reads again.
            const now = await readBounded(file, Boolean(authorizePath)).catch(() => null);
            if (!now || !now.equals(data))
              return failed(
                `${named} changed while it was being edited. Nothing was written; read it again with read_file.`,
              );
            await fs.rename(temporary, file);
          } finally {
            await fs.rm(temporary, { force: true });
          }
          return {
            content: `Edited ${named}: replaced ${count} occurrence${count === 1 ? "" : "s"}.`,
          };
        });
      },
    },
    search_files: {
      id: "mac-files",
      version: "1",
      async execute({ pattern, path: target = ".", glob }, execution) {
        const root = await resolve(workspaceRoot, target, execution);
        await authorizePath?.(root);
        let expression: RegExp;
        try {
          expression = new RegExp(pattern);
        } catch (error) {
          return failed(`Invalid pattern: ${(error as Error).message}`);
        }
        const suffix = glob ? glob.replace(/^\*+/, "") : "";
        const matches: string[] = [];
        let searched = 0,
          stopped = "";
        const visit = async (entry: string, top: boolean) => {
          if (matches.length >= MAX_MATCHES || stopped) return;
          execution.signal?.throwIfAborted();
          let stat;
          try {
            stat = await fs.lstat(entry);
          } catch {
            if (top) throw new Error(`No such file or folder: ${entry}`);
            return;
          }
          if (authorizePath && (await fs.realpath(entry).catch(() => null)) !== entry) return;
          if (stat.isDirectory()) {
            if (!top && SKIPPED_DIRECTORIES.has(path.basename(entry))) return;
            for (const name of (await fs.readdir(entry)).sort())
              await visit(path.join(entry, name), false);
            return;
          }
          if (!stat.isFile() || stat.size > MAX_FILE_BYTES || (suffix && !entry.endsWith(suffix)))
            return;
          if (++searched > MAX_SEARCHED_FILES) {
            stopped = `stopped after ${MAX_SEARCHED_FILES} files; search a narrower path`;
            return;
          }
          // A file that is not UTF-8 text is skipped: its lines would be matched and shown wrongly.
          const text = decode(await readBounded(entry, Boolean(authorizePath)));
          if (text === undefined) return;
          const lines = text.split("\n");
          for (let i = 0; i < lines.length && matches.length < MAX_MATCHES; i++) {
            if (expression.test(lines[i]))
              matches.push(
                `${path.relative(root, entry) || path.basename(entry)}:${i + 1}: ${lines[i].trim().slice(0, MAX_LINE_CHARS)}`,
              );
          }
        };
        try {
          await visit(root, true);
        } catch (error) {
          if (execution.signal?.aborted) throw error;
          return failed((error as Error).message);
        }
        if (!matches.length)
          return {
            content: `No matches for ${pattern} in ${root}${stopped ? ` (${stopped})` : ""}.`,
          };
        const note =
          matches.length >= MAX_MATCHES
            ? `\n[first ${MAX_MATCHES} matches; narrow the pattern or the path for the rest]`
            : stopped
              ? `\n[${stopped}]`
              : "";
        return {
          content: `${matches.length} match${matches.length === 1 ? "" : "es"} in ${root}:\n${matches.join("\n")}${note}`,
        };
      },
    },
  };
}

// Cursor authentication prevents callers from manufacturing byte offsets or file versions.
const cursorSecret = randomUUID();
type ReadCursor = { byte: number; line: number; limit: number };
const cursorMac = (file: string, version: string, payload: string) =>
  createHmac("sha256", cursorSecret)
    .update(JSON.stringify([file, version, payload]))
    .digest("base64url");
const encodeCursor = (state: ReadCursor, file: string, version: string) => {
  const payload = [state.byte, state.line, state.limit]
    .map((value) => value.toString(36))
    .join("-");
  return `${payload}.${cursorMac(file, version, payload)}`;
};
const decodeCursor = (cursor: string, file: string, version: string): ReadCursor | null => {
  try {
    const [payload, mac, extra] = cursor.split(".");
    if (
      !payload ||
      !mac ||
      extra ||
      mac !== cursorMac(file, version, payload) ||
      !/^[0-9a-z]+-[0-9a-z]+-[0-9a-z]+$/.test(payload)
    )
      return null;
    const [byte, line, limit] = payload.split("-").map((value) => parseInt(value, 36));
    if (
      !Number.isSafeInteger(byte) ||
      byte < 0 ||
      !Number.isSafeInteger(line) ||
      line < 1 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 2000
    )
      return null;
    return { byte, line, limit };
  } catch {
    return null;
  }
};
const fileVersion = (stat: import("node:fs").BigIntStats) =>
  [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
const readError = (code: string, message: string): ToolResult => ({
  content: JSON.stringify({ error: { code, message } }),
  isError: true,
});

/** Bounded byte-range reader. Pages preserve terminators and UTF-8 boundaries. */
export function createStreamingReadTool({
  workspaceRoot,
}: {
  workspaceRoot: string;
}): ToolImplementation {
  return {
    id: "mac-files",
    version: "2",
    contractVersion: "2",
    async execute({ path: target, offset = 1, limit = DEFAULT_LINES, cursor }, execution) {
      const file = await resolve(workspaceRoot, target, execution);
      let handle: Awaited<ReturnType<typeof fs.open>>;
      try {
        handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
      } catch (error) {
        return readError(
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? cursor
              ? "stale_cursor"
              : "not_found"
            : "unavailable",
          `Cannot open ${file}.`,
        );
      }
      try {
        const stat = await handle.stat({ bigint: true });
        if (!stat.isFile()) return readError("invalid_path_type", `${file} is not a regular file.`);
        const version = fileVersion(stat);
        const previous = cursor ? decodeCursor(cursor, file, version) : null;
        if (cursor && !previous)
          return readError(
            "stale_cursor",
            "Cursor is invalid, expired, or belongs to another file version. Start a new read.",
          );
        if (previous && BigInt(previous.byte) > stat.size)
          return readError(
            "stale_cursor",
            "File changed since the previous page. Start a new read.",
          );
        let position = previous?.byte ?? 0,
          line = previous?.line ?? 1;
        limit = previous?.limit ?? limit;
        const size = Number(stat.size);
        const buffer = Buffer.alloc(65536);
        let bufferAt = -1,
          available = 0;
        const byteAt = async (at: number): Promise<number> => {
          if (at >= size) return -1;
          if (at < bufferAt || at >= bufferAt + available) {
            execution.signal?.throwIfAborted();
            bufferAt = at;
            available = (await handle.read(buffer, 0, buffer.length, at)).bytesRead;
            if (!available) return -1;
          }
          return buffer[at - bufferAt];
        };
        // Validate a single scalar at a time, including data skipped to reach an offset.
        const scalar = async (at: number): Promise<{ text: string; length: number } | null> => {
          const first = await byteAt(at);
          if (first < 0) return null;
          const length =
            first < 0x80
              ? 1
              : first >= 0xc2 && first <= 0xdf
                ? 2
                : first >= 0xe0 && first <= 0xef
                  ? 3
                  : first >= 0xf0 && first <= 0xf4
                    ? 4
                    : 0;
          if (!length || first === 0) throw Error("invalid_text");
          if (length === 1) return { text: String.fromCharCode(first), length };
          const bytes = Buffer.alloc(length);
          bytes[0] = first;
          for (let i = 1; i < length; i++) {
            const b = await byteAt(at + i);
            if (b < 0) throw Error("invalid_text");
            bytes[i] = b;
          }
          try {
            return {
              text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
              length,
            };
          } catch {
            throw Error("invalid_text");
          }
        };
        try {
          if (!previous && line < offset) {
            // Validate only the prefix through the requested line boundary, in bounded chunks.
            const validator = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
            const prefix = Buffer.alloc(65536);
            while (line < offset && position < size) {
              execution.signal?.throwIfAborted();
              const { bytesRead } = await handle.read(
                prefix,
                0,
                Math.min(prefix.length, size - position),
                position,
              );
              if (!bytesRead) break;
              let end = 0;
              while (end < bytesRead && line < offset) {
                const newline = prefix.indexOf(10, end);
                if (newline < 0 || newline >= bytesRead) {
                  end = bytesRead;
                  break;
                }
                end = newline + 1;
                line++;
              }
              const scanned = prefix.subarray(0, end);
              if (scanned.includes(0)) throw Error("invalid_text");
              try {
                validator.decode(scanned, { stream: true });
              } catch {
                throw Error("invalid_text");
              }
              position += end;
            }
            try {
              validator.decode();
            } catch {
              throw Error("invalid_text");
            }
          }
          if (!previous && (line < offset || (position === size && offset > 1)))
            return readError("past_end", `Line ${offset} is past the end of ${file}.`);
          const lines: { line: number; text: string; partial?: boolean }[] = [];
          let fragment = "",
            complete = 0;
          // Reserve for the largest possible continuation at this position and the JSON envelope.
          const cursorReserve = encodeCursor(
            { byte: size, line: Number.MAX_SAFE_INTEGER, limit },
            file,
            version,
          ).length;
          let budget =
            16000 -
            JSON.stringify({ path: file, next_cursor: "x".repeat(cursorReserve), lines: [] })
              .length -
            100;
          while (position < size && complete < limit) {
            const char = await scalar(position);
            if (!char) break;
            const cost = JSON.stringify(char.text).length - 2;
            if (budget < cost + 60) break;
            fragment += char.text;
            budget -= cost;
            position += char.length;
            if (char.text === "\n") {
              lines.push({ line, text: fragment });
              fragment = "";
              line++;
              complete++;
              budget -= 60;
            }
          }
          if (fragment) {
            lines.push(
              position < size ? { line, partial: true, text: fragment } : { line, text: fragment },
            );
            if (position === size) line++;
          }
          if (position < size && !lines.length)
            return readError("unavailable", "Path is too long to fit a result page.");
          const after = await handle.stat({ bigint: true });
          let current;
          try {
            current = await fs.stat(file, { bigint: true });
          } catch {
            return readError("stale_cursor", "File changed while reading.");
          }
          if (fileVersion(after) !== version || fileVersion(current) !== version)
            return readError("stale_cursor", "File changed while reading.");
          const next_cursor =
            position < size ? encodeCursor({ byte: position, line, limit }, file, version) : null;
          const content = JSON.stringify({ path: file, next_cursor, lines });
          if (content.length > 16000)
            return readError("unavailable", "Result exceeds the page budget.");
          return { content };
        } catch (error) {
          if ((error as Error).message === "invalid_text")
            return readError("invalid_text", `Invalid UTF-8 text encountered in ${file}.`);
          throw error;
        }
      } finally {
        await handle.close();
      }
    },
  };
}

/** The v1 walker and filters, with an explicit outcome when a bounded scan cannot finish. */
export function createCompleteSearchTool({
  workspaceRoot,
}: {
  workspaceRoot: string;
}): ToolImplementation {
  return {
    id: "mac-files",
    version: "2",
    contractVersion: "2",
    async execute({ pattern, path: target = ".", glob }, execution) {
      const root = await resolve(workspaceRoot, target, execution);
      let expression: RegExp;
      try {
        expression = new RegExp(pattern);
      } catch {
        return readError("invalid_pattern", "Invalid JavaScript regular expression.");
      }
      const suffix = glob ? glob.replace(/^\*+/, "") : "";
      const matches: { path: string; line: number; excerpt: string; excerpt_truncated: boolean }[] =
        [];
      let searched = 0,
        reason: string | undefined;
      const visit = async (entry: string, top: boolean): Promise<void> => {
        if (reason) return;
        execution.signal?.throwIfAborted();
        const stat = await fs.lstat(entry);
        if (stat.isDirectory()) {
          if (!top && SKIPPED_DIRECTORIES.has(path.basename(entry))) return;
          for (const name of (await fs.readdir(entry)).sort()) {
            await visit(path.join(entry, name), false);
            if (reason) break;
          }
          return;
        }
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES || (suffix && !entry.endsWith(suffix)))
          return;
        if (searched >= MAX_SEARCHED_FILES) {
          reason = "file_limit";
          return;
        }
        searched++;
        const source = decode(await fs.readFile(entry));
        if (source === undefined) return;
        const lines = source.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (!expression.test(lines[i])) continue;
          if (matches.length >= MAX_MATCHES) {
            reason = "match_limit";
            return;
          }
          const trimmed = lines[i].trim();
          const splitPair =
            trimmed.length > MAX_LINE_CHARS &&
            /[\uD800-\uDBFF]/.test(trimmed[MAX_LINE_CHARS - 1]) &&
            /[\uDC00-\uDFFF]/.test(trimmed[MAX_LINE_CHARS]);
          const match = {
            path: path.relative(root, entry) || path.basename(entry),
            line: i + 1,
            excerpt: trimmed.slice(0, MAX_LINE_CHARS - (splitPair ? 1 : 0)),
            excerpt_truncated: trimmed.length > MAX_LINE_CHARS,
          };
          // Reserve the partial envelope so the result is never truncated by the transport.
          if (
            JSON.stringify({
              root,
              matches: [...matches, match],
              status: "partial",
              reason: "result_limit",
              next_step: "Narrow the path or pattern and search again.",
            }).length > maxResultChars
          ) {
            reason = "result_limit";
            return;
          }
          matches.push(match);
        }
      };
      try {
        await visit(root, true);
      } catch (error) {
        if (execution.signal?.aborted) throw error;
        return readError(
          (error as NodeJS.ErrnoException).code === "ENOENT" ? "not_found" : "unavailable",
          `Cannot complete search at ${root}: ${(error as Error).message}`,
        );
      }
      return {
        content: JSON.stringify({
          root,
          matches,
          status: reason ? "partial" : "complete",
          ...(reason ? { reason, next_step: "Narrow the path or pattern and search again." } : {}),
        }),
      };
    },
  };
}

/** Atomic multi-hunk edits, with all matches resolved against the original file. */
export function createBatchEditTool({
  workspaceRoot,
  beforeReplace,
}: {
  workspaceRoot: string;
  beforeReplace?: (file: string) => Promise<void> | void;
}): ToolImplementation {
  if (!path.isAbsolute(workspaceRoot || "")) throw new Error("workspaceRoot must be absolute");
  const error = (code: string, message: string, editIndex?: number): ToolResult => ({
    content: JSON.stringify({
      error: { code, message },
      ...(editIndex === undefined ? {} : { edit_index: editIndex }),
    }),
    isError: true,
  });
  const beside = async (file: string, content: string, mode: number) => {
    const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    await fs.writeFile(temporary, content, { mode, flag: "wx" });
    return temporary;
  };
  return {
    id: "mac-files",
    version: "2",
    contractVersion: "2",
    async execute(input, execution) {
      const named = await resolve(workspaceRoot, input.path, execution);
      const batch = Array.isArray(input.edits);
      const edits: { old_text: string; new_text: string; replace_all?: boolean }[] = batch
        ? input.edits
        : [{ old_text: input.old_text, new_text: input.new_text, replace_all: input.replace_all }];
      if (batch && edits.some((edit) => edit.old_text === ""))
        return error(
          "invalid_edit",
          "Empty old_text is only allowed when creating a file.",
          edits.findIndex((edit) => edit.old_text === "") + 1,
        );
      if (!batch && edits[0].old_text === "") {
        try {
          await fs.lstat(named);
          return error("already_exists", `${named} already exists.`);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        await fs.mkdir(path.dirname(named), { recursive: true });
        const temporary = await beside(named, edits[0].new_text, 0o644);
        try {
          try {
            await fs.link(temporary, named);
          } catch (err) {
            if (!["ENOTSUP", "EPERM", "EOPNOTSUPP"].includes((err as NodeJS.ErrnoException).code!))
              throw err;
            await fs.writeFile(named, edits[0].new_text, { mode: 0o644, flag: "wx" });
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST")
            return error("already_exists", `${named} already exists.`);
          throw err;
        } finally {
          await fs.rm(temporary, { force: true });
        }
        return { content: JSON.stringify({ path: named, action: "created", replacements: [] }) };
      }
      let file: string;
      try {
        file = await fs.realpath(named);
      } catch {
        return error("not_found", `No such file: ${named}`);
      }
      return inTurn(file, async () => {
        const read = await readText(file);
        if (!("text" in read)) return error("unavailable", read.content);
        // One byte per UTF-16 source unit bounds bookkeeping independently of match count.
        // Values identify the edit that owns each unit; no replacement is built until validation completes.
        const claimed = new Uint8Array(read.text.length);
        const counts: number[] = [];
        let resultBytes = read.data.length;
        for (let index = 0; index < edits.length; index++) {
          const edit = edits[index];
          let at = 0,
            count = 0;
          while (true) {
            const start = read.text.indexOf(edit.old_text, at);
            if (start < 0) break;
            count++;
            at = start + edit.old_text.length;
            if (count > 1 && !edit.replace_all)
              return error(
                "ambiguous_match",
                `old_text occurs more than once in ${named}.`,
                index + 1,
              );
          }
          if (!count) return error("not_found", `old_text was not found in ${named}.`, index + 1);
          counts.push(count);
          resultBytes +=
            count * (Buffer.byteLength(edit.new_text) - Buffer.byteLength(edit.old_text));
          at = 0;
          while (true) {
            const start = read.text.indexOf(edit.old_text, at);
            if (start < 0) break;
            const end = start + edit.old_text.length;
            for (let position = start; position < end; position++) {
              if (claimed[position])
                return error("overlap", "Replacement ranges overlap.", index + 1);
            }
            claimed.fill(index + 1, start, end);
            at = end;
          }
        }
        if (resultBytes > MAX_FILE_BYTES)
          return error("result_too_large", `Edited file exceeds ${MAX_FILE_BYTES} bytes.`);
        const pieces: string[] = [];
        let at = 0,
          unchanged = 0;
        while (at < read.text.length) {
          const owner = claimed[at];
          if (!owner) {
            at++;
            continue;
          }
          pieces.push(read.text.slice(unchanged, at), edits[owner - 1].new_text);
          at += edits[owner - 1].old_text.length;
          unchanged = at;
        }
        pieces.push(read.text.slice(unchanged));
        const updated = pieces.join("");
        const { mode } = await fs.stat(file);
        const temporary = await beside(file, updated, mode & 0o777);
        try {
          // Creation is subject to umask; restore the source permissions on the staged replacement.
          await fs.chmod(temporary, mode & 0o777);
          await beforeReplace?.(file);
          const now = await fs.readFile(file).catch(() => null);
          if (!now || !now.equals(read.data))
            return error("conflict", `${named} changed while it was being edited.`);
          await fs.rename(temporary, file);
        } finally {
          await fs.rm(temporary, { force: true });
        }
        return { content: JSON.stringify({ path: named, action: "edited", replacements: counts }) };
      });
    },
  };
}
