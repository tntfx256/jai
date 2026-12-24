import { createHash } from "node:crypto";
import { createScanner, parseTree, SyntaxKind, type Node, type ParseError } from "jsonc-parser";

export const METADATA_LIMIT = 4 * 1024 * 1024;
const MAX_DEPTH = 48;

export function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function decodeUtf8(bytes: Uint8Array, limit = METADATA_LIMIT): string {
  if (bytes.length > limit) throw new Error("Input exceeds size limit");
  // Preserve BOM so the grammar, not the decoder, decides whether it is acceptable.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

export function parseJson(bytes: Uint8Array, limit = METADATA_LIMIT): unknown {
  const source = decodeUtf8(bytes, limit);
  const scanner = createScanner(source, false);
  let depth = 0;
  let tokens = 0;
  for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
    if (++tokens > 500_000) throw new Error("JSON has too many tokens");
    if (token === SyntaxKind.OpenBraceToken || token === SyntaxKind.OpenBracketToken) {
      if (++depth > MAX_DEPTH) throw new Error("JSON nesting exceeds limit");
    }
    if (token === SyntaxKind.CloseBraceToken || token === SyntaxKind.CloseBracketToken) depth--;
    if (depth < 0) throw new Error("Invalid JSON nesting");
  }
  const errors: ParseError[] = [];
  const root = parseTree(source, errors, { disallowComments: true, allowTrailingComma: false });
  if (!root || errors.length) throw new Error("Invalid JSON");
  function visit(node: Node) {
    if (node.type === "object") {
      const keys = new Set<string>();
      for (const property of node.children ?? []) {
        const key = property.children![0].value as string;
        if (keys.has(key)) throw new Error("Duplicate JSON field");
        if (["__proto__", "constructor", "prototype"].includes(key))
          throw new Error("Reserved JSON field");
        keys.add(key);
      }
    }
    if (node.type === "number" && !Number.isFinite(node.value))
      throw new Error("Invalid JSON number");
    for (const child of node.children ?? []) visit(child);
  }
  visit(root);
  return JSON.parse(source);
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected object");
  return value as Record<string, unknown>;
}

export function fields(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
) {
  const record = object(value);
  const missing = required.find((key) => !Object.hasOwn(record, key));
  if (missing !== undefined) throw new Error(`Missing required field ${missing}`);
  const unknown = Object.keys(record).find(
    (key) => !required.includes(key) && !optional.includes(key),
  );
  // A stranger's file must not put a sentence of its own in JAI's error, so only a plain name is repeated.
  if (unknown !== undefined)
    throw new Error(
      /^[A-Za-z0-9_-]{1,64}$/.test(unknown) ? `Unknown field "${unknown}"` : "Unknown field",
    );
  return record;
}

/** Says which field of a file is wrong, for the person who wrote it. */
export function inField<T>(name: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new Error(`${name}: ${error instanceof Error ? error.message : "Invalid"}`);
  }
}

export function string(value: unknown, max = 512): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max)
    throw new Error(`Must be text of 1 to ${max} characters`);
  return value;
}

export function list<T>(value: unknown, parse: (item: unknown) => T, max = 1000): T[] {
  if (!Array.isArray(value) || value.length > max)
    throw new Error(`Must be a list of at most ${max} items`);
  return value.map((item, index) => inField(`item ${index + 1}`, () => parse(item)));
}

export function unique<T>(values: T[], key: (value: T) => string = String): T[] {
  if (new Set(values.map(key)).size !== values.length)
    throw new Error("The same item is in the list twice");
  return values;
}

export function oneOf<T extends string>(value: unknown, values: readonly T[]): T {
  if (!values.includes(value as T)) throw new Error(`Must be one of ${values.join(", ")}`);
  return value as T;
}

export function integer(value: unknown, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Error("Invalid integer");
  return value;
}

export function sha256(value: unknown): string {
  const hash = string(value, 64);
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid SHA-256");
  return hash;
}
