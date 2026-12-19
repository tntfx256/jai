import { createHmac, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import type { Ignore } from "ignore";
const ignore = createRequire(import.meta.url)("ignore") as (options: {
  ignorecase: boolean;
}) => Ignore;
import picomatch from "picomatch";
import { prepareBashWorkspace } from "@jai/plugin-api/workspace";
import type { ToolResult } from "@jai/plugin-api/contracts";
import type { ToolImplementation } from "@jai/plugin-api/tools";

const exec = promisify(execFile);
const secret = randomUUID();
const excluded = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  ".next",
  "target",
  ".venv",
]);
const failure = (code: string, message: string): ToolResult => ({
  content: JSON.stringify({ error: { code, message } }),
  isError: true,
});
const sign = (query: unknown, payload: string) =>
  createHmac("sha256", secret)
    .update(JSON.stringify([query, payload]))
    .digest("base64url");
const cursorFor = (query: unknown, last: string) => {
  const payload = Buffer.from(JSON.stringify([last, Date.now() + 3600000])).toString("base64url");
  return `${payload}.${sign(query, payload)}`;
};
function cursorLast(cursor: string, query: unknown): string | null {
  try {
    const [payload, mac, extra] = cursor.split(".");
    if (!payload || !mac || extra || sign(query, payload) !== mac) return null;
    const [last, expires] = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof last === "string" && typeof expires === "number" && expires > Date.now()
      ? last
      : null;
  } catch {
    return null;
  }
}
async function readIgnoreFile(file: string, signal: AbortSignal): Promise<string | null> {
  signal.throwIfAborted();
  let handle;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw Error(`Ignore file is not a regular file: ${file}`);
    if (stat.size > 1024 * 1024) throw Error(`Ignore file exceeds 1 MiB: ${file}`);
    const buffer = Buffer.alloc(1024 * 1024 + 1);
    let used = 0;
    while (used < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > 1024 * 1024) throw Error(`Ignore file exceeds 1 MiB: ${file}`);
    return buffer.toString("utf8", 0, used);
  } finally {
    await handle.close();
  }
}
function validGlob(glob: string): boolean {
  if (glob.startsWith("/") || glob.split("/").some((part) => part === "..") || glob.includes("\\"))
    return false;
  let brackets = 0,
    braces = 0;
  for (const ch of glob) {
    if (ch === "[") brackets++;
    if (ch === "]") {
      if (!brackets--) return false;
    }
    if (ch === "{") braces++;
    if (ch === "}") {
      if (!braces--) return false;
    }
  }
  return brackets === 0 && braces === 0;
}

// Git reports one four-field record per input, including nonmatches with -n.
async function ignoredPaths(
  args: string[],
  entries: string[],
  signal: AbortSignal,
): Promise<Set<string>> {
  if (!entries.length) return new Set();
  return new Promise((resolve, reject) => {
    const child = spawn(
      "git",
      [...args, "check-ignore", "--no-index", "-z", "-v", "-n", "--stdin"],
      { stdio: ["pipe", "pipe", "pipe"], signal },
    );
    const chunks: Buffer[] = [],
      errors: Buffer[] = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => errors.push(chunk));
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0 && code !== 1)
        return reject(Error(Buffer.concat(errors).toString() || "Git ignore check failed"));
      const fields = Buffer.concat(chunks).toString("utf8").split("\0"),
        ignored = new Set<string>();
      for (let i = 0; i + 3 < fields.length; i += 4)
        if (fields[i] && !fields[i + 2].startsWith("!")) ignored.add(fields[i + 3]);
      resolve(ignored);
    });
    child.stdin.end(entries.join("\0") + "\0");
  });
}

export function createFindPathsTool({
  workspaceRoot,
}: {
  workspaceRoot: string;
}): ToolImplementation {
  return {
    id: "mac-files",
    version: "1",
    async execute(
      { glob, path: target = ".", kind = "any", include_ignored: includeIgnored = false, cursor },
      execution,
    ) {
      const base = await prepareBashWorkspace(
        workspaceRoot,
        execution.chatId,
        execution.signal,
        execution.workspaceFolder,
      );
      const root = path.resolve(base, target);
      if (!validGlob(glob)) return failure("invalid_glob", "Use a valid relative path glob.");
      const query = [root, glob, kind, includeIgnored];
      const last = cursor ? cursorLast(cursor, query) : "";
      if (cursor && last === null)
        return failure("stale_cursor", "Cursor expired or does not match this search.");
      let stat;
      try {
        stat = await fs.stat(root);
      } catch (error) {
        return failure(
          (error as NodeJS.ErrnoException).code === "ENOENT" ? "not_found" : "unavailable",
          `Cannot access ${root}.`,
        );
      }
      if (!stat.isDirectory())
        return failure("invalid_path_type", "Search root must be a directory.");
      let temporary: string | undefined;
      try {
        let gitArgs: string[] = [];
        if (!includeIgnored) {
          try {
            await exec("git", ["-C", root, "rev-parse", "--show-toplevel"], {
              signal: execution.signal,
            });
            gitArgs = ["-C", root];
          } catch (error) {
            if (execution.signal.aborted) throw error;
            temporary = await fs.mkdtemp(path.join(tmpdir(), "jai-find-git-"));
            await exec("git", ["init", "--bare", "--quiet", temporary], {
              signal: execution.signal,
            });
            gitArgs = [`--git-dir=${temporary}`, `--work-tree=${root}`];
          }
        }
        const entries: { path: string; kind: "file" | "directory" }[] = [];
        const match = picomatch(glob, { dot: includeIgnored });
        type Rule = { base: string; matcher: Ignore };
        const visit = async (
          relative: string,
          ignoreRules: Rule[] = [],
          rgRules: Rule[] = [],
        ): Promise<void> => {
          execution.signal.throwIfAborted();
          const dir = path.join(root, relative);
          if (!includeIgnored) {
            for (const name of [".ignore", ".rgignore"]) {
              const contents = await readIgnoreFile(path.join(dir, name), execution.signal);
              if (contents !== null) {
                if (name === ".ignore")
                  ignoreRules = [
                    ...ignoreRules,
                    { base: relative, matcher: ignore({ ignorecase: false }).add(contents) },
                  ];
                else
                  rgRules = [
                    ...rgRules,
                    { base: relative, matcher: ignore({ ignorecase: false }).add(contents) },
                  ];
              }
            }
          }
          const names = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
            a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
          );
          const candidates = names.filter(
            (item) =>
              !(item.isDirectory() && excluded.has(item.name)) &&
              ![".git", ".hg", ".svn"].includes(item.name) &&
              (includeIgnored || !item.name.startsWith(".")) &&
              (item.isDirectory() || item.isFile()),
          );
          const absolute = candidates.map(
            (item) => path.join(dir, item.name) + (item.isDirectory() ? "/" : ""),
          );
          const ignored = includeIgnored
            ? new Set<string>()
            : await ignoredPaths(gitArgs, absolute, execution.signal);
          for (let i = 0; i < candidates.length; i++) {
            const item = candidates[i];
            const next = relative ? `${relative}/${item.name}` : item.name;
            let isIgnored = ignored.has(absolute[i]);
            for (const rule of [...ignoreRules, ...rgRules]) {
              const scoped = rule.base ? next.slice(rule.base.length + 1) : next;
              const verdict = rule.matcher.test(scoped + (item.isDirectory() ? "/" : ""));
              if (verdict.ignored) isIgnored = true;
              else if (verdict.unignored) isIgnored = false;
            }
            if (isIgnored) continue;
            const entryKind = item.isDirectory() ? "directory" : "file";
            if (
              (kind === "any" || kind === entryKind) &&
              match(glob.includes("/") ? next : item.name)
            )
              entries.push({ path: next, kind: entryKind });
            if (item.isDirectory()) await visit(next, ignoreRules, rgRules);
          }
        };
        await visit("");
        entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        const remaining = entries.filter((entry) => entry.path > (last ?? ""));
        const matches: typeof entries = [];
        for (const entry of remaining) {
          const next = [...matches, entry],
            continuation = cursorFor(query, entry.path);
          if (
            next.length > 100 ||
            continuation.length > 8192 ||
            JSON.stringify({ root, matches: next, status: "partial", next_cursor: continuation })
              .length > 16000
          )
            break;
          matches.push(entry);
        }
        if (remaining.length && !matches.length)
          return failure(
            "scan_budget_exceeded",
            "A path is too long to fit in a result. Narrow the search root.",
          );
        const more = remaining.length > matches.length;
        return {
          content: JSON.stringify({
            root,
            matches,
            status: more ? "partial" : "complete",
            next_cursor: more ? cursorFor(query, matches[matches.length - 1].path) : null,
          }),
        };
      } catch (error) {
        if (execution.signal.aborted) throw error;
        return failure("unavailable", `Cannot complete path search: ${(error as Error).message}`);
      } finally {
        if (temporary) await fs.rm(temporary, { recursive: true, force: true });
      }
    },
  };
}
