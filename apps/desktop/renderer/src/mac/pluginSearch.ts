import { fuzzy } from "@jai/engine/fuzzy";

/**
 * Settings > Plugins' search (docs/design/settings-plugins.md, revision 8). Pure: what a row says, and which rows a typed text finds.
 *
 * `line` is what the folded line shows (name, status, the chosen choice's label); `labels` are the short labels inside the row
 * (an option, a switch, a key, a file); `hints` are its sentences. A match in `labels` or `hints` is in the folded part, so it
 * opens the row; a match on the line only leaves the row as it is.
 */
export type RowText = { line: string[]; labels: string[]; hints: string[] };

/** Which characters of a text the typed letters landed on. */
export type Positions = number[];

/** One edit apart (a letter changed, added, dropped, or two swapped): the typo the search forgives in a word of four or more. */
function oneEdit(a: string, b: string) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const swap = a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  return (
    swap ||
    a.slice(i + 1) === b.slice(i + 1) ||
    a.slice(i + 1) === b.slice(i) ||
    a.slice(i) === b.slice(i + 1)
  );
}

/** The words of `text` with where each starts. */
const wordsOf = (text: string) =>
  [...text.matchAll(/[\p{L}\p{N}~./@-]+/gu)].map((m) => ({
    word: m[0].toLowerCase(),
    at: m.index,
  }));

/** Each typed word as a word's start in the text, or one edit from a word of four letters or more (and itself of four or more). */
export function hintHit(query: string, text: string): Positions | null {
  const positions: Positions = [];
  const words = wordsOf(text);
  for (const typed of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const found = words.find(
      ({ word }) =>
        word.startsWith(typed) ||
        (typed.length >= 4 &&
          word.length >= 4 &&
          (oneEdit(typed, word) || oneEdit(typed, word.slice(0, typed.length)))),
    );
    if (!found) return null;
    const length = Math.min(typed.length, found.word.length);
    for (let i = 0; i < length; i++) positions.push(found.at + i);
  }
  return positions;
}

/**
 * A short text (a name, a label, a status) matches as the "@" and "/" lists match (`fuzzy` in @jai/engine): the typed letters in
 * order, a run or word starts scoring higher, so "lgr" finds Logger and "kep logs" finds Keep logs for. A match whose letters are
 * spread wider than twice the typed letters and three more is dropped, so a loose one doesn't bring in unrelated rows; then each
 * typed word may be one typo from a word. A sentence (a hint) matches with `hintHit` only, never by scattered letters.
 */
export function shortHit(query: string, text: string): Positions | null {
  const typed = query.replace(/\s+/g, "");
  const match = fuzzy(query, text);
  if (match && match.positions.length) {
    const span = match.positions.at(-1)! - match.positions[0] + 1;
    if (span <= typed.length * 2 + 3) return match.positions;
  }
  return hintHit(query, text);
}

/** A sentence is looked in from two typed letters on: one letter would find a word start in nearly every hint. */
export const searchesHints = (query: string) => query.trim().length >= 2;

/** The rows `query` finds, each with whether it was found inside its folded part (so it opens). Empty for no query. */
export function searchRows(
  query: string,
  rows: ReadonlyMap<string, RowText>,
): Map<string, { opens: boolean }> {
  const found = new Map<string, { opens: boolean }>();
  if (!query.trim()) return found;
  for (const [id, { line, labels, hints }] of rows) {
    const inBody =
      labels.some((text) => shortHit(query, text)) ||
      (searchesHints(query) && hints.some((text) => hintHit(query, text)));
    if (inBody || line.some((text) => text && shortHit(query, text)))
      found.set(id, { opens: inBody });
  }
  return found;
}
