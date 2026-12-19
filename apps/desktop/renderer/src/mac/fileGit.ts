/** The tree's reading of a git status map (`apps/desktop/src/files-git.ts`): a row's own colour, and a folder's from what is inside it. */
export type GitStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "untracked"
  | "ignored"
  | "conflicted";
export type GitMap = Record<string, GitStatus>;

/** A folder shows the worst change below it. Deleted files do not colour their folders (as in VS Code). */
const rank: Partial<Record<GitStatus, number>> = {
  conflicted: 4,
  modified: 2,
  added: 1,
  renamed: 1,
  untracked: 1,
};

const parents = (path: string): string[] => {
  const out: string[] = [];
  for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1))
    out.push(path.slice(0, at));
  return out;
};

/**
 * The status of one path: its own record, else the record of a collapsed directory above it (git reports an untracked or ignored
 * directory as one entry with a trailing slash, and everything inside takes its status).
 */
export function statusOf(map: GitMap, path: string): GitStatus | undefined {
  const own = map[path] ?? map[path + "/"];
  if (own) return own;
  for (const parent of parents(path)) {
    const above = map[parent + "/"];
    if (above) return above;
  }
  return undefined;
}

/**
 * The colour of every folder that has a change inside it, computed once when a status arrives (one pass over the map). A folder that is
 * itself ignored or collapsed is not in the result: its own record decides it.
 */
export function folderStatuses(map: GitMap): Record<string, GitStatus> {
  const best: Record<string, { rank: number; status: GitStatus }> = {};
  for (const [key, status] of Object.entries(map)) {
    const worth = rank[status];
    if (!worth) continue;
    const path = key.endsWith("/") ? key.slice(0, -1) : key;
    for (const parent of parents(path)) {
      if (!best[parent] || best[parent].rank < worth) best[parent] = { rank: worth, status };
    }
  }
  // A collapsed directory (untracked or ignored as a whole) is its own folder row.
  const out: Record<string, GitStatus> = {};
  for (const [folder, { status }] of Object.entries(best))
    out[folder] = status === "conflicted" ? "conflicted" : status;
  return out;
}
