// The files the accounts' code keeps (`chatgpt-accounts.ts`: a JSON file per account, a temp file renamed into place, a lock folder),
// in memory: one Worker is the only writer. Step 3 (P3) puts the secrets-bearing ones behind the phone's keychain; any path the code
// reads that was never written is "nothing there".
type Entry = { data: string; mtimeMs: number };
const files = new Map<string, Entry>();
const dirs = new Map<string, { mtimeMs: number }>();
const fail = (code: string, path: string) => Object.assign(new Error(`${code}: ${path}`), { code });

/**
 * Files that outlive the Worker, for a named list of paths only (the ChatGPT account's: `openai-oauth.json`, `openai-host.json`), kept by
 * the host in the phone's keychain. A write into one of them, a rename onto it and a removal of it are kept before the call returns, and
 * a call whose keeping fails is undone and rejects, so a rotated refresh token is never reported saved and then lost at restart.
 */
export interface FilePersist {
  has(path: string): boolean;
  write(path: string, data: string): Promise<void>;
  remove(path: string): Promise<void>;
}
let persist: FilePersist | undefined;
export function persistFiles(next: FilePersist | undefined): void {
  persist = next;
}
/** Drops a kept file from memory without keeping that again (erasing everything: the account is signed out here too). */
export function forgetFile(path: string): void {
  files.delete(path);
}
/** Puts a file in place as it was kept (at start), without keeping it again. */
export function seedFile(path: string, data: string): void {
  files.set(path, { data, mtimeMs: Date.now() });
}

/** Forget everything (tests, and sign-out of the whole app). */
export function resetFiles(): void {
  files.clear();
  dirs.clear();
}
export async function readFile(path: string): Promise<string> {
  const file = files.get(path);
  if (!file) throw fail("ENOENT", path);
  return file.data;
}
export async function writeFile(
  path: string,
  data: string | Uint8Array,
  { flag }: { flag?: string } = {},
): Promise<void> {
  if (flag === "wx" && files.has(path)) throw fail("EEXIST", path);
  const before = files.get(path);
  const text = typeof data === "string" ? data : new TextDecoder().decode(data);
  files.set(path, { data: text, mtimeMs: Date.now() });
  if (persist?.has(path))
    try {
      await persist.write(path, text);
    } catch (error) {
      if (before) files.set(path, before);
      else files.delete(path);
      throw error;
    }
}
export async function rename(from: string, to: string): Promise<void> {
  const file = files.get(from);
  if (file) {
    const before = files.get(to);
    files.set(to, file);
    files.delete(from);
    if (persist?.has(to))
      try {
        await persist.write(to, file.data);
      } catch (error) {
        files.set(from, file);
        if (before) files.set(to, before);
        else files.delete(to);
        throw error;
      }
    return;
  }
  if (!dirs.has(from)) throw fail("ENOENT", from);
  for (const map of [dirs, files] as Map<string, unknown>[])
    // Moving directory entries mutates the map, so iterate its original entries.
    for (const [path, value] of Array.from(map))
      if (path === from || path.startsWith(`${from}/`)) {
        map.delete(path);
        map.set(to + path.slice(from.length), value);
      }
}
export async function rm(path: string, { force }: { force?: boolean } = {}): Promise<void> {
  const inside = (key: string) => key === path || key.startsWith(`${path}/`);
  const goneFiles = [...files].filter(([key]) => inside(key));
  const goneDirs = [...dirs].filter(([key]) => inside(key));
  if (!goneFiles.length && !goneDirs.length && !force) throw fail("ENOENT", path);
  for (const [key] of goneFiles) files.delete(key);
  for (const [key] of goneDirs) dirs.delete(key);
  try {
    for (const [key] of goneFiles) if (persist?.has(key)) await persist.remove(key);
  } catch (error) {
    for (const [key, value] of goneFiles) files.set(key, value);
    for (const [key, value] of goneDirs) dirs.set(key, value);
    throw error;
  }
}
export async function mkdir(path: string, { recursive }: { recursive?: boolean } = {}) {
  if (dirs.has(path)) {
    if (!recursive) throw fail("EEXIST", path);
    return undefined;
  }
  dirs.set(path, { mtimeMs: Date.now() });
  return recursive ? path : undefined;
}
export async function stat(path: string): Promise<{ mtimeMs: number }> {
  const entry = files.get(path) ?? dirs.get(path);
  if (!entry) throw fail("ENOENT", path);
  return { mtimeMs: entry.mtimeMs };
}
export async function realpath(path: string): Promise<string> {
  await stat(path);
  return path;
}
const nothing = async (path: string): Promise<never> => {
  throw fail("ENOENT", path);
};
export const lstat = nothing;
export const readdir = nothing;
export const open = nothing;
export const unlink = nothing;
export const access = nothing;
export default {
  readFile,
  writeFile,
  rename,
  rm,
  mkdir,
  stat,
  realpath,
  lstat,
  readdir,
  open,
  unlink,
  access,
};
