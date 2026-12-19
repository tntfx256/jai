/**
 * The frontmatter of instruction, skill and memory files. It is read as YAML; a file that isn't valid YAML (`description: Use when: x`,
 * an unquoted `**\/*.ts`) is read line by line instead, as every file was before, so it keeps working.
 */
import { isMap, isScalar, isSeq, parseDocument } from "yaml";

/** A file's frontmatter block, without its `---` lines, and how much of the file it takes; undefined when the file has none. */
export function frontmatterBlock(text: string | undefined) {
  const match = text?.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  return match ? { front: match[1], length: match[0].length } : undefined;
}

/** One key's value when the block is a YAML map, with every scalar kept as text (`1.10`, `true` and `null` stay as written). */
function yamlValue(front: string, key: string): unknown {
  try {
    const doc = parseDocument(front, { schema: "failsafe" });
    return !doc.errors.length && isMap(doc.contents) ? doc.contents.get(key, true) : undefined;
  } catch {
    // Such as nesting too deep to parse: the line reader still reads it.
    return undefined;
  }
}

/** A scalar's text, unless YAML read part of what was written as something else: a comment, a tag or an anchor. */
function scalarText(node: unknown, { comments = false } = {}) {
  if (!isScalar(node) || node.tag || node.anchor || (!comments && node.comment)) return undefined;
  return typeof node.value === "string" ? node.value : undefined;
}

const unquote = (value: string) => value.trim().replace(/^(['"])(.*)\1$/, "$2");

/** A comma-separated list; a comma inside braces belongs to its glob (`*.{ts,tsx}`). */
function splitList(list: string) {
  const items = [""];
  let depth = 0;
  for (const char of list) {
    if (char === "{") depth++;
    else if (char === "}" && depth) depth--;
    if (char === "," && !depth) items.push("");
    else items[items.length - 1] += char;
  }
  return items.map(unquote).filter(Boolean);
}

/** One top-level field of a frontmatter block: quotes dropped, a value over several lines joined into one. */
export function frontmatterField(front: string | undefined, key: string) {
  if (front === undefined) return undefined;
  const value = scalarText(yamlValue(front, key));
  if (value === undefined) return lineField(front, key);
  return value.includes("\n")
    ? value
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join(" ")
    : value;
}

function lineField(front: string, key: string) {
  const match = front.match(new RegExp(`^${key}:[ \t]*(.*)$`, "m"));
  if (!match) return undefined;
  if (/^[>|][+-]?$/.test(match[1].trim())) {
    const lines = front
      .slice(match.index! + match[0].length)
      .split(/\r?\n/)
      .slice(1);
    const end = lines.findIndex((line) => line.trim() && !/^\s/.test(line));
    return lines
      .slice(0, end < 0 ? lines.length : end)
      .map((line) => line.trim())
      .filter(Boolean)
      .join(" ");
  }
  return match[1].trim().replace(/^['"]|['"]$/g, "");
}

/** The globs of a frontmatter block's `paths`: a list, or a comma-separated string. */
export function frontmatterPaths(front: string): string[] {
  const node = yamlValue(front, "paths");
  const text = scalarText(node);
  if (text !== undefined) return splitList(text);
  if (isSeq(node)) {
    const items = node.items.map((item) => scalarText(item, { comments: true }));
    if (items.every((item) => item !== undefined)) return items.filter(Boolean) as string[];
  }
  return linePaths(front);
}

function linePaths(front: string) {
  const line = front.match(/^paths:[ \t]*(.*)$/m);
  if (!line) return [];
  const inline = line[1].trim();
  if (inline) return splitList(inline.startsWith("[") ? inline.replace(/^\[|\]$/g, "") : inline);
  const paths: string[] = [];
  for (const item of front
    .slice(line.index! + line[0].length)
    .split(/\r?\n/)
    .slice(1)) {
    const entry = item.match(/^\s*-\s*(.*)$/);
    if (!entry) {
      if (item.trim()) break;
      continue;
    }
    paths.push(unquote(entry[1]));
  }
  return paths.filter(Boolean);
}
