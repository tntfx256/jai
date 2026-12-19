/**
 * Git status, parsed: `git status --porcelain=v2 -z` as a map from a path (relative to the chat's folder) to what git says about it.
 * A directory that git reports whole (untracked or ignored, which it collapses) is kept with a trailing "/"; everything under it takes
 * its status (`statusOf` in the renderer). Pure: no process runs here (docs/file-explorer-plan.md, decision 8).
 */
export type GitStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "untracked"
  | "ignored"
  | "conflicted";

/** What a two-letter XY of an ordinary or renamed record means: index state, then working-tree state. */
function ordinary(xy: string, renamed: boolean): GitStatus {
  const [x, y] = [xy[0], xy[1]];
  if (x === "D" || y === "D") return "deleted";
  if (renamed || x === "R" || x === "C") return "renamed";
  if (x === "A") return "added";
  return "modified";
}

/**
 * `prefix` is `git rev-parse --show-prefix`: the folder's path from the repository's top, with a trailing "/" (or empty at the top).
 * Git reports paths from the top; those outside the folder are dropped and the prefix is taken off the rest.
 */
export function parseGitStatus(output: string, prefix: string): Record<string, GitStatus> {
  const result: Record<string, GitStatus> = {};
  const fields = output.split("\0");
  const put = (path: string, status: GitStatus) => {
    if (prefix && !path.startsWith(prefix)) return;
    const relative = path.slice(prefix.length);
    if (relative) result[relative] = status;
  };
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field) continue;
    const kind = field[0];
    if (kind === "?") put(field.slice(2), "untracked");
    else if (kind === "!") put(field.slice(2), "ignored");
    else if (kind === "1") {
      // 1 XY sub mH mI mW hH hI path
      const parts = field.split(" ");
      put(parts.slice(8).join(" "), ordinary(parts[1] ?? "..", false));
    } else if (kind === "2") {
      // 2 XY sub mH mI mW hH hI Xscore path, then the original path as its own NUL field
      const parts = field.split(" ");
      put(parts.slice(9).join(" "), ordinary(parts[1] ?? "..", true));
      i++;
    } else if (kind === "u") {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const parts = field.split(" ");
      put(parts.slice(10).join(" "), "conflicted");
    }
  }
  return result;
}
