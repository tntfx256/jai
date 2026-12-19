import { constants } from "node:fs";
import { access, opendir, open, readFile, realpath, stat, lstat } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fuzzy } from "@jai/engine/fuzzy";
import { startsProgram } from "./open-targets.ts";
import { parseGitStatus, type GitStatus } from "./files-git.ts";

/**
 * The Files pane's reads (docs/file-explorer-plan.md). Read only: nothing here writes, renames or deletes. The renderer names a chat and a
 * path **relative to the chat's folder**; the root comes from the engine, never from the renderer. A path that leaves the root, through
 * `..` or a symlink, is refused, and the bytes are read through one handle that was opened on the real path, so a file swapped after the
 * check is refused; a folder swapped for a link is caught by a second `realpath` after the open, which narrows the race and does not close it (the page cannot create links, so the window is for another process writing in the folder). Everything is asynchronous: no call here blocks the main process (decision 10 of the plan).
 *
 * Absolute reads are authorized by the host before these helpers are called.
 */

export const limits = {
  /** The most entries one folder lists; the rest is reported as "more". */ entries: 5_000,
  text: 2 * 1024 * 1024,
  image: 25 * 1024 * 1024,
  pdf: 50 * 1024 * 1024,
  path: 1024,
  gitBytes: 4 * 1024 * 1024,
  gitMs: 5_000,
  gitCacheMs: 2_000,
  /** The "@" list's walk of the folder: how far it goes, how long it may take, how long its answer is kept, how many it returns. */
  searchEntries: 20_000,
  searchMs: 1_500,
  searchCacheMs: 15_000,
  searchResults: 20,
};

export type FoundPath = { path: string; kind: "file" | "folder" };
export type SearchAnswer = { ok: true; found: FoundPath[] } | { ok: false; code: FileCode };

export type FileCode = "no-folder" | "missing" | "refused" | "unreadable" | "gone";
export type Entry = {
  name: string;
  kind: "file" | "folder";
  /** A symlink inside the root, shown as what it points at. */ link?: boolean;
};
export type ListAnswer =
  | { ok: true; entries: Entry[]; more: boolean }
  | { ok: false; code: FileCode };

export type ReadKind = "text" | "markdown" | "image" | "pdf" | "other";
export type ReadAnswer =
  | {
      ok: true;
      name: string;
      kind: ReadKind;
      size: number;
      mime?: string;
      /** The file's text (kinds text and markdown). */ text?: string;
      /** The file's bytes (kinds image and pdf). */ bytes?: Uint8Array;
      /** The existing Open call would open this file (otherwise it can only be revealed). */ open: boolean;
      /** Which version of the file this is (modified time, size and identity): the same while it is unchanged, and what `stamp` answers. */
      stamp: string;
      /** Why there is nothing to show. */ reason?: "too-large" | "binary" | "unsupported";
    }
  | { ok: false; code: FileCode };

export type StampAnswer = { ok: true; stamp: string } | { ok: false; code: FileCode };

export type GitAnswer =
  | { ok: true; status: Record<string, GitStatus> }
  | { ok: false; code: "no-repo" | "no-git" | "too-slow" | "too-big" | "failed" | "cancelled" };

const hiddenNames = new Set([".git", ".DS_Store"]);
/** Folders the "@" list does not go into: what tools make, not what a person points at. */
const unsearched = new Set(
  "node_modules dist build out target coverage vendor Pods DerivedData __pycache__ venv".split(" "),
);
const textExtensions =
  /\.(txt|log|json|jsonl|ya?ml|toml|xml|csv|tsv|ini|conf|cfg|env|diff|patch|sql|lock|html?|css|scss|less|[cm]?[jt]sx?|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|m|cs|php|lua|r|py|sh|zsh|bash|fish|gitignore|gitattributes|editorconfig|mdx)$/i;
const markdownExtensions = /\.(md|markdown)$/i;
const imageTypes: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
};

/** Which version of a file `info` describes: changes when the file is written, replaced (a save by rename) or resized. */
const stampOf = (info: { mtimeMs: number; size: number; ino: number }) =>
  `${info.mtimeMs}:${info.size}:${info.ino}`;

const isInside = (root: string, target: string) =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** Strict UTF-8 with no NUL: a file in another encoding is not shown as text. */
function decode(data: Uint8Array): string | undefined {
  if (data.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return undefined;
  }
}

/** A name that cannot be a path: used for what the renderer sends as a folder or file path, relative to the root. */
function validRelative(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= limits.path &&
    !value.includes("\0") &&
    !path.isAbsolute(value)
  );
}

type Deps = {
  /** The working folder of a chat, or null (no folder, or an unknown chat). */
  resolveFolder: (chatId: string) => string | null;
  /** The git binary to run, or null; replaced in tests. */
  findGit?: () => Promise<string | null> | string | null;
  /** Replaced in tests. */
  spawnGit?: typeof spawn;
  now?: () => number;
};

/** Git as a program that does not raise the Xcode installer: the Command Line Tools' own, or Homebrew's. Found once. */
let foundGit: Promise<string | null> | undefined;
const executable = (file: string) =>
  access(file, constants.X_OK).then(
    () => true,
    () => false,
  );
const gitCandidates = [
  "/Library/Developer/CommandLineTools/usr/bin/git",
  "/Applications/Xcode.app/Contents/Developer/usr/bin/git",
  "/opt/homebrew/bin/git",
  "/usr/local/bin/git",
];
export function findGitBinary(exists?: (file: string) => Promise<boolean>): Promise<string | null> {
  const look = async (has: (file: string) => Promise<boolean>) => {
    for (const candidate of gitCandidates) if (await has(candidate)) return candidate;
    return null;
  };
  return exists ? look(exists) : (foundGit ??= look(executable));
}

export function createFiles(deps: Deps) {
  const now = deps.now ?? Date.now;
  const spawnGit = deps.spawnGit ?? spawn;
  const gitBinary = deps.findGit ?? (() => findGitBinary());

  /** The real root of a chat's folder, computed at each call. */
  async function rootOf(chatId: unknown): Promise<{ root: string } | { code: FileCode }> {
    if (typeof chatId !== "string" || !chatId || chatId.length > 256) return { code: "refused" };
    let folder: string | null;
    try {
      folder = deps.resolveFolder(chatId);
    } catch {
      return { code: "refused" };
    }
    if (!folder) return { code: "no-folder" };
    try {
      const root = await realpath(folder);
      if (root !== folder) return { code: "refused" };
      if (!(await stat(root)).isDirectory()) return { code: "missing" };
      return { root };
    } catch {
      return { code: "missing" };
    }
  }

  /** A path relative to the root, as a real path inside it, or why not. */
  async function inside(
    chatId: unknown,
    relative: unknown,
  ): Promise<{ root: string; real: string } | { code: FileCode }> {
    const found = await rootOf(chatId);
    if ("code" in found) return found;
    if (relative === "" || relative === undefined) return { root: found.root, real: found.root };
    if (!validRelative(relative)) return { code: "refused" };
    const target = path.resolve(found.root, relative);
    if (!isInside(found.root, target)) return { code: "refused" };
    let real: string;
    try {
      real = await realpath(target);
    } catch {
      return { code: "gone" };
    }
    if (!isInside(found.root, real)) return { code: "refused" };
    return { root: found.root, real };
  }

  /** Every file and folder under a root that the "@" list can offer. Links are not followed, so it cannot leave the root. */
  async function walk(root: string): Promise<FoundPath[]> {
    const found: FoundPath[] = [];
    const started = now();
    const folders = [""];
    for (let next = 0; next < folders.length; next++) {
      if (found.length >= limits.searchEntries || now() - started > limits.searchMs) break;
      try {
        for await (const item of await opendir(path.join(root, folders[next]))) {
          if (found.length >= limits.searchEntries) break;
          if (hiddenNames.has(item.name)) continue;
          const relative = folders[next] ? `${folders[next]}/${item.name}` : item.name;
          if (item.isDirectory()) {
            if (unsearched.has(item.name) || item.name.startsWith(".")) continue;
            found.push({ path: relative, kind: "folder" });
            folders.push(relative);
          } else if (item.isFile()) found.push({ path: relative, kind: "file" });
        }
      } catch {
        /* a folder that cannot be read is left out */
      }
    }
    return found;
  }

  const walked = new Map<string, { at: number; paths: Promise<FoundPath[]> }>();
  async function search(chatId: unknown, query: unknown): Promise<SearchAnswer> {
    const found = await rootOf(chatId);
    if ("code" in found) return { ok: false, code: found.code };
    if (typeof query !== "string" || !query || query.length > 128) return { ok: true, found: [] };
    let kept = walked.get(found.root);
    if (!kept || now() - kept.at > limits.searchCacheMs) {
      for (const [root, old] of walked)
        if (now() - old.at > limits.searchCacheMs) walked.delete(root);
      kept = { at: now(), paths: walk(found.root) };
      walked.set(found.root, kept);
    }
    const ranked: { item: FoundPath; score: number }[] = [];
    for (const item of await kept.paths) {
      const name = fuzzy(query, path.posix.basename(item.path));
      // A match in the name beats one that needs the folders.
      const match = name ?? fuzzy(query, item.path);
      if (match) ranked.push({ item, score: match.score + (name ? 1_000 : 0) });
    }
    ranked.sort((a, b) => b.score - a.score || a.item.path.length - b.item.path.length);
    return { ok: true, found: ranked.slice(0, limits.searchResults).map((entry) => entry.item) };
  }

  async function list(chatId: unknown, relative: unknown): Promise<ListAnswer> {
    const found = await inside(chatId, relative);
    if ("code" in found) return { ok: false, code: found.code };
    const entries: Entry[] = [];
    let more = false;
    try {
      const directory = await opendir(found.real);
      try {
        for await (const item of directory) {
          if (hiddenNames.has(item.name)) continue;
          if (entries.length >= limits.entries) {
            more = true;
            break;
          }
          if (item.isDirectory()) entries.push({ name: item.name, kind: "folder" });
          else if (item.isFile()) entries.push({ name: item.name, kind: "file" });
          else if (item.isSymbolicLink()) {
            // Only a symlink is resolved: it is shown as what it points at, when that stays inside the root.
            try {
              const target = await realpath(path.join(found.real, item.name));
              if (!isInside(found.root, target)) continue;
              const info = await stat(target);
              if (info.isDirectory()) entries.push({ name: item.name, kind: "folder", link: true });
              else if (info.isFile()) entries.push({ name: item.name, kind: "file", link: true });
            } catch {
              /* a link to nothing is not listed */
            }
          }
        }
      } finally {
        await directory.close().catch(() => {});
      }
    } catch {
      return { ok: false, code: "unreadable" };
    }
    entries.sort((a, b) =>
      a.kind === b.kind
        ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
        : a.kind === "folder"
          ? -1
          : 1,
    );
    return { ok: true, entries, more };
  }

  async function read(chatId: unknown, relative: unknown): Promise<ReadAnswer> {
    if (typeof relative !== "string" || relative === "") return { ok: false, code: "refused" };
    const found = await inside(chatId, relative);
    if ("code" in found) return { ok: false, code: found.code };
    return readReal(found.real);
  }

  /** A file the person clicked a link to, anywhere on the Mac: the same read, with no folder to stay inside. */
  async function readPath(absolute: unknown, canonicalOnly = false): Promise<ReadAnswer> {
    if (
      typeof absolute !== "string" ||
      !path.isAbsolute(absolute) ||
      absolute.length > limits.path ||
      absolute.includes("\0")
    )
      return { ok: false, code: "refused" };
    const real = await realpath(absolute).catch(() => null);
    return real
      ? !canonicalOnly || real === absolute
        ? readReal(real)
        : { ok: false, code: "refused" }
      : { ok: false, code: "gone" };
  }

  /** Which version of a file is there now, by the same checks as a read and without reading it: a preview asks to know whether to read again. */
  async function stampReal(real: string): Promise<StampAnswer> {
    try {
      const info = await stat(real);
      return info.isFile() ? { ok: true, stamp: stampOf(info) } : { ok: false, code: "refused" };
    } catch {
      return { ok: false, code: "gone" };
    }
  }
  async function stamp(chatId: unknown, relative: unknown): Promise<StampAnswer> {
    if (typeof relative !== "string" || relative === "") return { ok: false, code: "refused" };
    const found = await inside(chatId, relative);
    return "code" in found ? { ok: false, code: found.code } : stampReal(found.real);
  }
  async function stampPath(absolute: unknown, canonicalOnly = false): Promise<StampAnswer> {
    if (
      typeof absolute !== "string" ||
      !path.isAbsolute(absolute) ||
      absolute.length > limits.path ||
      absolute.includes("\0")
    )
      return { ok: false, code: "refused" };
    const real = await realpath(absolute).catch(() => null);
    return real
      ? !canonicalOnly || real === absolute
        ? stampReal(real)
        : { ok: false, code: "refused" }
      : { ok: false, code: "gone" };
  }

  /** The real path of a file given from the chat's folder (and inside it), or absolutely; null otherwise. */
  async function realPath(chatId: unknown, target: unknown): Promise<string | null> {
    if (typeof target !== "string" || !target || target.length > limits.path) return null;
    if (target.includes("\0")) return null;
    if (path.isAbsolute(target)) return realpath(target).catch(() => null);
    const found = await inside(chatId, target);
    return "code" in found ? null : found.real;
  }

  /** One file by its real path, with every check against a swap between looking and reading. */
  async function readReal(real: string): Promise<ReadAnswer> {
    const found = { real };
    const name = path.basename(found.real);
    const extension = path.extname(name).slice(1).toLowerCase();
    // One handle on the real path: not a link (O_NOFOLLOW), and never a pipe that blocks (O_NONBLOCK).
    let handle;
    try {
      handle = await open(
        found.real,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch {
      return { ok: false, code: "unreadable" };
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) return { ok: false, code: "refused" };
      // The path was swapped between the check and the open: the handle must still be the file the real path names.
      const again = await lstat(found.real).catch(() => null);
      if (!again || again.ino !== info.ino || again.dev !== info.dev)
        return { ok: false, code: "refused" };
      // O_NOFOLLOW covers only the last name: a folder above it that became a link to somewhere else since the check shows as a different real path.
      const after = await realpath(found.real).catch(() => null);
      if (after !== found.real) return { ok: false, code: "refused" };
      const opens = !startsProgram(found.real, info.mode, false);
      const stamp = stampOf(info);
      const kind: ReadKind = markdownExtensions.test(name)
        ? "markdown"
        : extension in imageTypes
          ? "image"
          : extension === "pdf"
            ? "pdf"
            : "text";
      const cap = kind === "image" ? limits.image : kind === "pdf" ? limits.pdf : limits.text;
      if (info.size > cap)
        return {
          ok: true,
          name,
          kind: kind === "text" || kind === "markdown" ? "other" : kind,
          size: info.size,
          open: opens,
          stamp,
          reason: "too-large",
        };
      const buffer = Buffer.alloc(Math.min(info.size, cap) + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      // A file that grew past its cap while it was read is too large, whatever its size was.
      if (bytesRead > cap)
        return {
          ok: true,
          name,
          kind: kind === "text" || kind === "markdown" ? "other" : kind,
          size: bytesRead,
          open: opens,
          stamp,
          reason: "too-large",
        };
      const data = new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead);
      if (kind === "image")
        return {
          ok: true,
          name,
          kind,
          size: bytesRead,
          mime: imageTypes[extension],
          bytes: data,
          open: opens,
          stamp,
        };
      if (kind === "pdf")
        return {
          ok: true,
          name,
          kind,
          size: bytesRead,
          mime: "application/pdf",
          bytes: data,
          open: opens,
          stamp,
        };
      // Text is judged on the whole read, not on a prefix that could split a character.
      const text = decode(data);
      if (text === undefined)
        return {
          ok: true,
          name,
          kind: "other",
          size: bytesRead,
          open: opens,
          stamp,
          reason: textExtensions.test(name) || kind === "markdown" ? "binary" : "unsupported",
        };
      return { ok: true, name, kind, size: bytesRead, text, open: opens, stamp };
    } catch {
      return { ok: false, code: "unreadable" };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  // Git status. One run per root at a time, shared by every waiter and killed when the last waiter leaves; its answer is kept for a
  // couple of seconds so a burst (a chat switched away and back) starts nothing new. A fresh request (a show, a refresh) skips the cache.
  type Run = {
    waiters: number;
    promise: Promise<GitAnswer>;
    kill: () => void;
  };
  const runs = new Map<string, Run>();
  const cached = new Map<string, { at: number; answer: GitAnswer }>();

  /** `git` in the root with fixed arguments and a clean environment; resolves with its stdout, or why not. */
  function git(
    binary: string,
    root: string,
    args: string[],
    signal: AbortSignal,
    maxBytes: number,
  ): Promise<{ ok: true; out: Buffer } | { ok: false; code: "too-big" | "failed" | "cancelled" }> {
    return new Promise((resolve) => {
      const env: Record<string, string> = {
        PATH: "/usr/bin:/bin",
        HOME: process.env.HOME ?? "",
        LC_ALL: "C",
        GIT_TERMINAL_PROMPT: "0",
      };
      const child = spawnGit(binary, args, {
        cwd: root,
        env,
        stdio: ["ignore", "pipe", "ignore"],
        signal,
        detached: true,
      });
      const chunks: Buffer[] = [];
      let bytes = 0;
      let settled = false;
      const finish = (answer: Parameters<typeof resolve>[0]) => {
        if (settled) return;
        settled = true;
        resolve(answer);
      };
      const killGroup = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
        }
      };
      child.stdout?.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          killGroup();
          finish({ ok: false, code: "too-big" });
          return;
        }
        chunks.push(chunk);
      });
      signal.addEventListener("abort", () => {
        killGroup();
        finish({ ok: false, code: "cancelled" });
      });
      // A run that was cancelled ends as cancelled, whichever of these Node reports first (it kills the child itself when the signal aborts).
      child.on("error", () => finish({ ok: false, code: signal.aborted ? "cancelled" : "failed" }));
      child.on("close", (code) =>
        finish(
          code === 0 && !signal.aborted
            ? { ok: true, out: Buffer.concat(chunks) }
            : { ok: false, code: signal.aborted ? "cancelled" : "failed" },
        ),
      );
    });
  }

  async function runStatus(chatId: string, signal: AbortSignal): Promise<GitAnswer> {
    const found = await rootOf(chatId);
    if ("code" in found) return { ok: false, code: "no-repo" };
    const binary = await gitBinary();
    if (!binary) return { ok: false, code: "no-git" };
    const deadline = AbortSignal.timeout(limits.gitMs);
    const both = AbortSignal.any([signal, deadline]);
    const inRepo = await git(
      binary,
      found.root,
      ["--no-optional-locks", "rev-parse", "--is-inside-work-tree", "--show-prefix"],
      both,
      4096,
    );
    if (!inRepo.ok) {
      if (deadline.aborted) return { ok: false, code: "too-slow" };
      return { ok: false, code: inRepo.code === "cancelled" ? "cancelled" : "no-repo" };
    }
    const [inside, prefix = ""] = inRepo.out.toString("utf8").split("\n");
    if (inside !== "true") return { ok: false, code: "no-repo" };
    const result = await git(
      binary,
      found.root,
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "status",
        "--porcelain=v2",
        "-z",
        "--ignored=traditional",
        "--ignore-submodules=dirty",
        "--",
        ".",
      ],
      both,
      limits.gitBytes,
    );
    if (!result.ok) {
      if (deadline.aborted) return { ok: false, code: "too-slow" };
      return { ok: false, code: result.code };
    }
    return { ok: true, status: parseGitStatus(result.out.toString("utf8"), prefix) };
  }

  function gitStatus(chatId: unknown, options: { fresh?: boolean } = {}): Promise<GitAnswer> {
    if (typeof chatId !== "string" || !chatId || chatId.length > 256)
      return Promise.resolve({ ok: false, code: "failed" });
    const hit = cached.get(chatId);
    if (!options.fresh && hit && now() - hit.at < limits.gitCacheMs)
      return Promise.resolve(hit.answer);
    const running = runs.get(chatId);
    if (running) {
      running.waiters++;
      return running.promise;
    }
    const controller = new AbortController();
    const run: Run = {
      waiters: 1,
      kill: () => controller.abort(),
      promise: runStatus(chatId, controller.signal).then(
        (answer) => {
          if (runs.get(chatId) === run) runs.delete(chatId);
          // A cancelled run leaves nothing in the cache.
          if (answer.ok || answer.code !== "cancelled") cached.set(chatId, { at: now(), answer });
          return answer;
        },
        () => {
          if (runs.get(chatId) === run) runs.delete(chatId);
          return { ok: false, code: "failed" } as GitAnswer;
        },
      ),
    };
    runs.set(chatId, run);
    return run.promise;
  }

  /** One waiter leaves (the chat or the pane went); the run is killed when the last one has. */
  function cancelGit(chatId: unknown) {
    if (typeof chatId !== "string") return;
    const run = runs.get(chatId);
    if (!run) return;
    run.waiters--;
    if (run.waiters <= 0) {
      runs.delete(chatId);
      run.kill();
    }
  }

  /** The page reloaded or went, or the app is quitting: nothing runs for a page that is not there. */
  function cancelAllGit() {
    for (const [chatId, run] of runs) {
      runs.delete(chatId);
      run.kill();
    }
    cached.clear();
  }

  return {
    clearSearch: (root: string) => walked.delete(root),
    search,
    list,
    read,
    readPath,
    stamp,
    stampPath,
    realPath,
    gitStatus,
    cancelGit,
    cancelAllGit,
    limits,
  };
}

type Sender = { sender: unknown; senderFrame?: { url?: string } | null };
type Registrar = {
  handle(channel: string, listener: (event: Sender, ...args: unknown[]) => unknown): void;
};

/** The folders of pdf.js's data files, by the kind its option names. They are copied beside the app's main file by the renderer build. */
const pdfAssetFolders: Record<string, string> = {
  standardFontDataUrl: "standard_fonts",
  cMapUrl: "cmaps",
  wasmUrl: "wasm",
  iccUrl: "iccs",
};

/**
 * pdf.js's fonts, CMaps and decoders, for the page, which may not fetch (its policy has `connect-src 'none'`): the page asks for a kind and a
 * file name and gets the bytes, only from the app's own folder. A name is a plain file name, nothing else.
 */
export function createPdfAssets(folder: string) {
  return async (kind: unknown, name: unknown): Promise<Uint8Array | null> => {
    const sub = typeof kind === "string" ? pdfAssetFolders[kind] : undefined;
    if (
      !sub ||
      typeof name !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(name) ||
      name.includes("..")
    )
      return null;
    try {
      return await readFile(path.join(folder, sub, name));
    } catch {
      return null;
    }
  };
}

/**
 * The policy of pdf.js's worker, which parses and draws a PDF the person did not write. A worker is not bound by the page's `<meta>` policy,
 * only by a header on its own script's response, so this one is added to that response (see `bindPdfWorker`). It lets the worker run its own
 * file and WebAssembly (JPEG 2000 and other decoders), and nothing else: no network, no eval, no other script.
 */
export const pdfWorkerPolicy =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'; object-src 'none'";

type HeaderSession = {
  webRequest: {
    onHeadersReceived(
      filter: { urls: string[] },
      listener: (
        details: { responseHeaders?: Record<string, string[]> },
        callback: (response: { responseHeaders?: Record<string, string[]> }) => void,
      ) => void,
    ): void;
  };
};

/** Adds `pdfWorkerPolicy` to the response for the worker file (dist/pdf.worker.mjs), and to no other. */
export function bindPdfWorker(session: HeaderSession) {
  session.webRequest.onHeadersReceived(
    { urls: ["file:///*/pdf.worker.mjs"] },
    (details, callback) => {
      const headers: Record<string, string[]> = {};
      for (const [name, value] of Object.entries(details.responseHeaders ?? {}))
        if (name.toLowerCase() !== "content-security-policy") headers[name] = value;
      headers["Content-Security-Policy"] = [pdfWorkerPolicy];
      callback({ responseHeaders: headers });
    },
  );
}

/**
 * The calls the page makes. Each one checks that the main window's own page is asking (the same check the Browser's IPC makes);
 * arguments are checked again in the calls themselves.
 */
export function registerFilesIpc(
  ipc: Registrar,
  files: ReturnType<typeof createFiles>,
  trusted: (event: Sender) => boolean,
  pdfAsset?: ReturnType<typeof createPdfAssets>,
  allowPath?: (absolute: unknown, chatId: unknown, interactive: boolean) => Promise<string | null>,
) {
  const guarded =
    <T>(run: (...args: unknown[]) => Promise<T> | T) =>
    (event: Sender, ...args: unknown[]) => {
      if (!trusted(event)) throw new Error("Not allowed");
      return run(...args);
    };
  ipc.handle(
    "jai:files-list",
    guarded((chatId, relative) => files.list(chatId, relative)),
  );
  ipc.handle(
    "jai:files-read",
    guarded((chatId, relative) => files.read(chatId, relative)),
  );
  ipc.handle(
    "jai:files-stamp",
    guarded((chatId, relative) => files.stamp(chatId, relative)),
  );
  ipc.handle(
    "jai:files-stamp-path",
    guarded(async (absolute, chatId) => {
      const real = await allowPath?.(absolute, chatId, false);
      return real ? files.stampPath(real, true) : { ok: false, code: "refused" };
    }),
  );
  ipc.handle(
    "jai:files-search",
    guarded((chatId, query) => files.search(chatId, query)),
  );
  ipc.handle(
    "jai:files-read-path",
    guarded(async (absolute, chatId, interactive) => {
      const real = await allowPath?.(absolute, chatId, interactive === true);
      return real ? files.readPath(real, true) : { ok: false, code: "refused" };
    }),
  );
  ipc.handle(
    "jai:files-git-status",
    guarded((chatId, options) =>
      files.gitStatus(chatId, { fresh: Boolean((options as { fresh?: boolean } | null)?.fresh) }),
    ),
  );
  ipc.handle(
    "jai:files-git-cancel",
    guarded((chatId) => files.cancelGit(chatId)),
  );
  if (pdfAsset)
    ipc.handle(
      "jai:files-pdf-asset",
      guarded((kind, name) => pdfAsset(kind, name)),
    );
}
