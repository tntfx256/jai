/** The retrieval shapes a context choice is handed. */

export type RetrievalAttachment = {
  id?: string;
  kind?: string;
  filename: string;
  extractedText?: string | null;
};

/** A message as the retriever reads it. */
export type RetrievalMessage = {
  id: string;
  role: string;
  content: string;
  status?: string;
  attachments?: readonly RetrievalAttachment[];
};

/** The earlier messages recalled for a focus, and the backend whose vectors ranked them. */
export interface RetrievalResult {
  backend: string;
  messages: { id?: string; role: string; content: string }[];
}

export interface IndexOptions {
  /** Maximum pending chunks to vector-embed in this call (newest messages first). Defaults to unlimited. */
  maxEmbedChunks?: number;
  /** When true, only update the synchronous FTS5 text index and skip vector embeddings. */
  onlyFts?: boolean;
}
