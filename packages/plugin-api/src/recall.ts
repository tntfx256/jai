/** How memories are ranked against a turn: shared by workspace knowledge and the memory plugin. */

import { DatabaseSync } from "node:sqlite";
import {
  FTS_TOKENIZER,
  foldForMatch,
  ftsQuery,
  ftsTokens,
  hasFts5,
  identifierParts,
  normalizeText,
} from "./fts.ts";

export const LIMIT = 128 * 1024;

/** The list of memories the model can read on demand: one line each, cut to this length, and this much in total. */
const MEMORY_LINE_CHARS = 150;

/** memory_search returns at most this many memories, each with one matching line cut to this length. */
export const MEMORY_SEARCH_RESULTS = 8;

const stopWords = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "this",
  "that",
  "what",
  "like",
  "today",
  "please",
  "have",
  "about",
  "your",
  "you",
  "are",
  "can",
  "could",
  "would",
  "should",
  "tell",
  "show",
  "some",
  "there",
  "where",
  "when",
  "how",
  "does",
  "into",
  "any",
]);

const words = (text: unknown) =>
  (
    String(text || "")
      .normalize("NFC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) || []
  ).filter((word) => word.length > 2 && !stopWords.has(word));

/** A learned memory from the engine's store, as a snapshot sees it. Hand-written memories with the same name take precedence. */
export type LearnedMemoryInput = {
  id: string;
  rev: number;
  name: string;
  text: string;
  reach: "recall" | "off";
  revisedAt?: string;
};

/** A memory scored against a text: `itemId` and `rev` for a learned memory, `source` (its file) for a hand-written one. */
export type MemoryCandidate = {
  key: string;
  name: string;
  text: string;
  score: number;
  itemId?: string;
  rev?: number;
  source?: string;
};

/** Pluggable search ranker for `memory_search`, returning corpus indices best first. */
export type MemorySearchScorer = (
  query: string,
  corpus: RecallCandidate[],
  options?: { limit?: number },
) => { key: number; score: number }[] | Promise<{ key: number; score: number }[]>;

/** Similarity at or above which memory_write treats a memory as a near match of a new one. */
export const NEAR_MATCH = 0.6;

/**
 * Ranks memories against a text: FTS5 (BM25 over name and text) picks up to `limit` candidates, then each is scored by
 * the share of the shorter text's words that the other also has (folded like the index, so accents and case don't
 * count). 1 means one text's words are all in the other. Without FTS5, every memory is scored.
 */
export function memoryCandidates(
  text: string,
  docs: Omit<MemoryCandidate, "score">[],
  { fts = true, limit = 8 }: { fts?: boolean; limit?: number } = {},
): MemoryCandidate[] {
  const tokens = (value: string) => new Set(ftsTokens(value).map(foldForMatch));
  const wanted = tokens(text);
  if (!wanted.size || !docs.length) return [];
  let picked = docs.map((_, i) => i);
  const match = ftsQuery(text, 48);
  if (!match) return [];
  const db = new DatabaseSync(":memory:");
  try {
    if (fts && hasFts5(db)) {
      db.exec(
        `CREATE VIRTUAL TABLE m USING fts5(name,body,key UNINDEXED,tokenize='${FTS_TOKENIZER}')`,
      );
      const put = db.prepare("INSERT INTO m(name,body,key) VALUES(?,?,?)");
      docs.forEach((d, i) =>
        put.run(normalizeText(d.name), normalizeText(`${d.text} ${identifierParts(d.text)}`), i),
      );
      picked = (
        db
          .prepare("SELECT key FROM m WHERE m MATCH ? ORDER BY bm25(m,4.0,1.0) LIMIT ?")
          .all(match, limit) as { key: number }[]
      ).map((r) => Number(r.key));
    }
  } finally {
    db.close();
  }
  return picked
    .map((i) => {
      const other = tokens(docs[i].text);
      let shared = 0;
      for (const t of wanted) if (other.has(t)) shared++;
      return {
        ...docs[i],
        score: Math.round((shared / Math.min(wanted.size, other.size || 1)) * 100) / 100,
      };
    })
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score);
}

export function memoryDescription(text: string) {
  const front = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  const described = front?.[1]
    .match(/^description:[ \t]*(.*)$/m)?.[1]
    .trim()
    .replace(/^['"]|['"]$/g, "");
  const body = (front ? text.slice(front[0].length) : text)
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  return (described || body || "").replace(/\s+/g, " ").slice(0, MEMORY_LINE_CHARS);
}

/**
 * Which memories a turn recalls, best first: the scorer decides both the scores and the cutoff; the snapshot then fits
 * their text into the recall budget.
 * The default scores shared words, weighting name words and rare words, with an exact name as a sure match. A memory
 * system can supply another (MemorySystem.recall), so a new recall method is swapped in and measured like any version.
 * `all` is every memory in scope, for word rarity; `memories` the ones that may be recalled.
 */
export type RecallScorer = (
  memories: RecallCandidate[],
  focus: string | string[],
  all: RecallCandidate[],
  /** The chat's folder, when it has one: a scorer may read the subject of the chat from its path. */
  context?: { folder?: string },
) => (RecallCandidate & { score: number })[] | Promise<(RecallCandidate & { score: number })[]>;

export type RecallCandidate = {
  name: string;
  text: string;
  source: string;
  revisedAt?: string;
  [key: string]: unknown;
};

export const wordOverlapRecall: RecallScorer = (memories, focus, all) => {
  const queryText = String(Array.isArray(focus) ? focus.join(" ") : focus)
    .normalize("NFC")
    .toLowerCase();
  const query = new Set(words(queryText));
  const exactNames = new Set(queryText.match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu) || []);
  const exactFiles = new Set(queryText.match(/[\p{L}\p{N}][\p{L}\p{N}_-]*\.md\b/gu) || []);
  const frequencies = new Map<string, number>();
  for (const m of all)
    for (const w of new Set(words(`${m.name} ${m.text}`)))
      frequencies.set(w, (frequencies.get(w) || 0) + 1);
  // Pinned and off learned memories are never offered, so recall and
  // the catalogue leave both out.
  return (
    memories
      .map((m, i) => {
        const nameWords = words(m.name),
          body = new Set(words(m.text));
        const matched = [...query].filter((w) => nameWords.includes(w) || body.has(w));
        const normalizedName = m.name.normalize("NFC").toLowerCase();
        const exact = exactNames.has(normalizedName) || exactFiles.has(`${normalizedName}.md`);
        let score = 0;
        if (exact) score = 1000;
        else if (matched.length >= 2) {
          score = matched.reduce((total, word) => {
            const weight = nameWords.includes(word) ? 5 : 1;
            const rarity = 1 + Math.log((all.length + 1) / (frequencies.get(word) || 1));
            return total + weight * rarity;
          }, 0);
        }
        return { ...m, score, i };
      })
      .filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score || b.i - a.i)
      // Recall is a guess from shared words, so it stays small: a match well below the best one is left out.
      .filter((m, _i, all) => m.score >= all[0].score / 2)
      .slice(0, 3)
  );
};

// Broad functional stopword set for BM25 memory recall/search (English + common Turkish/Persian glue words).
const BM25_STOP = new Set([
  ...stopWords,
  "a",
  "an",
  "is",
  "in",
  "on",
  "of",
  "to",
  "be",
  "by",
  "or",
  "as",
  "at",
  "it",
  "if",
  "so",
  "no",
  "we",
  "do",
  "he",
  "up",
  "us",
  "am",
  "my",
  "me",
  "was",
  "were",
  "been",
  "being",
  "has",
  "had",
  "did",
  "will",
  "shall",
  "may",
  "might",
  "must",
  "not",
  "but",
  "than",
  "then",
  "into",
  "onto",
  "over",
  "also",
  "just",
  "only",
  "very",
  "more",
  "most",
  "such",
  "here",
  "which",
  "who",
  "whom",
  "whose",
  "why",
  "our",
  "their",
  "them",
  "they",
  "his",
  "her",
  "its",
  "about",
  "use",
  "using",
  "used",
  "make",
  "need",
  "needs",
  "want",
  "give",
  "take",
  "keep",
  "get",
  "set",
  "thing",
  "things",
  "ve",
  "bir",
  "bu",
  "icin",
  "gibi",
  "daha",
  "nasil",
  "neden",
  "hangi",
  "kadar",
  "olarak",
  "ile",
  "ama",
  "در",
  "به",
  "از",
  "که",
  "این",
  "برای",
  "با",
  "است",
  "را",
  "می",
  "شود",
  "های",
  "ها",
  "یک",
]);

/** Lightweight suffix stemmer preserving 4+ char stems so morphological variants (rate/rates, throttle/throttling, migrating/migration, Turkish suffixes) align cleanly. */
function lightStem(token: string): string {
  if (token.length <= 4) return token;
  if (/^[a-z0-9]+$/.test(token)) {
    for (const suffix of [
      "ions",
      "ion",
      "ments",
      "ment",
      "nesses",
      "ness",
      "ities",
      "ings",
      "ing",
      "ised",
      "ized",
      "ies",
      "ers",
      "est",
      "ed",
      "es",
      "ly",
      "s",
    ]) {
      if (token.endsWith(suffix) && token.length - suffix.length >= 4) {
        const base = token.slice(0, -suffix.length);
        return suffix === "ies" ? base + "y" : base;
      }
    }
    return token;
  }
  // Non-ASCII (e.g., Turkish agglutinative suffixes): 5-char stem key alongside exact token.
  return token.length >= 6 ? token.slice(0, Math.max(5, token.length - 3)) : token;
}

function bm25Tokens(text: string): string[] {
  const raw = ftsTokens(`${text} ${identifierParts(text)}`).map(foldForMatch);
  const out: string[] = [];
  for (const t of raw) {
    if (t.length < 2 || BM25_STOP.has(t)) continue;
    out.push(t);
    const stem = lightStem(t);
    if (stem !== t && stem.length >= 4 && !BM25_STOP.has(stem)) out.push(stem);
  }
  return out;
}

function recencyBonus(revisedAt: unknown): number {
  if (typeof revisedAt !== "string" || !revisedAt) return 0;
  const ts = Date.parse(revisedAt);
  if (!Number.isFinite(ts)) return 0;
  const ageDays = Math.max(0, (Date.now() - ts) / 86_400_000);
  // Bounded mild tie-breaker (at most +0.05 for today, decaying smoothly over months).
  return 0.05 / (1 + ageDays / 60);
}

function scoreMemoriesBm25(query: string, targets: RecallCandidate[], corpus: RecallCandidate[]) {
  const queryText = String(query || "")
    .normalize("NFC")
    .toLowerCase();
  const qTokens = [...new Set(bm25Tokens(queryText))];
  const exactNames = new Set(queryText.match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu) || []);
  const exactFiles = new Set(queryText.match(/[\p{L}\p{N}][\p{L}\p{N}_-]*\.md\b/gu) || []);
  if (!qTokens.length && !exactNames.size) return [];

  // Build corpus DF and average weighted document length across all memories in scope.
  const N = Math.max(1, corpus.length);
  const df = new Map<string, number>();
  let totalDocLen = 0;
  const docStats = (m: RecallCandidate) => {
    const nameT = bm25Tokens(m.name);
    const descT = bm25Tokens(memoryDescription(m.text));
    const bodyT = bm25Tokens(m.text);
    const tf = new Map<string, number>();
    for (const t of nameT) tf.set(t, (tf.get(t) || 0) + 3);
    for (const t of descT) tf.set(t, (tf.get(t) || 0) + 2);
    for (const t of bodyT) tf.set(t, (tf.get(t) || 0) + 1);
    const len = nameT.length * 3 + descT.length * 2 + bodyT.length || 1;
    return { tf, len, nameSet: new Set(nameT), allTokens: [...tf.keys()] };
  };
  const allStats = corpus.map(docStats);
  for (const s of allStats) {
    totalDocLen += s.len;
    for (const term of s.tf.keys()) df.set(term, (df.get(term) || 0) + 1);
  }
  const avgDl = totalDocLen / N || 1;
  // Smooth effective corpus size (N + 12) so both small 1–5 memory projects and ubiquitous terms (df === N, e.g. "deploy")
  // retain positive IDF instead of collapsing to near-zero.
  const effectiveN = N + 12;
  const idfOf = (term: string) => {
    const d = df.get(term) || 0;
    return Math.log(1 + (effectiveN - d + 0.5) / (d + 0.5));
  };

  const k1 = 1.2,
    b = 0.75;
  // Deduplicate stem/surface query pairs into query concepts so one matching word doesn't double-count as two hits.
  const rawQueryWords = [
    ...new Set(
      ftsTokens(`${queryText} ${identifierParts(queryText)}`)
        .map(foldForMatch)
        .filter((w) => w.length >= 2 && !BM25_STOP.has(w)),
    ),
  ];
  const concepts = rawQueryWords.map((w) => {
    const stem = lightStem(w);
    const forms = stem !== w && stem.length >= 4 ? [w, stem] : [w];
    // Restrict 5-char prefix fallback strictly to non-ASCII agglutinative scripts (never ASCII like translate/transaction).
    return { w, stem, forms, prefixOk: w.length >= 5 && !/^[a-z0-9]+$/.test(w) };
  });
  if (!concepts.length && !exactNames.size) return [];

  return targets.map((m, i) => {
    const normalizedName = m.name.normalize("NFC").toLowerCase();
    const exact = exactNames.has(normalizedName) || exactFiles.has(`${normalizedName}.md`);
    if (exact)
      return {
        m,
        i,
        score: 1000 + recencyBonus(m.revisedAt),
        matchedConcepts: concepts.length || 1,
        maxIdf: 10,
        exact: true,
      };
    const st = docStats(m);
    let score = 0;
    let matchedConcepts = 0;
    let maxIdf = 0;
    let nameHit = false;
    for (const c of concepts) {
      let bestTf = 0;
      let bestIdf = 0;
      for (const form of c.forms) {
        const tf = st.tf.get(form) || 0;
        if (tf > bestTf) {
          bestTf = tf;
          bestIdf = Math.max(bestIdf, idfOf(form));
          if (st.nameSet.has(form)) nameHit = true;
        }
      }
      // Prefix fallback for 5+ char words (e.g. Turkish morphology / compound stems) when exact/stem missed.
      if (bestTf === 0 && c.prefixOk) {
        const pref = c.w.slice(0, Math.min(c.w.length, 5));
        for (const tok of st.allTokens) {
          if (
            tok.length >= 5 &&
            (tok.startsWith(pref) ||
              (c.w.startsWith(tok.slice(0, Math.min(tok.length, 5))) && tok.slice(0, 5) === pref))
          ) {
            const tf = st.tf.get(tok) || 0;
            if (tf > bestTf) {
              bestTf = tf * 0.75;
              bestIdf = Math.max(bestIdf, idfOf(tok) * 0.85);
              if (st.nameSet.has(tok)) nameHit = true;
            }
          }
        }
      }
      if (bestTf > 0) {
        matchedConcepts++;
        maxIdf = Math.max(maxIdf, bestIdf);
        score += (bestIdf * (bestTf * (k1 + 1))) / (bestTf + k1 * (1 - b + (b * st.len) / avgDl));
      }
    }
    if (score > 0) score += recencyBonus(m.revisedAt);
    return { m, i, score, matchedConcepts, maxIdf, nameHit, exact: false };
  });
}

/**
 * Calibrated BM25 recall scorer for `learned@3`: handles morphological stems, identifier parts, field weighting,
 * stopword filtering, mild recency tie-break, and an explicit relevance floor to keep no-answer precision intact.
 */
export const bm25Recall: RecallScorer = (memories, focus, all) => {
  const queryText = Array.isArray(focus) ? focus.join(" ") : String(focus || "");
  const scored = scoreMemoriesBm25(queryText, memories, all.length ? all : memories);
  // Require an exact name match, >= 2 matched informative concepts clearing score >= 1.6,
  // or a single rare/name concept clearing score >= 1.7 (preserving 0 false positives on unrelated no-answer queries).
  const kept = scored
    .filter(
      (x) =>
        x.exact ||
        (x.matchedConcepts >= 2 && x.score >= 1.6) ||
        (x.matchedConcepts === 1 &&
          (x.nameHit ? x.score >= 1.4 : x.score >= 1.7 && x.maxIdf >= 1.1)),
    )
    .sort((a, b) => b.score - a.score || b.i - a.i);
  if (!kept.length) return [];
  const topScore = kept[0].score;
  return kept
    .filter((x) => x.score >= topScore * 0.5)
    .slice(0, 3)
    .map((x) => ({ ...x.m, score: +x.score.toFixed(4) }));
};

/** Calibrated BM25 search ranker for `learned@3` `memory_search`: finds ubiquitous & short terms ("deploy", "CI", "S3") while returning empty on no-answer queries. */
export const bm25SearchMemory: MemorySearchScorer = (
  query,
  corpus,
  { limit = MEMORY_SEARCH_RESULTS } = {},
) => {
  const scored = scoreMemoriesBm25(query, corpus, corpus);
  const kept = scored
    .filter((x) => x.exact || (x.matchedConcepts >= 1 && x.score >= 0.45))
    .sort((a, b) => b.score - a.score || a.i - b.i);
  if (!kept.length) return [];
  const topScore = kept[0].score;
  return kept
    .filter((x) => x.exact || x.score >= topScore * 0.35)
    .slice(0, limit)
    .map((x) => ({ key: x.i, score: +x.score.toFixed(4) }));
};

/** Optional hybrid BM25 + Embedder recall scorer: enables multilingual semantic + lexical recall when an Embedder is supplied. */
export function createHybridRecall(
  embedder: {
    embed(
      text: string,
    ): Promise<{ backend: string; vector: number[] }> | { backend: string; vector: number[] };
    embedMany?(
      texts: string[],
    ): Promise<{ backend: string; vector: number[] }[]> | { backend: string; vector: number[] }[];
  },
  { minCosine = 0.45 } = {},
): RecallScorer {
  const vecCosine = (a: number[], b: number[]) => {
    let dot = 0,
      aa = 0,
      bb = 0;
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      dot += a[i] * b[i];
      aa += a[i] ** 2;
      bb += b[i] ** 2;
    }
    return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
  };
  return async (memories, focus, all) => {
    const queryText = Array.isArray(focus) ? focus.join(" ") : String(focus || "");
    const lexical = await bm25Recall(memories, queryText, all);
    if (!memories.length || !queryText.trim()) return lexical;
    try {
      const texts = [queryText, ...memories.map((m) => `${m.name}: ${m.text}`)];
      const embedded = embedder.embedMany
        ? await embedder.embedMany(texts)
        : await Promise.all(texts.map((t) => embedder.embed(t)));
      const [q, ...docs] = embedded;
      if (!q?.vector?.length) return lexical;
      const bySource = new Map<string, { m: RecallCandidate; score: number }>();
      for (const hit of lexical) bySource.set(hit.source, { m: hit, score: hit.score });
      docs.forEach((doc, i) => {
        if (!doc || doc.backend !== q.backend) return;
        const cos = vecCosine(q.vector, doc.vector);
        if (cos < minCosine) return;
        const m = memories[i];
        const prev = bySource.get(m.source);
        const semScore = cos * 6 + recencyBonus(m.revisedAt);
        bySource.set(m.source, {
          m,
          score: prev ? Math.max(prev.score, prev.score + semScore * 0.5) : semScore,
        });
      });
      const ranked = [...bySource.values()].sort((a, b) => b.score - a.score);
      if (!ranked.length) return [];
      const top = ranked[0].score;
      return ranked
        .filter((x) => x.score >= top * 0.5)
        .slice(0, 3)
        .map((x) => ({ ...x.m, score: +x.score.toFixed(4) }));
    } catch {
      return lexical;
    }
  };
}
