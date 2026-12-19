import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import type { DatabaseSync } from "node:sqlite";
import { attachmentAnchor, sanitizeFilename } from "@jai/plugin-api/media";
import {
  FTS_TOKENIZER,
  foldForMatch,
  ftsFocusQuery,
  ftsQuery,
  hasFts5,
  hasPrefixWildcard,
  identifierParts,
  normalizeText,
  rrf,
} from "@jai/plugin-api/fts";
import type { Embedding, Embedder } from "@jai/plugin-api/memory";
import type {
  RetrievalAttachment,
  RetrievalMessage,
  IndexOptions,
  RetrievalResult,
} from "@jai/plugin-api/retrieval";

/** What a spawned helper produced: its exit status (1 if it never started) and its standard output. */
interface RunResult {
  status: number | null;
  output: string;
}
/** Starts a helper process, feeds it the input and collects its output, giving up after the timeout. */
export type Runner = (
  command: string,
  args: string[],
  input: string | null,
  timeout: number,
) => Promise<RunResult>;
/** A long message is indexed in pieces of about this many characters, each sharing CHUNK_OVERLAP characters with the one before. */
export const CHUNK_CHARS = 1500,
  CHUNK_OVERLAP = 200;
/** Only the first this-many pieces of one message are indexed. */
const MAX_CHUNKS = 40;
/** Target pieces per embedding batch; one message with >32 pieces stays whole in its own batch (up to MAX_CHUNKS). */
const BATCH_CHUNKS = 32;
/** Distinct turns passed from each ranking to RRF, max FTS query terms, and vector budget during retrieve(). */
const FTS_TURNS = 50,
  VECTOR_TURNS = 50,
  FOCUS_FTS_TERMS = 64,
  RETRIEVE_EMBED_BUDGET = 64;
/** Bumped whenever normalization/tokenization changes so stale rows re-index lazily. */
export const RETRIEVAL_INDEX_VERSION = 3;

/**
 * Returns the text representation of a message for indexing and recall: user text first,
 * followed by attachment filenames and bounded extracted text within `MAX_CHUNKS`.
 * Never includes raw binary data.
 */
export function retrievalText(m: Pick<RetrievalMessage, "content" | "attachments">): string {
  const base = typeof m.content === "string" ? m.content : "";
  if (!m.attachments?.length) return base;
  const sections: string[] = [];
  const anchor = attachmentAnchor(m.attachments);
  if (base.trim()) sections.push(base);
  else if (anchor) sections.push(anchor);
  for (const att of m.attachments) {
    const name = sanitizeFilename(att.filename);
    const extracted = typeof att.extractedText === "string" ? att.extractedText.trim() : "";
    if (extracted) {
      sections.push(`[Attachment: ${name}]\n${extracted}`);
    } else if (base.trim() && !base.includes(name) && base !== anchor) {
      sections.push(`[Attachment: ${name}]`);
    }
  }
  return safeSlice(sections.join("\n"), MAX_CHUNKS * CHUNK_CHARS);
}

/** Truncates text at most `max` UTF-16 units without splitting a surrogate pair. */
export function safeSlice(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/** Adjusts a string slice [start, end] so neither boundary cuts inside a UTF-16 surrogate pair. */
function safeWindow(text: string, start: number, end: number): [number, number] {
  let s = Math.max(0, start);
  let e = Math.min(text.length, end);
  if (s > 0 && s < text.length) {
    const code = text.charCodeAt(s);
    if (code >= 0xdc00 && code <= 0xdfff) s++;
  }
  if (e > s && e < text.length) {
    const prev = text.charCodeAt(e - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) e--;
  }
  return [s, Math.max(s, e)];
}

/**
 * Splits ContextManager's `focusText` into prioritized sections: `primary` holds the user's latest request and brief,
 * `secondary` holds recent context turns, and `stripped` holds the full text without synthetic role labels.
 */
export function splitFocus(focus: string): {
  primary: string;
  secondary: string;
  stripped: string;
} {
  const raw = String(focus || "");
  const headerRe =
    /^(user \(latest request\)|brief|event \(not from the user\)|user|assistant):[ \t]*(.*)$/i;
  let hasHeaders = false;
  let section: "primary" | "secondary" = "primary";
  const primaryLines: string[] = [];
  const secondaryLines: string[] = [];
  const allLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(headerRe);
    if (match) {
      hasHeaders = true;
      const label = match[1].toLowerCase();
      section = label === "user (latest request)" || label === "brief" ? "primary" : "secondary";
      const rest = match[2];
      if (rest) {
        allLines.push(rest);
        (section === "primary" ? primaryLines : secondaryLines).push(rest);
      }
    } else {
      allLines.push(line);
      (section === "primary" ? primaryLines : secondaryLines).push(line);
    }
  }
  if (!hasHeaders) return { primary: raw, secondary: "", stripped: raw };
  return {
    primary: primaryLines.join("\n"),
    secondary: secondaryLines.join("\n"),
    stripped: allLines.join("\n"),
  };
}

const run: Runner = (command, args, input, timeout) =>
  new Promise<RunResult>((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
    let output = "";
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ status: 1, output: "" });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, output });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });

const source = fileURLToPath(new URL("./embedding.swift", import.meta.url));
export const cosine = (a: ArrayLike<number>, b: ArrayLike<number>) => {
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
// Explicitly lexical fallback, not a semantic model.
function lexical(text: string): number[] {
  const v = Array(256).fill(0);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) {
    const hash = createHash("sha256").update(word).digest();
    v[hash.readUInt16BE(0) % v.length]++;
  }
  return v;
}
const fallback = (text: string, failed = false): Embedding => ({
  backend: "lexical-fallback",
  vector: lexical(text),
  ...(failed ? { failed: true } : {}),
});

/** Like `chunkText`, also returning each piece's `[start, end]` character span in `text`. */
export function chunkTextWithOffsets(
  text: string,
  size = CHUNK_CHARS,
  overlap = CHUNK_OVERLAP,
  limit = MAX_CHUNKS,
): { text: string; start: number; end: number }[] {
  if (text.length <= size) return text ? [{ text, start: 0, end: text.length }] : [];
  const chunks: { text: string; start: number; end: number }[] = [];
  const safe = (index: number) => {
    const code = text.charCodeAt(index - 1);
    return code >= 0xd800 && code <= 0xdbff ? index - 1 : index;
  };
  let start = 0;
  while (start < text.length && chunks.length < limit) {
    let end = Math.min(start + size, text.length);
    if (end < text.length) {
      const window = text.slice(start + Math.floor(size * 0.6), end);
      let cut = -1;
      for (const mark of ["\n\n", "\n", ". ", " "]) {
        cut = window.lastIndexOf(mark);
        if (cut >= 0) {
          cut += mark.length;
          break;
        }
      }
      if (cut > 0) end = start + Math.floor(size * 0.6) + cut;
      end = safe(end);
    }
    chunks.push({ text: text.slice(start, end), start, end });
    if (end >= text.length) break;
    start = Math.max(safe(end - overlap), start + 1);
  }
  return chunks;
}

/**
 * Cuts text into pieces of about `size` characters that overlap by `overlap`, breaking at a paragraph, line, sentence or word
 * where one is near the end of the piece. Text no longer than `size` is one piece. At most `limit` pieces are returned.
 */
export function chunkText(
  text: string,
  size = CHUNK_CHARS,
  overlap = CHUNK_OVERLAP,
  limit = MAX_CHUNKS,
): string[] {
  return chunkTextWithOffsets(text, size, overlap, limit).map((c) => c.text);
}

/** Turns text into vectors with the macOS sentence model when it can be built, and a lexical hash otherwise. */
export class LocalEmbeddings implements Embedder {
  declare binary: string | null;
  declare backend: string;
  declare initializing: Promise<void> | undefined;
  declare runner: Runner;
  declare platform: string;
  declare cacheDir: string;
  constructor({
    run: runner = run,
    platform = process.platform,
    cacheDir = join(tmpdir(), "jai-embeddings"),
  }: { run?: Runner; platform?: string; cacheDir?: string } = {}) {
    this.binary = null;
    this.backend = "lexical-fallback";
    this.runner = runner;
    this.platform = platform;
    this.cacheDir = cacheDir;
  }
  async init(): Promise<void> {
    if (this.initializing) return this.initializing;
    this.initializing = this.initialize();
    return this.initializing;
  }
  async initialize(): Promise<void> {
    if (this.platform !== "darwin") return;
    const hash = createHash("sha256").update(readFileSync(source)).digest("hex").slice(0, 16);
    mkdirSync(this.cacheDir, { recursive: true });
    const binary = join(this.cacheDir, `embedding-${hash}`);
    if (!existsSync(binary)) {
      const tempBinary = `${binary}.${process.pid}.${randomUUID()}.tmp`;
      try {
        const result = await this.runner(
          "/usr/bin/swiftc",
          [source, "-o", tempBinary],
          null,
          60000,
        );
        if (result.status !== 0) return;
        if (existsSync(tempBinary)) renameSync(tempBinary, binary);
      } finally {
        rmSync(tempBinary, { force: true });
      }
    }
    this.binary = binary;
  }
  /** One helper process for all the texts; a text it cannot embed, or a helper that fails, gets the lexical vector. */
  async embedMany(texts: string[]): Promise<Embedding[]> {
    if (!texts.length) return [];
    await this.init();
    if (!this.binary) {
      this.backend = "lexical-fallback";
      return texts.map((text) => fallback(text));
    }
    const result = await this.runner(
      this.binary,
      [],
      JSON.stringify(texts.map((text) => safeSlice(text, 12000))),
      10000 + 500 * texts.length,
    );
    let vectors: unknown[] | null = null;
    if (result.status === 0) {
      try {
        const parsed = JSON.parse(result.output);
        if (Array.isArray(parsed) && parsed.length === texts.length) vectors = parsed;
      } catch {}
    }
    if (!vectors) {
      this.backend = "lexical-fallback";
      return texts.map((text) => fallback(text, true));
    }
    const results = texts.map((text, index) => {
      const entry = vectors![index];
      if (entry === null) return fallback(text);
      if (Array.isArray(entry) && entry.length && entry.every((n) => typeof n === "number")) {
        return { backend: "macos-natural-language", vector: entry };
      }
      if (
        entry &&
        typeof entry === "object" &&
        typeof (entry as { language?: unknown }).language === "string" &&
        Array.isArray((entry as { vector?: unknown }).vector) &&
        (entry as { vector: unknown[] }).vector.length &&
        (entry as { vector: unknown[] }).vector.every((n) => typeof n === "number")
      ) {
        const { language, vector } = entry as { language: string; vector: number[] };
        return { backend: `macos-natural-language:${language}`, vector };
      }
      return fallback(text, true);
    });
    this.backend =
      results.find((r) => r.backend !== "lexical-fallback")?.backend ?? "lexical-fallback";
    return results;
  }
  async embed(text: string): Promise<Embedding> {
    const [embedding] = await this.embedMany([text]);
    this.backend = embedding.backend;
    return embedding;
  }
}

type ChunkHit = { messageId: string; seq: number };

/** Builds a bounded excerpt of `turn` within `budget` characters, centered around the matched chunk when a message exceeds its share. */
function excerptTurn(
  turn: RetrievalMessage[],
  hit: ChunkHit | undefined,
  budget: number,
): { role: string; content: string }[] {
  const texts = turn.map((m) => retrievalText(m));
  const total = texts.reduce((n, text) => n + text.length, 0);
  if (total <= budget) return turn.map((m, i) => ({ role: m.role, content: texts[i] }));
  const hitIndex = Math.max(
    0,
    hit ? turn.findIndex((m) => m.id === hit.messageId) : turn.length - 1,
  );
  const nonHitCount = turn.length - 1;
  const nonHitCap = nonHitCount ? Math.min(500, Math.floor(budget * 0.25)) : 0;
  const perOther = nonHitCount ? Math.floor(nonHitCap / nonHitCount) : 0;
  const out: { role: string; content: string }[] = [];
  let used = 0;
  // Allocate other messages first so the hit message gets all remaining room.
  const otherSlices = new Map<number, string>();
  for (let i = 0; i < turn.length; i++) {
    if (i === hitIndex) continue;
    if (perOther < 12) continue;
    const content = texts[i];
    if (content.length <= perOther) {
      otherSlices.set(i, content);
      used += content.length;
    } else {
      const cut = safeSlice(content, Math.max(1, perOther - 4)) + " ...";
      otherSlices.set(i, cut);
      used += cut.length;
    }
  }
  const hitBudget = Math.max(16, budget - used);
  const hitText = texts[hitIndex];
  const spans = chunkTextWithOffsets(hitText);
  const span = (hit && spans[hit.seq]) || spans[0] || { start: 0, end: hitText.length };
  let excerpt: string;
  if (hitText.length <= hitBudget) {
    excerpt = hitText;
  } else {
    const mid = Math.floor((span.start + span.end) / 2);
    const bodyBudget = Math.max(8, hitBudget - 8);
    let winStart = Math.max(0, mid - Math.floor(bodyBudget / 2));
    let winEnd = Math.min(hitText.length, winStart + bodyBudget);
    if (winEnd === hitText.length) winStart = Math.max(0, winEnd - bodyBudget);
    const [s, e] = safeWindow(hitText, winStart, winEnd);
    excerpt = `${s > 0 ? "... " : ""}${hitText.slice(s, e)}${e < hitText.length ? " ..." : ""}`;
  }
  for (let i = 0; i < turn.length; i++) {
    if (i === hitIndex) out.push({ role: turn[i].role, content: excerpt });
    else if (otherSlices.has(i)) out.push({ role: turn[i].role, content: otherSlices.get(i)! });
  }
  return out;
}

/** One cross-chat episodic search hit returned by `LocalRetriever.searchChats`. */
export interface ChatHistoryHit {
  chatId: string;
  chatTitle: string;
  messageId: string;
  role: string;
  sender?: string | null;
  createdAt: string;
  excerpt: string;
  score: number;
}

const MAX_LAZY_BACKFILL = 500;
const HISTORY_STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "this",
  "that",
  "what",
  "when",
  "where",
  "which",
  "who",
  "whom",
  "why",
  "how",
  "did",
  "does",
  "do",
  "was",
  "were",
  "are",
  "is",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "will",
  "would",
  "should",
  "could",
  "can",
  "may",
  "might",
  "must",
  "not",
  "but",
  "into",
  "onto",
  "about",
  "over",
  "under",
  "then",
  "than",
  "just",
  "only",
  "also",
  "very",
  "more",
  "most",
  "some",
  "any",
  "all",
  "our",
  "your",
  "their",
  "they",
  "them",
  "you",
  "we",
  "me",
  "my",
  "its",
  "his",
  "her",
  "she",
  "him",
  "tell",
  "show",
  "find",
  "search",
  "say",
  "said",
  "talk",
  "talked",
  "discuss",
  "discussed",
  "earlier",
  "before",
  "after",
  "chat",
  "chats",
  "message",
  "messages",
  "decide",
  "decided",
  "agree",
  "agreed",
  "ve",
  "bir",
  "bu",
  "icin",
  "gibi",
  "daha",
  "nasil",
  "neden",
  "hangi",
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

function stripHistoryStopwords(query: string): string {
  const words = query.match(/[\p{L}\p{N}_-]+/gu) || [];
  const filtered = words.filter((w) => {
    const f = foldForMatch(normalizeText(w));
    return f.length >= 2 && !HISTORY_STOP.has(f);
  });
  return filtered.length ? filtered.join(" ") : query;
}

/** Finds the character offset of the best matching query term inside `text` so excerpts center on actual evidence. */
function findMatchOffset(text: string, foldedTerms: readonly string[]): number {
  if (!foldedTerms.length) return -1;
  let bestIdx = -1;
  for (const m of text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)) {
    const raw = m[0];
    const parts =
      foldForMatch(normalizeText(`${raw} ${identifierParts(raw)}`)).match(/[\p{L}\p{N}\p{M}]+/gu) ||
      [];
    for (const part of parts) {
      for (const term of foldedTerms) {
        const prefix = hasPrefixWildcard(term);
        if (prefix ? part.startsWith(term) : part === term) {
          return m.index!;
        }
      }
    }
  }
  return bestIdx;
}

/** Encodes a numeric vector as a compact little-endian Float32 BLOB (~4x smaller and faster to read than JSON text). */
export function encodeVector(vector: readonly number[]): Uint8Array {
  const f32 = Float32Array.from(vector);
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
}

/** Decodes either a binary Float32 BLOB or a legacy JSON text vector. */
export function decodeVector(raw: Uint8Array | string): Float32Array | number[] {
  if (typeof raw === "string") return JSON.parse(raw) as number[];
  if (raw.byteLength % 4 !== 0) return [];
  if (raw.byteOffset % 4 === 0) {
    return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  }
  const aligned = raw.slice();
  return new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4);
}

/** Backend-calibrated minimum cosine floor to suppress off-topic semantic noise. */
export function minCosineForBackend(backend: string, defaultFloor = 0.25): number {
  if (backend.startsWith("macos-natural-language")) return 0.3;
  if (backend === "lexical-fallback") return 0.2;
  return defaultFloor;
}

/**
 * Local, per-chat turn retrieval. All inputs and output stay on this machine.
 * Messages are cut into overlapping pieces. Each piece is indexed for SQLite FTS5 (unicode61, no stop-word list)
 * and embedded; a focus ranks turns with chat-local BM25 and vector cosine similarity, fusing both via Reciprocal Rank Fusion.
 */
export class LocalRetriever {
  declare db: DatabaseSync;
  declare embeddings: Embedder;
  declare maxTurns: number;
  declare maxChars: number;
  declare minVectorScore: number;
  declare fts: boolean;
  constructor(
    db: DatabaseSync,
    {
      embeddings = new LocalEmbeddings(),
      maxTurns = 3,
      maxChars = 6000,
      minVectorScore = 0.25,
    }: {
      embeddings?: Embedder;
      maxTurns?: number;
      maxChars?: number;
      minVectorScore?: number;
    } = {},
  ) {
    this.db = db;
    this.embeddings = embeddings;
    this.maxTurns = maxTurns;
    this.maxChars = maxChars;
    this.minVectorScore = minVectorScore;
    db.exec(
      "CREATE TABLE IF NOT EXISTS chunk_embeddings(message_id TEXT NOT NULL,seq INTEGER NOT NULL,chat_id TEXT NOT NULL,backend TEXT NOT NULL,vector TEXT NOT NULL,PRIMARY KEY(message_id,seq))",
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS chunk_embeddings_chat ON chunk_embeddings(chat_id,backend)",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS retrieval_status(message_id TEXT PRIMARY KEY,chat_id TEXT NOT NULL,version INTEGER NOT NULL,fts_ok INTEGER NOT NULL DEFAULT 0,vec_ok INTEGER NOT NULL DEFAULT 0)",
    );
    db.exec("CREATE INDEX IF NOT EXISTS retrieval_status_chat ON retrieval_status(chat_id)");
    this.fts = hasFts5(db);
    // Without FTS5 the retriever ranks by vectors alone.
    if (this.fts) {
      db.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS retrieval_chunks USING fts5(text,ids,message_id UNINDEXED,chat_id UNINDEXED,seq UNINDEXED,tokenize='${FTS_TOKENIZER}')`,
      );
    }
    try {
      // Remove pieces immediately when a chat is deleted, and prune any orphans left from an earlier build.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chats'").get()) {
        db.exec(
          "CREATE TRIGGER IF NOT EXISTS chunk_embeddings_chat_delete AFTER DELETE ON chats BEGIN DELETE FROM chunk_embeddings WHERE chat_id=OLD.id; END",
        );
        db.exec(
          "CREATE TRIGGER IF NOT EXISTS retrieval_status_chat_delete AFTER DELETE ON chats BEGIN DELETE FROM retrieval_status WHERE chat_id=OLD.id; END",
        );
        if (this.fts) {
          db.exec(
            "CREATE TRIGGER IF NOT EXISTS retrieval_chunks_chat_delete AFTER DELETE ON chats BEGIN DELETE FROM retrieval_chunks WHERE chat_id=OLD.id; END",
          );
          db.exec("DELETE FROM retrieval_chunks WHERE chat_id NOT IN (SELECT id FROM chats)");
        } else {
          // A DB opened on a non-FTS5 SQLite build must not fail chat deletion on an earlier FTS trigger.
          db.exec("DROP TRIGGER IF EXISTS retrieval_chunks_chat_delete");
        }
        db.exec("DELETE FROM chunk_embeddings WHERE chat_id NOT IN (SELECT id FROM chats)");
        db.exec("DELETE FROM retrieval_status WHERE chat_id NOT IN (SELECT id FROM chats)");
      }
    } catch {}
  }
  async index(
    chatId: string,
    messages: RetrievalMessage[],
    options: IndexOptions = {},
  ): Promise<void> {
    await this.#index(chatId, messages, [], options);
  }
  /** Indexes pending FTS synchronously and embeds pending vectors in batches; `extra` texts ride on the last call. */
  async #index(
    chatId: string,
    messages: RetrievalMessage[],
    extra: string[],
    { maxEmbedChunks = Infinity, onlyFts = false }: IndexOptions = {},
  ): Promise<Embedding[]> {
    if (!this.db.isOpen) return [];
    const eligible = messages.filter(
      (m) =>
        m.status === "complete" &&
        ["user", "assistant"].includes(m.role) &&
        Boolean(retrievalText(m)),
    );
    const statusRows = new Map(
      (
        this.db
          .prepare("SELECT message_id,version,fts_ok,vec_ok FROM retrieval_status WHERE chat_id=?")
          .all(chatId) as { message_id: string; version: number; fts_ok: number; vec_ok: number }[]
      ).map((r) => [r.message_id, r]),
    );
    // 1. Synchronous FTS5 indexing for any eligible message missing current-version FTS rows.
    if (this.fts) {
      const ftsPending = eligible.filter((m) => {
        const st = statusRows.get(m.id);
        return !st || st.version !== RETRIEVAL_INDEX_VERSION || !st.fts_ok;
      });
      if (ftsPending.length) this.#storeFts(chatId, ftsPending);
    }
    if (onlyFts || maxEmbedChunks <= 0) {
      return extra.length ? this.#embed(extra) : [];
    }
    // 2. Vector embedding: when budgeted, embed newest pending messages first so the just-finished turn goes first.
    let vecPending = eligible.filter((m) => {
      const st = statusRows.get(m.id);
      return !st || st.version !== RETRIEVAL_INDEX_VERSION || !st.vec_ok;
    });
    if (Number.isFinite(maxEmbedChunks) && vecPending.length) {
      const ordered = [...vecPending].reverse();
      const chosen: RetrievalMessage[] = [];
      let total = 0;
      for (const m of ordered) {
        const count = chunkText(retrievalText(m)).length;
        if (chosen.length && total + count > maxEmbedChunks) break;
        chosen.push(m);
        total += count;
      }
      vecPending = chosen.reverse();
    }
    const groups: { messageId: string; chunks: string[] }[][] = [];
    let size = BATCH_CHUNKS;
    for (const m of vecPending) {
      const chunks = chunkText(retrievalText(m));
      if (size + chunks.length > BATCH_CHUNKS || !groups.length) {
        groups.push([]);
        size = 0;
      }
      groups.at(-1)!.push({ messageId: m.id, chunks });
      size += chunks.length;
    }
    if (!groups.length && extra.length) groups.push([]);
    let queries: Embedding[] = [];
    for (const [index, group] of groups.entries()) {
      const texts = group.flatMap((m) => m.chunks),
        last = index === groups.length - 1;
      const embedded = await this.#embed(last ? [...texts, ...extra] : texts);
      if (last) queries = embedded.slice(texts.length);
      if (!this.db.isOpen) return queries;
      this.#storeVectors(chatId, group, embedded);
    }
    return queries;
  }
  async #embed(texts: string[]): Promise<Embedding[]> {
    if (!texts.length) return [];
    if (this.embeddings.embedMany) {
      const result = await this.embeddings.embedMany(texts);
      if (!Array.isArray(result) || result.length !== texts.length) {
        throw new Error("The embedder returned the wrong number of vectors.");
      }
      return result;
    }
    const result: Embedding[] = [];
    for (const text of texts) result.push(await this.embeddings.embed(text));
    return result;
  }
  #storeFts(chatId: string, messages: RetrievalMessage[]) {
    if (!this.fts || !messages.length || !this.db.isOpen) return;
    const find = this.db.prepare("SELECT version,fts_ok FROM retrieval_status WHERE message_id=?");
    const delFts = this.db.prepare("DELETE FROM retrieval_chunks WHERE message_id=?");
    const putText = this.db.prepare(
      "INSERT INTO retrieval_chunks(text,ids,message_id,chat_id,seq) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM chats WHERE id=?)",
    );
    const upsertStatus = this.db.prepare(
      `INSERT INTO retrieval_status(message_id,chat_id,version,fts_ok,vec_ok)
       SELECT ?,?,?,1,0 WHERE EXISTS (SELECT 1 FROM chats WHERE id=?)
       ON CONFLICT(message_id) DO UPDATE SET
         version=excluded.version, fts_ok=1,
         vec_ok=CASE WHEN retrieval_status.version=excluded.version THEN retrieval_status.vec_ok ELSE 0 END`,
    );
    this.db.exec("BEGIN");
    try {
      for (const m of messages) {
        const st = find.get(m.id) as { version: number; fts_ok: number } | undefined;
        if (st && st.version === RETRIEVAL_INDEX_VERSION && st.fts_ok) continue;
        // Skip the UNINDEXED-column delete scan when the message has never been indexed before.
        if (st) delFts.run(m.id);
        chunkText(retrievalText(m)).forEach((text, seq) => {
          putText.run(
            normalizeText(text),
            normalizeText(identifierParts(text)),
            m.id,
            chatId,
            seq,
            chatId,
          );
        });
        upsertStatus.run(m.id, chatId, RETRIEVAL_INDEX_VERSION, chatId);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  #storeVectors(
    chatId: string,
    group: { messageId: string; chunks: string[] }[],
    embedded: Embedding[],
  ) {
    if (!group.length || !this.db.isOpen) return;
    const find = this.db.prepare("SELECT version,vec_ok FROM retrieval_status WHERE message_id=?");
    const delVec = this.db.prepare("DELETE FROM chunk_embeddings WHERE message_id=?");
    // An embedding can finish after the turn is aborted and its chat deleted.
    const put = this.db.prepare(
      "INSERT OR REPLACE INTO chunk_embeddings(message_id,seq,chat_id,backend,vector) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM chats WHERE id=?)",
    );
    const upsertStatus = this.db.prepare(
      `INSERT INTO retrieval_status(message_id,chat_id,version,fts_ok,vec_ok)
       SELECT ?,?,?,0,1 WHERE EXISTS (SELECT 1 FROM chats WHERE id=?)
       ON CONFLICT(message_id) DO UPDATE SET
         version=excluded.version, vec_ok=1,
         fts_ok=CASE WHEN retrieval_status.version=excluded.version THEN retrieval_status.fts_ok ELSE 0 END`,
    );
    this.db.exec("BEGIN");
    try {
      let offset = 0;
      for (const { messageId, chunks } of group) {
        const st = find.get(messageId) as { version: number; vec_ok: number } | undefined;
        const already = st && st.version === RETRIEVAL_INDEX_VERSION && st.vec_ok;
        const slice = embedded.slice(offset, offset + chunks.length);
        // Never cache a transient helper failure/timeout as final vectors: leave vec_ok=0 so a future pass retries.
        const anyFailed = slice.some((e) => e.failed);
        if (!already && !anyFailed) {
          delVec.run(messageId);
          chunks.forEach((_text, seq) => {
            const e = slice[seq];
            put.run(messageId, seq, chatId, e.backend, encodeVector(e.vector), chatId);
          });
          upsertStatus.run(messageId, chatId, RETRIEVAL_INDEX_VERSION, chatId);
        }
        offset += chunks.length;
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  async retrieve({
    chatId,
    messages,
    focus,
    excludeIds = [],
  }: {
    chatId: string;
    messages: RetrievalMessage[];
    focus: string;
    excludeIds?: string[];
  }): Promise<RetrievalResult> {
    const sections = splitFocus(focus);
    const [q] = await this.#index(chatId, messages, [sections.stripped], {
      maxEmbedChunks: RETRIEVE_EMBED_BUDGET,
    });
    if (!this.db.isOpen) return { backend: q.backend, messages: [] };
    const excluded = new Set(excludeIds);
    const turns: RetrievalMessage[][] = [];
    for (const m of messages) {
      if (!["user", "assistant"].includes(m.role) || m.status !== "complete") continue;
      if (m.role === "user") turns.push([]);
      if (turns.length) turns.at(-1)!.push(m);
    }
    const candidates = turns.filter((turn) => turn.every((m) => !excluded.has(m.id)));
    const turnOf = new Map<string, number>();
    candidates.forEach((turn, i) => turn.forEach((m) => turnOf.set(m.id, i)));
    if (!turnOf.size) return { backend: q.backend, messages: [] };

    const bestFtsChunk = new Map<number, ChunkHit>();
    const ftsTurnList: string[] = [];
    if (this.fts) {
      try {
        const candidateIdsJson = JSON.stringify([...turnOf.keys()]);
        const chunkRows = this.db
          .prepare(
            "SELECT message_id,seq,text,ids FROM retrieval_chunks WHERE chat_id=? AND message_id IN (SELECT value FROM json_each(?))",
          )
          .all(chatId, candidateIdsJson) as {
          message_id: string;
          seq: number;
          text: string;
          ids: string;
        }[];
        const totalChunks = chunkRows.length;
        if (totalChunks) {
          // Compute chat-local term document frequencies and average length exclusively from this chat's candidate chunks.
          const dfMap = new Map<string, number>();
          const chunkTokens = new Map<string, { tokens: string[]; tf: Map<string, number> }>();
          let totalLen = 0;
          for (const row of chunkRows) {
            const combined = `${foldForMatch(row.text)} ${foldForMatch(row.ids)}`;
            const tokens = combined.match(/[\p{L}\p{N}\p{M}]+/gu) || [];
            totalLen += tokens.length;
            const tf = new Map<string, number>();
            for (const tok of tokens) tf.set(tok, (tf.get(tok) || 0) + 1);
            for (const tok of tf.keys()) dfMap.set(tok, (dfMap.get(tok) || 0) + 1);
            chunkTokens.set(`${row.message_id}#${row.seq}`, { tokens, tf });
          }
          const avgDl = totalLen / totalChunks || 1;
          const query = ftsFocusQuery(
            sections.primary,
            sections.secondary,
            (tok) => dfMap.get(foldForMatch(tok)) ?? 0,
            FOCUS_FTS_TERMS,
          );
          if (query) {
            const matched = this.db
              .prepare(
                "SELECT message_id,seq FROM retrieval_chunks WHERE retrieval_chunks MATCH ? AND chat_id=? AND message_id IN (SELECT value FROM json_each(?))",
              )
              .all(query, chatId, candidateIdsJson) as { message_id: string; seq: number }[];
            const queryTerms = (query.match(/"([^"]+)"/g) || []).map((t) =>
              foldForMatch(t.slice(1, -1)),
            );
            const termSpecs = queryTerms.map((term) => {
              const prefix = hasPrefixWildcard(term);
              let df = 0;
              if (!prefix) df = dfMap.get(term) || 0;
              else {
                for (const { tokens } of chunkTokens.values()) {
                  if (tokens.some((t) => t.startsWith(term))) df++;
                }
              }
              const idf = Math.log(1 + (totalChunks - df + 0.5) / (df + 0.5));
              return { term, prefix, idf };
            });
            const k1 = 1.2,
              b = 0.75;
            const scoredChunks = matched
              .map((row) => {
                const key = `${row.message_id}#${row.seq}`;
                const doc = chunkTokens.get(key);
                if (!doc) return { row, score: 0 };
                let score = 0;
                const dl = doc.tokens.length;
                for (const spec of termSpecs) {
                  let count = 0;
                  if (!spec.prefix) count = doc.tf.get(spec.term) || 0;
                  else {
                    for (const [tok, n] of doc.tf) if (tok.startsWith(spec.term)) count += n;
                  }
                  if (count > 0) {
                    score +=
                      (spec.idf * (count * (k1 + 1))) / (count + k1 * (1 - b + (b * dl) / avgDl));
                  }
                }
                return { row, score };
              })
              .sort((a, b) => b.score - a.score);
            for (const { row } of scoredChunks) {
              const turn = turnOf.get(row.message_id);
              if (turn === undefined || bestFtsChunk.has(turn)) continue;
              bestFtsChunk.set(turn, { messageId: row.message_id, seq: Number(row.seq) });
              ftsTurnList.push(String(turn));
              if (ftsTurnList.length >= FTS_TURNS) break;
            }
          }
        }
      } catch {
        // Retrieval is optional: FTS failure falls back to vector ranking.
      }
    }

    const bestVecChunk = new Map<number, ChunkHit>();
    const vecTurnList: string[] = [];
    const minCosine = minCosineForBackend(q.backend, this.minVectorScore);
    const vectors = this.db
      .prepare("SELECT message_id,seq,vector FROM chunk_embeddings WHERE chat_id=? AND backend=?")
      .all(chatId, q.backend) as { message_id: string; seq: number; vector: Uint8Array | string }[];
    const scoredVecs = vectors
      .filter((row) => turnOf.has(row.message_id))
      .map((row) => ({ row, score: cosine(q.vector, decodeVector(row.vector)) }))
      .filter((x) => x.score >= minCosine)
      .sort((a, b) => b.score - a.score);
    for (const { row } of scoredVecs) {
      const turn = turnOf.get(row.message_id)!;
      if (bestVecChunk.has(turn)) continue;
      bestVecChunk.set(turn, { messageId: row.message_id, seq: Number(row.seq) });
      vecTurnList.push(String(turn));
      if (vecTurnList.length >= VECTOR_TURNS) break;
    }

    const fused = rrf([ftsTurnList, vecTurnList]);
    // Transitive recency tie-break: tiny monotonic bonus (< 1e-4, smaller than 1/61 - 1/62 = 2.6e-4) keeps rank order strict.
    const recencyScale = 1e-4 / (candidates.length + 1);
    const ranked = [...fused]
      .map(([turn, score]) => ({ turn: Number(turn), key: score + Number(turn) * recencyScale }))
      .sort((a, b) => b.key - a.key || b.turn - a.turn)
      .map((x) => x.turn);

    let chars = 0;
    const chosen: { turnIndex: number; messages: { role: string; content: string }[] }[] = [];
    const minExcerptRoom = Math.min(400, this.maxChars);
    for (const turnIndex of ranked) {
      if (chosen.length >= this.maxTurns) break;
      const remaining = this.maxChars - chars;
      if (remaining <= 0) break;
      const turn = candidates[turnIndex];
      const turnTexts = turn.map((m) => ({ role: m.role, content: retrievalText(m) }));
      const size = turnTexts.reduce((n, m) => n + m.content.length, 0);
      if (size <= remaining) {
        chosen.push({
          turnIndex,
          messages: turnTexts,
        });
        chars += size;
      } else if (remaining >= minExcerptRoom) {
        const hit = bestFtsChunk.get(turnIndex) ?? bestVecChunk.get(turnIndex);
        const excerpt = excerptTurn(turn, hit, remaining);
        const used = excerpt.reduce((n, m) => n + m.content.length, 0);
        if (used <= remaining) {
          chosen.push({ turnIndex, messages: excerpt });
          chars += used;
        }
      }
    }
    chosen.sort((a, b) => a.turnIndex - b.turnIndex);
    return { backend: q.backend, messages: chosen.flatMap((x) => x.messages) };
  }

  /**
   * Cross-chat episodic search across an explicit caller-scoped list of chat IDs.
   * Lazily FTS-indexes complete user/assistant messages in those chats, then ranks matching messages with FTS5 BM25
   * fused with any already-indexed vector embeddings, returning bounded centered excerpts.
   */
  async searchChats({
    chatIds,
    query,
    limit = 6,
    maxChars = 6000,
  }: {
    chatIds: readonly string[];
    query: string;
    limit?: number;
    maxChars?: number;
  }): Promise<ChatHistoryHit[]> {
    const clean = String(query ?? "").trim();
    if (!this.db.isOpen || !chatIds.length || !clean) return [];
    const scopedIds = [...new Set(chatIds)];
    const chatIdsJson = JSON.stringify(scopedIds);

    // Lazily populate FTS5 rows for the most recent unindexed user/assistant messages in scope (capped per call so
    // the main process never freezes on large histories), including ready attachment text so attachment recall stays intact.
    if (this.fts) {
      try {
        const hasAttachmentsTable = Boolean(
          this.db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='attachments'")
            .get(),
        );
        const pending = this.db
          .prepare(
            `SELECT m.id, m.chat_id, m.role, m.content, m.status
             FROM messages m
             LEFT JOIN retrieval_status s ON s.message_id = m.id
             WHERE m.chat_id IN (SELECT value FROM json_each(?))
               AND m.role IN ('user', 'assistant')
               AND m.status = 'complete'
               AND length(trim(coalesce(m.content, ''))) > 0
               AND (s.message_id IS NULL OR s.version <> ? OR s.fts_ok = 0)
             ORDER BY m.rowid DESC
             LIMIT ?`,
          )
          .all(chatIdsJson, RETRIEVAL_INDEX_VERSION, MAX_LAZY_BACKFILL) as {
          id: string;
          chat_id: string;
          role: string;
          content: string;
          status: string;
        }[];
        if (pending.length) {
          const attByMsg = new Map<string, RetrievalAttachment[]>();
          const skipIds = new Set<string>();
          if (hasAttachmentsTable) {
            const attRows = this.db
              .prepare(
                `SELECT id, message_id, kind, filename, extracted_text, status
                 FROM attachments
                 WHERE message_id IN (SELECT value FROM json_each(?))`,
              )
              .all(JSON.stringify(pending.map((p) => p.id))) as {
              id: string;
              message_id: string;
              kind: string | null;
              filename: string;
              extracted_text: string | null;
              status: string;
            }[];
            for (const a of attRows) {
              if (a.status !== "ready") {
                skipIds.add(a.message_id);
                continue;
              }
              const list = attByMsg.get(a.message_id) ?? [];
              list.push({
                id: a.id,
                kind: a.kind ?? undefined,
                filename: a.filename,
                extractedText: a.extracted_text,
              });
              attByMsg.set(a.message_id, list);
            }
          }
          const byChat = new Map<string, RetrievalMessage[]>();
          for (const row of pending) {
            if (skipIds.has(row.id)) continue;
            const list = byChat.get(row.chat_id) ?? [];
            const attachments = attByMsg.get(row.id);
            list.push({
              id: row.id,
              role: row.role,
              content: row.content,
              status: row.status,
              ...(attachments?.length ? { attachments } : {}),
            });
            byChat.set(row.chat_id, list);
          }
          for (const [cid, msgs] of byChat) this.#storeFts(cid, msgs);
        }
      } catch {
        // Proceed with already-indexed chunks if lazy backfill fails.
      }
    }

    const cleanedQuery = stripHistoryStopwords(clean);
    const match = ftsQuery(cleanedQuery, 32);
    const foldedQueryTerms = match
      ? (match.match(/"([^"]+)"/g) || []).map((t) => foldForMatch(t.slice(1, -1)))
      : [];
    const bestChunkByMsg = new Map<string, { seq: number; score: number }>();
    const ftsOrder: string[] = [];

    if (this.fts && match) {
      try {
        const rows = this.db
          .prepare(
            `SELECT message_id, seq, bm25(retrieval_chunks, 2.0, 1.5) AS rank
             FROM retrieval_chunks
             WHERE retrieval_chunks MATCH ?
               AND chat_id IN (SELECT value FROM json_each(?))
             ORDER BY rank ASC
             LIMIT ?`,
          )
          .all(match, chatIdsJson, Math.max(limit * 8, 40)) as {
          message_id: string;
          seq: number;
          rank: number;
        }[];
        for (const r of rows) {
          const score = Math.max(0.001, -Number(r.rank));
          if (!bestChunkByMsg.has(r.message_id)) {
            bestChunkByMsg.set(r.message_id, { seq: Number(r.seq), score });
            ftsOrder.push(r.message_id);
          }
        }
      } catch {
        // Fall through to vector/fallback search.
      }
    } else if (!this.fts && match) {
      const terms = foldedQueryTerms;
      if (terms.length) {
        const rows = this.db
          .prepare(
            `SELECT id, content FROM messages
             WHERE chat_id IN (SELECT value FROM json_each(?))
               AND role IN ('user', 'assistant') AND status = 'complete'`,
          )
          .all(chatIdsJson) as { id: string; content: string }[];
        const scored: { id: string; score: number }[] = [];
        for (const row of rows) {
          const folded = foldForMatch(normalizeText(row.content));
          const hits = terms.reduce((n, term) => n + (folded.includes(term) ? 1 : 0), 0);
          if (hits > 0) scored.push({ id: row.id, score: hits / terms.length });
        }
        scored.sort((a, b) => b.score - a.score);
        for (const item of scored.slice(0, Math.max(limit * 4, 24))) {
          bestChunkByMsg.set(item.id, { seq: 0, score: item.score });
          ftsOrder.push(item.id);
        }
      }
    }

    // Fuse with existing chunk embeddings in scope when available.
    const vecOrder: string[] = [];
    const vecChunkByMsg = new Map<string, { seq: number; score: number }>();
    try {
      const hasVecs = this.db
        .prepare(
          "SELECT 1 FROM chunk_embeddings WHERE chat_id IN (SELECT value FROM json_each(?)) LIMIT 1",
        )
        .get(chatIdsJson);
      if (hasVecs) {
        const [q] = await this.#embed([clean]);
        if (q && this.db.isOpen) {
          const floor = minCosineForBackend(q.backend, this.minVectorScore);
          const vecRows = this.db
            .prepare(
              `SELECT message_id, seq, vector FROM chunk_embeddings
               WHERE chat_id IN (SELECT value FROM json_each(?)) AND backend = ?`,
            )
            .all(chatIdsJson, q.backend) as {
            message_id: string;
            seq: number;
            vector: Uint8Array | string;
          }[];
          const scored = vecRows
            .map((r) => ({ r, score: cosine(q.vector, decodeVector(r.vector)) }))
            .filter((x) => x.score >= floor)
            .sort((a, b) => b.score - a.score);
          for (const { r, score } of scored) {
            if (!vecChunkByMsg.has(r.message_id)) {
              vecChunkByMsg.set(r.message_id, { seq: Number(r.seq), score });
              vecOrder.push(r.message_id);
              if (vecOrder.length >= Math.max(limit * 6, 30)) break;
            }
          }
        }
      }
    } catch {
      // Optional semantic boost; keep FTS results.
    }

    const fused = rrf([ftsOrder, vecOrder]);
    if (!fused.size) return [];

    const candidateIds = [...fused.keys()];
    const hasSenderCol = (
      this.db.prepare("PRAGMA table_info(messages)").all() as { name: string }[]
    ).some((c) => c.name === "sender");
    const metaRows = this.db
      .prepare(
        `SELECT m.id, m.chat_id, m.role, ${hasSenderCol ? "m.sender" : "NULL AS sender"}, m.content, m.created_at, coalesce(c.title, '') AS title
         FROM messages m
         JOIN chats c ON c.id = m.chat_id
         WHERE m.id IN (SELECT value FROM json_each(?))
           AND m.role IN ('user', 'assistant') AND m.status = 'complete'`,
      )
      .all(JSON.stringify(candidateIds)) as {
      id: string;
      chat_id: string;
      role: string;
      sender: string | null;
      content: string;
      created_at: string;
      title: string;
    }[];
    const metaById = new Map(metaRows.map((r) => [r.id, r]));

    // Strictly transitive sort: quantize RRF score to 1e-4 buckets, then newer created_at, then message ID.
    const ranked = [...fused.entries()]
      .filter(([id]) => metaById.has(id))
      .sort((a, b) => {
        const qa = Math.round(a[1] * 10_000),
          qb = Math.round(b[1] * 10_000);
        if (qb !== qa) return qb - qa;
        const cmpDate = String(metaById.get(b[0])?.created_at ?? "").localeCompare(
          String(metaById.get(a[0])?.created_at ?? ""),
        );
        return cmpDate || b[0].localeCompare(a[0]);
      });

    const perHitBudget = Math.max(
      240,
      Math.floor(maxChars / Math.max(1, Math.min(limit, ranked.length))),
    );
    const hits: ChatHistoryHit[] = [];
    let usedChars = 0;
    for (const [messageId, score] of ranked) {
      if (hits.length >= limit) break;
      const meta = metaById.get(messageId)!;
      const remaining = maxChars - usedChars;
      if (remaining < 80) break;
      const budget = Math.min(perHitBudget, remaining);
      const chunkHit = bestChunkByMsg.get(messageId) ?? vecChunkByMsg.get(messageId);
      const text = String(meta.content ?? "").trim();
      let excerpt: string;
      if (text.length <= budget) {
        excerpt = text;
      } else {
        const spans = chunkTextWithOffsets(text);
        const span = (chunkHit && spans[chunkHit.seq]) ||
          spans[0] || { start: 0, end: text.length };
        // Center on the actual matched term within the hit chunk (falling back to whole text, then chunk midpoint).
        const inChunkOffset = findMatchOffset(text.slice(span.start, span.end), foldedQueryTerms);
        const anchor =
          inChunkOffset >= 0
            ? span.start + inChunkOffset
            : (() => {
                const anywhere = findMatchOffset(text, foldedQueryTerms);
                return anywhere >= 0 ? anywhere : Math.floor((span.start + span.end) / 2);
              })();
        const bodyBudget = Math.max(40, budget - 8);
        let winStart = Math.max(0, anchor - Math.floor(bodyBudget / 3));
        let winEnd = Math.min(text.length, winStart + bodyBudget);
        if (winEnd === text.length) winStart = Math.max(0, winEnd - bodyBudget);
        const [s, e] = safeWindow(text, winStart, winEnd);
        excerpt = `${s > 0 ? "... " : ""}${text.slice(s, e)}${e < text.length ? " ..." : ""}`;
      }
      hits.push({
        chatId: meta.chat_id,
        chatTitle: meta.title || "Untitled chat",
        messageId,
        role: meta.role,
        sender: meta.sender ?? null,
        createdAt: meta.created_at ?? "",
        excerpt,
        score: +score.toFixed(5),
      });
      usedChars += excerpt.length;
    }
    return hits;
  }
}
