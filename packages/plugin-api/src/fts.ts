import type { DatabaseSync } from "node:sqlite";

/** The tokenizer both full-text indexes use: no stop-word list, and Latin accents fold. */
export const FTS_TOKENIZER = "unicode61 remove_diacritics 2";

/**
 * Text as the full-text index and its queries see it: composed, lower case, with Turkish dotted/dotless I folded together,
 * Persian joiners turned into spaces, and Arabic yeh/alef maksura/kaf folded to Persian yeh/kaf.
 */
export const normalizeText = (text: unknown) =>
  String(text ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/\u0307/g, "")
    .replace(/\u0131/g, "i")
    .replace(/[\u200c\u200d]/g, " ")
    .replace(/[\u064a\u0649]/g, "\u06cc")
    .replace(/\u0643/g, "\u06a9");

/** Normalizes text and strips combining marks to match SQLite FTS5 `unicode61 remove_diacritics 2`. */
export const foldForMatch = (text: unknown) =>
  normalizeText(text)
    .normalize("NFD")
    .replace(/\p{Mn}+/gu, "")
    .normalize("NFC");

const charClass = (ch: string) => {
  const code = ch.charCodeAt(0);
  if (code <= 127) {
    if (code >= 65 && code <= 90) return 1;
    if (code >= 97 && code <= 122) return 2;
    if (code >= 48 && code <= 57) return 3;
    return 0;
  }
  return /\p{Lu}/u.test(ch) ? 1 : /\p{Ll}/u.test(ch) ? 2 : /\p{N}/u.test(ch) ? 3 : 0;
};

/**
 * Splits camelCase, PascalCase, acronyms and digit-joined identifiers (`parseConfigFile` -> `parse Config File`,
 * `HTTPServer` -> `HTTP Server`) in a single linear pass so pathological uppercase runs cannot backtrack.
 */
export function identifierParts(text: string): string {
  const parts = new Set<string>();
  for (const word of String(text).match(/[\p{L}\p{N}]+/gu) || []) {
    const chars = [...word];
    if (chars.length < 2) continue;
    const classes = chars.map(charClass);
    let start = 0;
    let split = false;
    for (let i = 1; i < chars.length; i++) {
      const prev = classes[i - 1],
        curr = classes[i],
        next = i + 1 < chars.length ? classes[i + 1] : 0;
      const boundary =
        ((prev === 2 || prev === 3) && curr === 1) ||
        (prev === 1 && curr === 1 && next === 2) ||
        ((prev === 1 || prev === 2) && curr === 3) ||
        (prev === 3 && (curr === 1 || curr === 2));
      if (boundary) {
        parts.add(chars.slice(start, i).join(""));
        start = i;
        split = true;
      }
    }
    if (split) parts.add(chars.slice(start).join(""));
  }
  return [...parts].join(" ");
}

/** Distinct normalized tokens from raw text and its split camelCase/digit identifier parts, in order of first appearance. */
export function ftsTokens(text: string): string[] {
  const tokens = new Set<string>();
  for (const source of [normalizeText(text), normalizeText(identifierParts(text))]) {
    for (const token of source.match(/[\p{L}\p{N}\p{M}]+/gu) || []) tokens.add(token);
  }
  return [...tokens];
}

/** Whether a normalized token receives a prefix wildcard (`>= 3` non-ASCII chars, `>= 4` ASCII chars). */
export const hasPrefixWildcard = (token: string) => {
  const len = [...token].length;
  return /[^\x20-\x7f]/.test(token) ? len >= 3 : len >= 4;
};

/** Formats chosen tokens into a quoted FTS5 OR expression, or null if empty. */
export function formatFtsOr(tokens: Iterable<string>): string | null {
  const list = [...tokens];
  if (!list.length) return null;
  return list.map((token) => `"${token}"${hasPrefixWildcard(token) ? "*" : ""}`).join(" OR ");
}

/**
 * An FTS5 MATCH expression for a standalone query: keeps distinct tokens in appearance order up to `max`.
 * Null when the text holds no word.
 */
export function ftsQuery(text: string, max = 32): string | null {
  return formatFtsOr(ftsTokens(text).slice(0, max));
}

/**
 * Builds an FTS5 MATCH expression from prioritized focus sections: reserves slots for `primary` (user's latest request + brief)
 * first, then fills remaining slots up to `max` from `secondary` (recent context) ordered by rarity (`df` ascending, tie-break
 * appearance order). If `primary` alone exceeds `max`, keeps the opening half and the rarest remaining primary terms.
 */
export function ftsFocusQuery(
  primary: string,
  secondary: string,
  dfOf: (token: string) => number,
  max = 64,
): string | null {
  const primaryTokens = ftsTokens(primary);
  let chosen: string[];
  if (primaryTokens.length <= max) {
    chosen = [...primaryTokens];
  } else {
    const headCount = Math.floor(max / 2);
    const head = primaryTokens.slice(0, headCount);
    const seenHead = new Set(head);
    const rest = primaryTokens
      .slice(headCount)
      .filter((t) => !seenHead.has(t))
      .map((token, idx) => ({ token, df: dfOf(token), idx }))
      .sort((a, b) => a.df - b.df || a.idx - b.idx)
      .slice(0, max - head.length)
      .map((x) => x.token);
    chosen = [...head, ...rest];
  }
  if (chosen.length < max && secondary) {
    const seen = new Set(chosen);
    const extras = ftsTokens(secondary)
      .filter((t) => !seen.has(t))
      .map((token, idx) => ({ token, df: dfOf(token), idx }))
      .sort((a, b) => a.df - b.df || a.idx - b.idx)
      .slice(0, max - chosen.length)
      .map((x) => x.token);
    chosen.push(...extras);
  }
  return formatFtsOr(chosen);
}

/** Reciprocal Rank Fusion: each ordered list, best first, gives an id 1/(k + rank); the sum orders the fused list. */
export function rrf(lists: string[][], k = 60): Map<string, number> {
  const fused = new Map<string, number>();
  for (const list of lists)
    list.forEach((id, index) => fused.set(id, (fused.get(id) || 0) + 1 / (k + index + 1)));
  return fused;
}

/** Whether this SQLite was built with FTS5. */
export function hasFts5(db: DatabaseSync): boolean {
  try {
    db.exec("CREATE VIRTUAL TABLE temp.fts5_probe USING fts5(x)");
    db.exec("DROP TABLE temp.fts5_probe");
    return true;
  } catch {
    return false;
  }
}
