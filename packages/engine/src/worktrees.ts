import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isWithin } from "./is-within.ts";

/**
 * Where a chat may move its working folder (docs/design/chat-folder.md): inside the folder the user attached, to a worktree git keeps
 * for that folder's repository, or back. Read from the files git itself keeps, without running git, so that every read of a chat's
 * folder can check it: a worktree that was removed, or belongs to another repository, stops counting at once.
 *
 * A guard against mistakes, not a security boundary: the chat's commands run as the user, so one that rewrites git's own files can
 * widen it.
 */

/** A small ordinary file's text. Anything else (a pipe would block the app) reads as nothing. */
const read = (file: string) => {
  try {
    const found = statSync(file);
    if (!found.isFile() || found.size > 4096) return null;
    return readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
};
const real = (target: string) => {
  try {
    return realpathSync(target);
  } catch {
    return null;
  }
};
const isDirectory = (target: string) => {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
};

/**
 * The git directory of a checkout's root and the one all checkouts of its repository share, or undefined where there is no `.git`.
 * A `.git` directory is its own; a `.git` file counts only for a linked worktree that the repository points back to, so that a file
 * written by hand cannot name another repository.
 */
function gitOf(root: string) {
  const dot = path.join(root, ".git");
  let entry;
  try {
    entry = lstatSync(dot);
  } catch {
    return undefined;
  }
  if (entry.isDirectory()) {
    const gitDir = real(dot);
    return gitDir ? { gitDir, common: gitDir } : null;
  }
  const named = /^gitdir: (.+)$/.exec(read(dot) ?? "")?.[1];
  const gitDir = named ? real(path.resolve(root, named)) : null;
  if (!gitDir) return null;
  const back = read(path.join(gitDir, "gitdir"));
  const shared = read(path.join(gitDir, "commondir"));
  const common = shared ? real(path.resolve(gitDir, shared)) : null;
  if (!back || !common || path.dirname(gitDir) !== path.join(common, "worktrees")) return null;
  return real(path.resolve(gitDir, back)) === real(dot) ? { gitDir, common } : null;
}

/** The checkout a folder is in, found at the nearest `.git` at or above it. */
function checkoutOf(folder: string) {
  for (let dir = folder; ; dir = path.dirname(dir)) {
    const git = gitOf(dir);
    if (git !== undefined) return git && { root: dir, ...git };
    if (path.dirname(dir) === dir) return null;
  }
}

const branchOf = (gitDir: string) => {
  const head = read(path.join(gitDir, "HEAD")) ?? "";
  return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? head.slice(0, 7);
};

/** Strictly under `parent`: the folder itself is not inside itself. */
const inside = (parent: string, target: string) =>
  path.relative(parent, target) !== "" && isWithin(parent, target);

export type MoveTarget =
  | { kind: "home"; branch?: string }
  | { kind: "inside"; branch?: string }
  | { kind: "worktree"; branch: string; project: string };

/** What `target` is to a chat whose attached folder is `home`, or null when it may not move there. Both are real paths. */
export function moveTarget(home: string, target: string): MoveTarget | null {
  if (!isDirectory(target) || real(target) !== target) return null;
  const from = checkoutOf(home);
  if (target === home) return { kind: "home", branch: from ? branchOf(from.gitDir) : undefined };
  // Never above the attached folder, nor the user's home or above it.
  const user = real(homedir());
  if (inside(target, home) || (user && (target === user || inside(target, user)))) return null;
  const at = checkoutOf(target);
  if (from && at && at.root === target && at.common === from.common && at.gitDir !== from.gitDir) {
    const project = path.basename(
      path.basename(at.common) === ".git" ? path.dirname(at.common) : at.common,
    );
    return { kind: "worktree", branch: branchOf(at.gitDir), project };
  }
  if (!inside(home, target)) return null;
  return { kind: "inside", branch: at ? branchOf(at.gitDir) : undefined };
}
