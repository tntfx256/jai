import { execFile } from "node:child_process";
import { constants, type Stats } from "node:fs";
import { copyFile, lstat, mkdir, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { FileActionAnswer, FileActionRequest } from "./file-action-types.ts";

const exec = promisify(execFile);
const stamp = (s: Stats) => `${s.dev}:${s.ino}:${s.birthtimeMs}`;
const protectedName = (name: string) => name.toLowerCase() === ".git";
function parts(value: unknown, root = false) {
  if (root && value === "") return [];
  if (typeof value !== "string" || !value || value.includes("\0")) throw new Refusal("unsafe");
  const names = value.split("/");
  if (names.some((n) => !n || n === "." || n === ".." || protectedName(n)))
    throw new Refusal("unsafe");
  return names;
}

type Failure = Extract<FileActionAnswer, { ok: false }>["code"];
class Refusal extends Error {
  readonly code: Failure;
  constructor(code: Failure) {
    super(code);
    this.code = code;
  }
}
function failure(error: unknown): Failure {
  if (error instanceof Refusal) return error.code;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "EEXIST" || code === "ENOTEMPTY") return "exists";
  if (code === "ENOENT" || code === "ENOTDIR") return "changed";
  return "failed";
}

/** User-triggered local FS operations, not agent tools. Recheck paths and identity before acting;
 * another process can still change a path between that check and the filesystem call. */
export function createFileActions({
  resolveFolder,
  trash,
  moveProgram,
  changed,
}: {
  resolveFolder: (id: string) => string | null;
  trash: (absolute: string) => Promise<void>;
  moveProgram: string;
  changed?: (realRoot: string) => void;
}) {
  let tail: Promise<unknown> = Promise.resolve();
  async function run(raw: unknown): Promise<FileActionAnswer> {
    let wrote = false;
    let realRoot: string | undefined;
    try {
      const request = raw as FileActionRequest;
      if (
        !request ||
        typeof request.chatId !== "string" ||
        typeof request.folder !== "string" ||
        !["inspect", "copy", "move", "trash"].includes(request.kind)
      )
        throw new Refusal("unsafe");
      const { chatId, folder, kind, source } = request;
      const sourceParts = parts(source);
      if (resolveFolder(chatId) !== folder) throw new Refusal("changed");
      const root = await realpath(folder);
      realRoot = root;
      const rootInfo = await lstat(root);
      if (!rootInfo.isDirectory()) throw new Refusal("changed");
      const currentRoot = stamp(rootInfo);
      const safeStat = async (absolute: string) => {
        const info = await lstat(absolute);
        if (info.dev !== rootInfo.dev || (!info.isDirectory() && !info.isFile()))
          throw new Refusal("unsafe");
        return info;
      };
      async function resolve(names: string[]) {
        let absolute = root;
        let info = rootInfo;
        for (const name of names) {
          if (!info.isDirectory()) throw new Refusal("changed");
          absolute = path.join(absolute, name);
          info = await safeStat(absolute);
        }
        return { absolute, info };
      }
      const original = await resolve(sourceParts);
      const identity = `${currentRoot}/${stamp(original.info)}`;
      if (kind === "inspect") return { ok: true, identity };
      if (request.identity !== identity) throw new Refusal("changed");
      const destination = kind === "trash" ? null : parts(request.destination, true);
      const target = destination && (await resolve(destination));
      const parent = target && (await resolve(sourceParts.slice(0, -1)));
      const name = sourceParts.at(-1)!;
      if (target && (!target.info.isDirectory() || stamp(target.info) === stamp(parent!.info)))
        throw new Refusal("exists");
      if (destination && original.info.isDirectory()) {
        for (let i = 0; i <= destination.length; i++) {
          if (stamp((await resolve(destination.slice(0, i))).info) === stamp(original.info))
            throw new Refusal("descendant");
        }
      }
      async function checkTree(absolute: string, info: Stats): Promise<void> {
        if (!info.isDirectory()) return;
        for (const entry of await readdir(absolute)) {
          if (protectedName(entry)) throw new Refusal("unsafe");
          const child = path.join(absolute, entry);
          await checkTree(child, await safeStat(child));
        }
      }
      await checkTree(original.absolute, original.info);
      if (
        resolveFolder(chatId) !== folder ||
        (await realpath(folder)) !== root ||
        stamp(await lstat(root)) !== currentRoot ||
        stamp((await resolve(sourceParts)).info) !== stamp(original.info) ||
        (target && stamp((await resolve(destination!)).info) !== stamp(target.info))
      )
        throw new Refusal("changed");
      if (kind === "trash") {
        await trash(original.absolute);
      } else if (kind === "move") {
        try {
          await exec(moveProgram, [
            root,
            source,
            [...destination!, name].join("/"),
            String(rootInfo.ino),
            String(rootInfo.dev),
            String(original.info.ino),
          ]);
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          throw new Refusal(code === 2 ? "exists" : code === 3 ? "changed" : "failed");
        }
      } else {
        // Exclusive creation at each entry. Don't remove a partial copy: another program may already be using it.
        async function copy(from: string[], into: string[], info: Stats): Promise<void> {
          const fromPath = path.join(root, ...from);
          const toPath = path.join(root, ...into);
          if (info.isFile()) {
            await copyFile(fromPath, toPath, constants.COPYFILE_EXCL);
            wrote = true;
            return;
          }
          await mkdir(toPath, { mode: info.mode | 0o700 });
          wrote = true;
          for (const entry of await readdir(fromPath)) {
            if (protectedName(entry)) throw new Refusal("unsafe");
            const child = [...from, entry];
            await resolve(into);
            await copy(child, [...into, entry], (await resolve(child)).info);
          }
        }
        await copy(sourceParts, [...destination!, name], original.info);
      }
      wrote = true;
      return { ok: true };
    } catch (error) {
      return { ok: false, code: wrote ? "partial" : failure(error) };
    } finally {
      if (wrote && realRoot) changed?.(realRoot);
    }
  }
  return (raw: unknown) => {
    const result = tail.then(() => run(raw));
    tail = result.catch(() => undefined);
    return result;
  };
}
