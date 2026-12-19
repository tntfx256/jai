import { addressOf } from "./browser-history-url.ts";

/**
 * The address list's matching, pure and in the main process. What is typed is split into words; every word has to match the host, the path
 * or the title of an entry, folded (no case, no accents, no half space): as a prefix, at the start of a word, anywhere inside, or as its
 * letters in order. Entries are ranked by the kind of match first (a prefix, then the start of a word, then inside, then the letters apart;
 * the weakest of the words), then a match in the host above one in the path or the title, then by how often and how lately the page was visited. Eight rows come back, each with the
 * letters that matched as ranges into the very strings a row draws (`where` and `title`), for bold, made for those eight only.
 *
 * A scheme is no word: `https://` and `http:` are every page, and `http` or `https` is a word that no page has to have (one that holds it
 * ranks first), so typing a scheme before an address neither closes the list nor changes it. Folding changes how long a string is (`İ`, `ß`, an
 * accent written apart), so every folded letter keeps where it came from, and a range is given in the original string's own offsets (UTF-16
 * units, as `String.slice` takes them) and never in folded ones.
 */

export type Range = [number, number];
/** A string folded for matching: the text, and for each of its units the original unit offsets it covers. */
export type Folded = { text: string; start: number[]; end: number[] };

export type EntryInput = { url: string; title: string; visits: number; last: number };
export type Prepared = EntryInput & {
  /** What a row draws as the address: the host without `www.`, then the path and query. */
  address: string;
  addr: Folded;
  head: Folded;
  /** How many folded units of `addr` are the host (and its port). */
  hostLength: number;
};
export type Hit = {
  url: string;
  title: string;
  where: string;
  titleRanges: Range[];
  whereRanges: Range[];
};

const DAY_MS = 86_400_000;
const HALF_LIFE_DAYS = 14;
/** How many rows come back. */
export const ROWS = 8;
const MAX_WORDS = 6;
const MAX_WORD = 64;
const MAX_QUERY = 256;

/** The kinds of match, best first. */
const PREFIX = 4;
const WORD_START = 3;
const SUBSTRING = 2;
const SUBSEQUENCE = 1;
/** How many places a word is looked for in a field, and how many starts a run of letters in order is tried from. */
const OCCURRENCES = 16;
const STARTS = 8;

const SPECIAL: Record<string, string> = {
  ı: "i",
  ß: "ss",
  ø: "o",
  æ: "ae",
  œ: "oe",
  ł: "l",
  đ: "d",
  // The Arabic forms of two Persian letters.
  ي: "ی",
  ك: "ک",
};
const MARKS = /\p{M}/gu;
const FORMAT = /\p{Cf}/gu;
const LETTER = /[\p{L}\p{N}]/u;

/** One character as it is compared: lower case, no accents, no format characters (a half space, a direction mark); possibly more or fewer units. */
function foldChar(ch: string): string {
  const code = ch.charCodeAt(0);
  if (code < 128) return ch.toLowerCase();
  const lower = ch.toLowerCase();
  const special = SPECIAL[lower];
  if (special !== undefined) return special;
  const base = lower.normalize("NFD").replace(MARKS, "").replace(FORMAT, "");
  let out = "";
  for (const part of base) out += SPECIAL[part] ?? part;
  return out;
}

export function fold(text: string): Folded {
  let out = "";
  const start: number[] = [];
  const end: number[] = [];
  let offset = 0;
  let lastUnits = 0;
  for (const ch of text) {
    const from = offset;
    offset += ch.length;
    const folded = foldChar(ch);
    if (folded.length === 0) {
      // An accent or a half space with nothing of its own: the letter before it takes it in.
      for (let i = out.length - lastUnits; i < out.length; i++) end[i] = offset;
      continue;
    }
    for (let i = 0; i < folded.length; i++) {
      start.push(from);
      end.push(offset);
    }
    out += folded;
    lastUnits = folded.length;
  }
  return { text: out, start, end };
}

/** An entry made ready to be searched: folded once, when it is made or changed, not at every key. */
export function prepare(entry: EntryInput): Prepared {
  const address = addressOf(entry.url);
  const addr = fold(address);
  const stop = address.search(/[/?]/);
  const hostEnd = stop < 0 ? address.length : stop;
  let hostLength = 0;
  while (hostLength < addr.start.length && (addr.start[hostLength] as number) < hostEnd)
    hostLength++;
  return { ...entry, address, addr, head: fold(entry.title), hostLength };
}

/** A word of what was typed. An `optional` one (`http`) ranks the pages that hold it above the rest and keeps none out. */
type Word = { text: string; optional: boolean };

function queryWords(query: string): { words: Word[]; scheme: boolean } {
  const folded = fold(query.slice(0, MAX_QUERY)).text;
  const words: Word[] = [];
  let scheme = false;
  for (const part of folded.split(/\s+/)) {
    const text = part
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .slice(0, MAX_WORD);
    // Nothing left, or only what makes a scheme (`https:`, `http:/`): not a word.
    if (/^(?:https?:\/{0,2})?$/.test(text) && (text === "" || text.includes(":")))
      scheme = scheme || part !== "";
    else if (words.length < MAX_WORDS) words.push({ text, optional: /^https?$/.test(text) });
  }
  return { words, scheme };
}

const startsWord = (text: string, at: number) => at === 0 || !LETTER.test(text[at - 1] as string);

/** The kind of match, and with `ranges` where it is (folded offsets: one range for a whole match, a run of single letters for letters apart). */
type Match = { kind: number; whole: boolean; start: number; at?: Range[] };

/** The best place the word is in a field. */
function matchIn(field: Folded, word: string, ranges: boolean): Match | null {
  const text = field.text;
  let best: Match | null = null;
  let from = 0;
  for (let tries = 0; tries < OCCURRENCES; tries++) {
    const at = text.indexOf(word, from);
    if (at < 0) break;
    const kind = at === 0 ? PREFIX : startsWord(text, at) ? WORD_START : SUBSTRING;
    if (!best || kind > best.kind)
      best = { kind, whole: true, start: at, at: ranges ? [[at, at + word.length]] : undefined };
    if (kind === PREFIX) break;
    from = at + 1;
  }
  if (best) return best;
  // The letters in order, the closest run of them: tried from each place the first letter is.
  let bestStart = -1;
  let bestSpan = Infinity;
  let first = text.indexOf(word[0] as string);
  for (let starts = 0; first >= 0 && starts < STARTS; starts++) {
    let cursor = first + 1;
    let found = true;
    for (let i = 1; i < word.length; i++) {
      const next = text.indexOf(word[i] as string, cursor);
      if (next < 0) {
        found = false;
        break;
      }
      cursor = next + 1;
    }
    if (!found) break;
    if (cursor - first < bestSpan) {
      bestSpan = cursor - first;
      bestStart = first;
      if (bestSpan === word.length) break;
    }
    first = text.indexOf(word[0] as string, first + 1);
  }
  if (bestStart < 0) return null;
  const match: Match = { kind: SUBSEQUENCE, whole: false, start: bestStart };
  if (ranges) {
    const at: Range[] = [[bestStart, bestStart + 1]];
    let cursor = bestStart + 1;
    for (let i = 1; i < word.length; i++) {
      cursor = text.indexOf(word[i] as string, cursor);
      at.push([cursor, cursor + 1]);
      cursor++;
    }
    match.at = at;
  }
  return match;
}

/** How much a page's visits are worth: more visits count more (log), and each visit's weight halves every 14 days. */
const frecency = (entry: EntryInput, now: number) =>
  Math.log1p(entry.visits) * 0.5 ** (Math.max(0, now - entry.last) / (HALF_LIFE_DAYS * DAY_MS));

/** The ranges in the field's own string, joined where they touch. */
function original(field: Folded, ranges: Range[]): Range[] {
  const mapped = ranges
    .map(([from, to]): Range => [field.start[from] as number, field.end[to - 1] as number])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const joined: Range[] = [];
  for (const range of mapped) {
    const last = joined[joined.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else joined.push([range[0], range[1]]);
  }
  return joined;
}

function hitOf(entry: Prepared, words: Word[]): Hit {
  const inAddress: Range[] = [];
  const inTitle: Range[] = [];
  for (const word of words) {
    const a = matchIn(entry.addr, word.text, true);
    const t = matchIn(entry.head, word.text, true);
    // A word that is there whole is marked there; its letters apart are marked only where nothing has it whole.
    const whole = Boolean(a?.whole || t?.whole);
    if (a?.at && a.whole === whole) inAddress.push(...a.at);
    if (t?.at && t.whole === whole) inTitle.push(...t.at);
  }
  return {
    url: entry.url,
    title: entry.title,
    where: entry.address,
    titleRanges: original(entry.head, inTitle),
    whereRanges: original(entry.addr, inAddress),
  };
}

/** The best `limit` of `entries` for what was typed, best first. Nothing typed finds nothing. */
export function search(
  entries: Iterable<Prepared>,
  query: string,
  now: number,
  limit: number = ROWS,
): Hit[] {
  const { words, scheme } = queryWords(query);
  if (words.length === 0 && !scheme) return [];
  const scored: { entry: Prepared; kind: number; host: boolean; recent: number }[] = [];
  for (const entry of entries) {
    // As good as the weakest word. A page that does not hold an optional word is as good as nothing, and is still a match. In the host when
    // every word that is there is best there (in the host, not the path or the title).
    let kind = PREFIX;
    let host = words.length > 0;
    for (const word of words) {
      const a = matchIn(entry.addr, word.text, false);
      const t = matchIn(entry.head, word.text, false);
      const best = Math.max(a?.kind ?? 0, t?.kind ?? 0);
      if (best === 0 && !word.optional) {
        kind = -1;
        break;
      }
      kind = Math.min(kind, best);
      if (best > 0 && !(a && a.kind === best && a.start < entry.hostLength)) host = false;
    }
    if (kind >= 0) scored.push({ entry, kind, host, recent: frecency(entry, now) });
  }
  scored.sort(
    (a, b) =>
      b.kind - a.kind ||
      Number(b.host) - Number(a.host) ||
      b.recent - a.recent ||
      b.entry.last - a.entry.last ||
      (a.entry.url < b.entry.url ? -1 : a.entry.url > b.entry.url ? 1 : 0),
  );
  return scored.slice(0, limit).map(({ entry }) => hitOf(entry, words));
}
