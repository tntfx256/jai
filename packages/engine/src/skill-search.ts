// skill_search's ranking (docs/skill-system-plan.md, step 4). One function ranks for the tool and for the SkillRet benchmark
// (evals/skills/skillret.mjs), so the benchmark measures what the model gets.
//
// Fixed before the benchmark ran (8-9 December 2026): BM25 (SQLite FTS5) over name, description and body, weighted 8, 4 and 1 (8, 8 and 0.1 since 9
// December); the shared tokenizer; the ten best, with no score floor. Changed on 9 December 2026, tuned on SkillRet's odd-numbered test queries and
// checked on the even ones: the query drops English stop words, keeps up to 128 words (64 of them its first), and matches prefixes
// only when it is short, so a long request is ranked on its topic words rather than on "the", "how" and every word they start.
import { DatabaseSync } from "node:sqlite";
import {
  FTS_TOKENIZER,
  ftsTokens,
  foldForMatch,
  hasFts5,
  hasPrefixWildcard,
  normalizeText,
} from "@jai/plugin-api/fts";
import type { SkillSearchFields } from "@jai/plugin-api/skills";

/** One skill as search sees it: `body` is the whole SKILL.md, frontmatter included. */
export interface SkillDoc {
  name: string;
  description: string;
  body?: string;
}

export const SKILL_SEARCH_RESULTS = 10;
export const SKILL_QUERY_TERMS = 128;
/** A query of at most this many words also matches a word of four or more letters as a prefix, as memory search does. */
export const SKILL_PREFIX_TERMS = 8;
/** Words that carry no topic in a request. A query made only of them keeps them. */
const STOP_WORDS = new Set(
  "a an and are as at be but by can do does for from has have how i if in into is it its me my of on or our should so that the their them then there these they this to us was we what when where which while who why will with would you your".split(
    " ",
  ),
);
const WEIGHTS = { name: 8, description: 8, body: 0.1 };

export interface SkillIndex {
  /** Indices into the docs, best first. Empty when the query holds no word or nothing matches. */
  search(query: string, limit?: number): number[];
  close(): void;
}

/** Builds an index over `docs` once; `search` ranks them. Without FTS5 (or with `fts: false`) it scores by weighted word hits. */
export function createSkillIndex(
  docs: readonly SkillDoc[],
  { fields = "all", fts = true }: { fields?: SkillSearchFields; fts?: boolean } = {},
): SkillIndex {
  const body = (doc: SkillDoc) => (fields === "all" ? (doc.body ?? "") : "");
  const db = new DatabaseSync(":memory:");
  if (fts && hasFts5(db)) {
    db.exec(
      `CREATE VIRTUAL TABLE skill_fts USING fts5(name,description,body,key UNINDEXED,tokenize='${FTS_TOKENIZER}')`,
    );
    db.exec("CREATE VIRTUAL TABLE skill_vocab USING fts5vocab(skill_fts, 'row')");
    const put = db.prepare("INSERT INTO skill_fts(name,description,body,key) VALUES(?,?,?,?)");
    db.exec("BEGIN");
    docs.forEach((doc, i) =>
      put.run(normalizeText(doc.name), normalizeText(doc.description), normalizeText(body(doc)), i),
    );
    db.exec("COMMIT");
    const df = db.prepare("SELECT doc FROM skill_vocab WHERE term=?");
    const rank = db.prepare(
      `SELECT key FROM skill_fts WHERE skill_fts MATCH ? ORDER BY bm25(skill_fts,${WEIGHTS.name},${WEIGHTS.description},${WEIGHTS.body}), key LIMIT ?`,
    );
    return {
      search(query, limit = SKILL_SEARCH_RESULTS) {
        const match = queryFor(query, (term) =>
          Number((df.get(foldForMatch(term)) as { doc?: number })?.doc ?? 0),
        );
        if (!match) return [];
        return (rank.all(match, limit) as { key: number }[]).map((row) => Number(row.key));
      },
      close: () => db.close(),
    };
  }
  db.close();
  // Without FTS5: each query word adds the weight of every field that has it.
  const indexed = docs.map((doc) => ({
    name: new Set(ftsTokens(doc.name).map(foldForMatch)),
    description: new Set(ftsTokens(doc.description).map(foldForMatch)),
    body: new Set(ftsTokens(body(doc)).map(foldForMatch)),
  }));
  const has = (tokens: Set<string>, { term, prefix }: { term: string; prefix: boolean }) => {
    if (tokens.has(term)) return true;
    if (!prefix) return false;
    for (const token of tokens) if (token.startsWith(term)) return true;
    return false;
  };
  const dfOf = (term: string) =>
    indexed.filter((doc) => doc.body.has(term) || doc.name.has(term) || doc.description.has(term))
      .length;
  return {
    search(query, limit = SKILL_SEARCH_RESULTS) {
      const match = queryFor(query, dfOf);
      if (!match) return [];
      const terms = [...match.matchAll(/"([^"]+)"(\*?)/g)].map((m) => ({
        term: foldForMatch(m[1]),
        prefix: Boolean(m[2]),
      }));
      return indexed
        .map((doc, key) => ({
          key,
          score: terms.reduce(
            (sum, term) =>
              sum +
              (has(doc.name, term) ? WEIGHTS.name : 0) +
              (has(doc.description, term) ? WEIGHTS.description : 0) +
              (has(doc.body, term) ? WEIGHTS.body : 0),
            0,
          ),
        }))
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score || a.key - b.key)
        .slice(0, limit)
        .map((hit) => hit.key);
    },
    close: () => {},
  };
}

/**
 * The MATCH expression: the query's words without stop words; past SKILL_QUERY_TERMS, its first half and the rarest of the rest. A word no
 * skill has matches nothing, so it is taken last rather than first. A short query also matches prefixes.
 */
function queryFor(query: string, dfOf: (term: string) => number) {
  // The MATCH string takes the words as the index split them; the folded form (marks stripped) only decides stop words, repeats and
  // rarity. FTS5 strips Latin marks but splits other scripts at theirs, so a folded Hindi or Arabic word would match nothing.
  const seen = new Set<string>();
  const words: { word: string; folded: string }[] = [];
  for (const word of ftsTokens(String(query ?? ""))) {
    const folded = foldForMatch(word);
    if (!folded || seen.has(folded)) continue;
    seen.add(folded);
    words.push({ word, folded });
  }
  const topical = words.filter(({ folded }) => !STOP_WORDS.has(folded));
  const terms = topical.length ? topical : words;
  let chosen = terms;
  if (terms.length > SKILL_QUERY_TERMS) {
    const head = terms.slice(0, SKILL_QUERY_TERMS / 2);
    const rest = terms
      .slice(SKILL_QUERY_TERMS / 2)
      .map((term, at) => ({ term, df: dfOf(term.folded) || Number.MAX_SAFE_INTEGER, at }))
      .sort((a, b) => a.df - b.df || a.at - b.at)
      .slice(0, SKILL_QUERY_TERMS - head.length)
      .map((entry) => entry.term);
    chosen = [...head, ...rest];
  }
  if (!chosen.length) return null;
  const prefix = chosen.length <= SKILL_PREFIX_TERMS;
  return chosen
    .map(({ word }) => `"${word}"${prefix && hasPrefixWildcard(word) ? "*" : ""}`)
    .join(" OR ");
}

/** The line of `text` that holds most of the query's words, cut to about 160 characters around the first of them. */
export function matchingLine(text: string, query: string): string | null {
  const terms = new Set(ftsTokens(query).map(foldForMatch));
  if (!terms.size) return null;
  let best: { line: string; hits: number; at: number } | null = null;
  // The frontmatter's description is shown already.
  const content = text.replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
  content.split(/\r?\n/).forEach((raw) => {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line || line === "---") return;
    let hits = 0,
      at = -1;
    for (const m of line.matchAll(/[\p{L}\p{N}\p{M}]+/gu)) {
      const words = ftsTokens(m[0]).map(foldForMatch);
      if (
        words.some(
          (w) => terms.has(w) || [...terms].some((t) => hasPrefixWildcard(t) && w.startsWith(t)),
        )
      ) {
        hits++;
        if (at < 0) at = m.index!;
      }
    }
    if (hits && (!best || hits > best.hits)) best = { line, hits, at };
  });
  if (!best) return null;
  const { line, at } = best as { line: string; hits: number; at: number };
  if (line.length <= 160) return line;
  const start = Math.max(0, Math.min(at - 40, line.length - 160));
  return `${start > 0 ? "... " : ""}${line.slice(start, start + 160)}${start + 160 < line.length ? " ..." : ""}`;
}
