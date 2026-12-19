/** What the memory slot shares with the engine's tools and retrieval. */

/** memory_write's request, as its contract parses it. */
export interface MemoryWriteRequest {
  op: "add" | "update" | "delete";
  name?: string;
  text?: string;
  reason: string;
  confirm_distinct_from?: string[];
}

/** A text's vector, and the backend that made it; vectors from different backends are never compared. */
export interface Embedding {
  backend: string;
  vector: number[];
  /** Set when a local helper call failed transiently, so the retriever retries on a later pass instead of caching the fallback. */
  failed?: boolean;
}

/** Turns text into vectors. embedMany turns several texts in one call (one helper process, not one per text) and is optional. */
export interface Embedder {
  embed(text: string): Promise<Embedding> | Embedding;
  embedMany?(texts: string[]): Promise<Embedding[]> | Embedding[];
}
