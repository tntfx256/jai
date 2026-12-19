import path from "node:path";

/** Whether `target` is `base` or somewhere under it, by the paths as written: links are the caller's to resolve. */
export function isWithin(base: string, target: string) {
  const rel = path.relative(base, target);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}
