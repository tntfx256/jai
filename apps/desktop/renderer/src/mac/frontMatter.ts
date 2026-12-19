import {
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseAllDocuments,
  visit,
  type Alias,
  type Node,
} from "yaml";
import type { FrontMatter, PropertyMap, PropertyValue } from "./MarkdownProperties";

/**
 * A Markdown file's front matter, split from its text (docs/design/file-explorer.md, "Front matter as properties").
 *
 * Only a block that starts on the first line with `---` and ends at a later line of `---` or `...` counts, and only when its first line
 * that isn't blank or a comment is a `key:` line; anything else is all text, as Markdown has it (a thematic break). The block is read
 * from YAML's parse tree, never turned into objects by the parser: every value is drawn as written (`1.10` stays `1.10`, a date stays
 * text), no tag is resolved, keys keep their order, an alias is followed a few levels at most and never round a loop, and a duplicate
 * key is found in one pass. A block that isn't a map of keys is shown as written when it has more than one key line (at any indent); with one (a post
 * that opens with a rule and "Update: …") it is Markdown. An empty block shows nothing.
 */
export function splitFrontMatter(text: string): { front: FrontMatter | null; body: string } {
  const none = { front: null, body: text };
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (!/^---[ \t]*\r?\n/.test(source)) return none;
  // Lines are split on \n only, so a U+2028 inside a value can't end the block early.
  const lines = source.split("\n");
  let end = -1;
  for (let i = 1; i < lines.length; i++)
    if (/^(?:---|\.\.\.)[ \t]*\r?$/.test(lines[i])) {
      end = i;
      break;
    }
  if (end < 0) return none;
  const blockLines = lines.slice(1, end).map((line) => line.replace(/\r$/, ""));
  const block = blockLines.join("\n");
  const body = lines.slice(end + 1).join("\n");
  if (block.trim() === "") return { front: null, body };
  const first = blockLines.find((line) => line.trim() !== "" && !/^\s*#/.test(line));
  if (!first || !keyLine.test(first)) return none;
  const unreadable = () =>
    blockLines.filter((line) => keyLine.test(line.trimStart())).length > 1
      ? { front: { kind: "unreadable" as const, text: block }, body }
      : none;
  // Over the size limit it is shown as written, however few key lines it has.
  if (block.length > maxBlock) return { front: { kind: "unreadable", text: block }, body };
  const docs = parseAllDocuments(block, {
    schema: "failsafe",
    resolveKnownTags: false,
    uniqueKeys: false,
    logLevel: "silent",
  });
  // A second document inside the block (a `---` with something after it) would be dropped without a word, so it is shown as written.
  if (!Array.isArray(docs) || docs.length !== 1) return unreadable();
  const [doc] = docs;
  if (doc.errors.length > 0 || !isMap(doc.contents)) return unreadable();
  try {
    return {
      front: {
        kind: "properties",
        data: toMap(doc.contents, { targets: anchorsOf(doc), left: maxNodes }, []),
      },
      body,
    };
  } catch {
    return unreadable();
  }
}

/** A block longer than this is shown as written: it is read on the window's thread. */
const maxBlock = 64 * 1024;
const maxDepth = 16;
/** How many values one block may draw, aliases followed: a few aliases nested in each other would otherwise multiply without end. */
const maxNodes = 20000;
/** As yaml's own maxAliasCount: more aliases than this and the block is shown as written. */
const maxAliases = 100;
type Walk = { targets: Map<Alias, Node>; left: number };

/**
 * Each alias's node, found in one pass in the file's order (an alias names the latest anchor before it). yaml's own `resolve` searches
 * the whole document for each alias, which a block of thousands of aliases makes slow.
 */
function anchorsOf(doc: Parameters<typeof visit>[0]): Map<Alias, Node> {
  const anchors = new Map<string, Node>();
  const targets = new Map<Alias, Node>();
  visit(doc, (_, node) => {
    if (isAlias(node)) {
      const target = anchors.get(node.source);
      if (!target || targets.size >= maxAliases) throw new Unreadable();
      targets.set(node, target);
    } else if (
      node &&
      typeof node === "object" &&
      "anchor" in node &&
      typeof node.anchor === "string"
    )
      anchors.set(node.anchor, node as Node);
  });
  return targets;
}
/** `key:` or `key: value`, the key bare or quoted. One line; the key can't take the colon, so there is nothing to backtrack over. */
const keyLine = /^(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s#:'"[{-][^:]*):(?:[ \t]|$)/;

class Unreadable extends Error {}

function toMap(node: Node, walk: Walk, path: Node[]): PropertyMap {
  if (!isMap(node)) throw new Unreadable();
  const seen = new Set<string>();
  const entries: PropertyMap["entries"] = [];
  for (const pair of node.items) {
    const keyNode = isAlias(pair.key) ? walk.targets.get(pair.key) : pair.key;
    // A key that is a map or a list has no text as written: the block is shown as written.
    if (keyNode != null && !isScalar(keyNode)) throw new Unreadable();
    const key = keyNode == null ? "" : scalarText(keyNode);
    if (seen.has(key)) throw new Unreadable();
    seen.add(key);
    entries.push([key, toValue(pair.value as Node | null, walk, [...path, node])]);
  }
  return { entries };
}

function toValue(node: Node | null, walk: Walk, path: Node[]): PropertyValue {
  if (node == null) return null;
  if (--walk.left < 0 || path.length > maxDepth) throw new Unreadable();
  if (isAlias(node)) {
    const target = walk.targets.get(node);
    if (!target || path.includes(target)) throw new Unreadable();
    return toValue(target, walk, [...path, node]);
  }
  if (isScalar(node)) {
    const value = scalarText(node);
    return value === "" ? null : value;
  }
  if (isSeq(node))
    return node.items.map((item) => toValue(item as Node | null, walk, [...path, node]));
  if (isMap(node)) return toMap(node, walk, path);
  throw new Unreadable();
}

/**
 * A scalar's text: under the failsafe schema with no tags resolved every scalar is a string, as written (a quoted one unquoted). The
 * line break a block scalar (`|`, `>`) ends with isn't drawn.
 */
const scalarText = (node: { value: unknown }) => String(node.value ?? "").replace(/\n+$/, "");
