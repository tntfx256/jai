/** What the three tool loaders share: the subfolder budget, the tools' own settings, frontmatter. */
import path from "node:path";
import { frontmatterBlock, frontmatterPaths } from "@jai/plugin-api/frontmatter";
import type { DiscoverIO, Skipped } from "../instructions.ts";

/** Subfolder files, read up front under either scope: at most this many, and this much in total (as the snapshot's subfolder guides). */
export const SUBFOLDER_FILES = 20,
  SUBFOLDER_BYTES = 64 * 1024;

/**
 * The subfolder files within the budget, in the order given (nearest first). Past it nothing more is read: the rest are counted and
 * named once in `skipped`.
 */
export async function withinBudget(
  io: DiscoverIO,
  files: readonly string[],
  skipped: Skipped[],
): Promise<string[]> {
  const kept: string[] = [];
  let used = 0,
    over = 0;
  for (const file of files) {
    const size = await io.size(file);
    if (size === null) continue;
    if (kept.length >= SUBFOLDER_FILES || used + size > SUBFOLDER_BYTES) {
      over++;
      continue;
    }
    used += size;
    kept.push(file);
  }
  if (over)
    skipped.push({
      source: io.folder ?? "",
      reason: `${over} more subfolder ${over === 1 ? "file" : "files"} over the budget (${SUBFOLDER_FILES} files, ${SUBFOLDER_BYTES / 1024} KB)`,
    });
  return kept;
}

/**
 * A tool's settings file in home, as text, or null when it's missing or unreadable. Settings decide how files are found, so they are read
 * under either scope; the tool's instruction files in home are read only under Global.
 */
export async function homeText(io: DiscoverIO, ...parts: string[]): Promise<string | null> {
  const read = await io.read(path.join(io.home, ...parts));
  return "text" in read ? read.text : null;
}

/** A JSON settings file in home, or null when it's missing or isn't JSON. */
export async function homeJson(io: DiscoverIO, ...parts: string[]): Promise<unknown> {
  const text = await homeText(io, ...parts);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** A file's YAML frontmatter `paths` (a list, or a comma-separated string) and the text after the frontmatter. */
export function frontmatter(text: string): { paths: string[]; body: string } {
  const block = frontmatterBlock(text);
  if (!block) return { paths: [], body: text };
  return { paths: frontmatterPaths(block.front), body: text.slice(block.length) };
}
