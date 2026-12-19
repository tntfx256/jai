/** A folder's place in the list, as far as where its chats work is concerned. */
export type PlacedFolder = {
  id: string;
  name: string;
  parentId?: string | null;
  workspacePath?: string | null;
};

/** The nearest folder with a working folder, from this one up. The engine decides the same way (folderWorkspace). */
export function inheritedFolder(
  folders: readonly PlacedFolder[],
  id: string | null | undefined,
): { id: string; name: string; path: string } | null {
  const seen = new Set<string>();
  for (let current = id; current && !seen.has(current);) {
    seen.add(current);
    const folder = folders.find((f) => f.id === current);
    if (folder?.workspacePath)
      return { id: folder.id, name: folder.name, path: folder.workspacePath };
    current = folder?.parentId;
  }
  return null;
}

/** A folder's place in Move To and in a form. A folder inside another shows its path, since the list is one level deep. */
export function folderPath(folders: readonly PlacedFolder[], folder: PlacedFolder): string {
  const path = [folder.name];
  for (let p = folder.parentId; p && path.length <= folders.length;) {
    const parent = folders.find((f) => f.id === p);
    if (!parent) break;
    path.unshift(parent.name);
    p = parent.parentId;
  }
  return path.join(" › ");
}

/** The last part of a path, which names it. */
export const folderName = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;

/** A path as a field shows it: the home folder as ~, and a long one by its end, which tells it apart. */
export function shortPath(path: string, max = 28): string {
  const short = path.replace(/^\/Users\/[^/]+(?=\/|$)/, "~");
  if (short.length <= max) return short;
  const parts = short.split("/");
  let end = parts.pop() ?? "";
  while (parts.length && `…/${parts.at(-1)}/${end}`.length <= max) end = `${parts.pop()}/${end}`;
  return `…/${end}`;
}
