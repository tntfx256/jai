import { realpath, stat } from "node:fs/promises";
import path from "node:path";

/** Page-scoped grants. Native confirmation names the exact canonical file, never a containing directory. */
export function createPathPermissions(options: {
  folder: (chatId: string) => string | null;
  confirm: (canonical: string) => Promise<boolean>;
}) {
  const files = new Set<string>();
  const folders = new Map<string, { dev: number; ino: number }>();
  let generation = 0;
  const canonical = async (value: unknown) => {
    if (
      typeof value !== "string" ||
      !path.isAbsolute(value) ||
      value.length > 1024 ||
      value.includes("\0")
    )
      return null;
    return realpath(value).catch(() => null);
  };
  const clear = () => {
    generation++;
    files.clear();
    folders.clear();
  };
  const selection = () => generation;
  const selectFolder = async (value: string, epoch = generation) => {
    const real = await canonical(value);
    if (!real) return null;
    const info = await stat(real).catch(() => null);
    if (!info?.isDirectory() || epoch !== generation) return null;
    folders.set(real, { dev: info.dev, ino: info.ino });
    return real;
  };
  const allowedFolder = async (value: unknown, existing?: string | null) => {
    if (value === null || value === undefined) return null;
    const epoch = generation;
    const real = await canonical(value);
    if (!real || value !== real || (!folders.has(real) && existing !== real))
      throw new Error("Choose a working folder with the folder picker.");
    const info = await stat(real).catch(() => null);
    if (!info?.isDirectory()) throw new Error("The working folder is no longer available.");
    const selected = folders.get(real);
    if (existing !== real && (!selected || selected.dev !== info.dev || selected.ino !== info.ino))
      throw new Error("The working folder changed. Choose it again.");
    if (epoch !== generation) throw new Error("Choose the working folder again.");
    return real;
  };
  const allowedFile = async (value: unknown, chatId: unknown, interactive = false) => {
    const epoch = generation;
    const real = await canonical(value);
    if (!real) return null;
    let root: string | null = null;
    if (typeof chatId === "string") {
      try {
        const configured = options.folder(chatId);
        const resolved = await canonical(configured);
        root = resolved === configured ? resolved : null;
      } catch {
        /* unknown chat */
      }
    }
    if (epoch !== generation) return null;
    const inside =
      root && (real === root || real.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
    if (!inside && !files.has(real)) {
      if (!interactive || !(await options.confirm(real))) return null;
      if (epoch !== generation || (await canonical(value)) !== real) return null;
      files.add(real);
    }
    return real;
  };
  return { clear, selection, selectFolder, allowedFolder, allowedFile };
}
