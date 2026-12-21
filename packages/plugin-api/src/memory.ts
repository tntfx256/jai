/**
 * The memory slot's contract: what the engine shares with tools, retrieval, and out-of-process
 * memory plugins. All slot methods accept synchronous or Promise returns so both in-process
 * (mobile WASM SQLite, tests) and out-of-process (`packages/plugin-host`) memory plugins conform.
 */
import type { DatabaseSync } from "node:sqlite";
import type { LearnedMemoryInput, MemorySearchScorer, RecallScorer } from "./recall.ts";

export const PERSONAL_STORE = "personal";
export const REFLECTION_ATTEMPTS = 3;

export type LearnedStoreFaults = {
  beforeRename?: (path: string) => void;
};

/** What an in-process SQLite memory implementation is built from. */
export type MemoryEnv = {
  db: DatabaseSync;
  root: string | null;
  faults?: LearnedStoreFaults;
  embedder?: Embedder;
};

export type MemoryFactory = (env: MemoryEnv) => MemorySlot;

export const memoryTag = (m: Pick<MemorySlot, "id" | "version">) => `${m.id}@${m.version}`;

/** Core built-in no-op MemorySlot used when no Memory plugin is installed (ADR 0001 D23). */
export const NONE_MEMORY: MemorySlot = Object.freeze({
  id: "none",
  version: 1,
  capabilities: Object.freeze({ write: false, reflect: false, handWritten: false }),
  snapshot: null,
  repair: () => {},
  recallInputs: () => [],
  recall: () => [],
  selectLessons: () => [],
  lessonBlock: () => ({ text: "", lessons: [] }),
  write: () => ({ content: "No memory plugin is installed.", isError: true }),
  reflectionPrompt: () => [],
  parseReflection: () => ({ verdicts: [], ops: [] }),
  reflectionLessons: () => [],
  applyReflection: () => false,
  verify: () => ({ storeId: null, changed: false }),
  renderLessons: () => {},
});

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

export interface MemoryCapabilities {
  write: boolean;
  reflect: boolean;
  handWritten: boolean;
}

export interface MemoryShown {
  id: string;
  name: string;
  rev: number;
}

export interface SelectedMemoryLesson extends MemoryShown {
  text: string;
  helpful: number;
  harmful: number;
  explore: boolean;
}

export interface MemoryReflectionSignalContext {
  outcome: string;
  shown: readonly MemoryShown[];
  trace: readonly { name: string; status: string; result: string }[];
  hadOutputLimit?: boolean;
  hadDoomLoop?: boolean;
}

export interface MemoryReflectionInput {
  brief?: string | null;
  acceptance?: string | null;
  outcome: string;
  evidence: string;
  reply: string;
  trace: { label: string; name: string; status: string; args: string; result: string }[];
  lessons: (MemoryShown & { text: string; proposals: string[] })[];
  existingPlaybook?: (MemoryShown & { text: string })[];
}

export interface MemoryReflectionRow {
  turn_id: string;
  store_id: string;
  outcome: string;
  evidence: string;
  outcome_source: string;
  shown: string;
}

export interface MemoryReflectionMessage {
  role: "system" | "user";
  content: string;
  instructions?: boolean;
}

export interface MemoryParsedReflection {
  verdicts: unknown[];
  ops: unknown[];
}

export interface MemoryApplyReflectionOptions {
  labels: string[];
  reply: string;
  promptedOutcome?: string;
  proposalIds: string[];
  editableLessons?: readonly MemoryShown[];
  /** In-process callback; out-of-process plugins return `dropped` on MemoryApplyReflectionResult instead. */
  onDrop?: (text: string) => void;
}

export interface MemoryApplyReflectionResult {
  changed: boolean;
  dropped?: readonly string[];
}

export interface MemoryWriteContext {
  /** Stable Core-generated operation ID for an out-of-process mutation. */
  operationId?: string;
  storeId: string;
  turnId: string | null;
  /** Hand-written memories in scope: they own their names, and count in the near-match check. */
  handWritten: { name: string; source: string; text: string }[];
  /**
   * Records the tool call's short history record inside an in-process SQLite transaction.
   * Out-of-process memory plugins omit calling this and instead return `record` on `MemoryWriteResult`.
   */
  receipt?(record: string): string;
}

export interface MemoryWriteResult {
  content: string;
  isError?: boolean;
  record?: string;
  /** Post-commit render error for out-of-process plugins (replaces the in-process `after` closure). */
  renderError?: string;
  /** In-process post-commit hook (used only by in-DB adapters). */
  after?: () => { renderError?: string };
}

export interface MemoryStoredEntry {
  id: string;
  rev: number;
  kind: "memory" | "lesson";
  name: string;
  text: string;
  reach: "recall" | "off";
  revisedAt?: string;
}

/** Scoped host services provided to an out-of-process memory plugin (decoupled from Core's `jai.sqlite`). */
export type MemoryMutationStatus =
  | { state: "absent" | "unknown" }
  | { state: "committed"; value: unknown };
export const memoryReflectionOperationId = (turnId: string) => `reflection:${turnId}`;

export interface MemoryHostServices {
  /** Plugin-owned data directory under `<userData>/plugins-data/<id>/`. */
  pluginDataRoot: string;
  embedder?: Embedder;
  /** Optional scoped `<data>/knowledge` file I/O for rendered read-only memory/lesson files. */
  knowledge?: {
    read(relativePath: string): Promise<string | null>;
    write(relativePath: string, text: string): Promise<void>;
    remove(relativePath: string): Promise<void>;
    list(relativeDir?: string): Promise<string[]>;
  };
}

/**
 * Full async, closure-free contract for the Memory slot.
 * Every method supports both synchronous (in-process/mobile) and Promise (out-of-process RPC) returns.
 */
export interface MemorySlot {
  readonly id: string;
  readonly version: number;
  readonly capabilities: MemoryCapabilities;
  readonly snapshot: "learned-tables" | null;
  readonly includeTimestamps?: boolean;
  readonly stableMemoryTools?: boolean;
  readonly stableMemoryPrefix?: boolean;
  /** Resolve a previous remote operation without replaying its mutation. */
  operationStatus?(operationId: string): Promise<MemoryMutationStatus>;
  repair(storeId?: string): void | Promise<void>;
  recallInputs(storeId: string): LearnedMemoryInput[] | Promise<LearnedMemoryInput[]>;
  recall: RecallScorer;
  searchMemory?: MemorySearchScorer;
  selectLessons(
    storeId: string,
    focus: string,
  ): SelectedMemoryLesson[] | Promise<SelectedMemoryLesson[]>;
  lessonBlock(
    lessons: SelectedMemoryLesson[],
  ): { text: string; lessons: MemoryShown[] } | Promise<{ text: string; lessons: MemoryShown[] }>;
  write(
    request: MemoryWriteRequest,
    ctx: MemoryWriteContext,
  ): MemoryWriteResult | Promise<MemoryWriteResult>;
  list?(
    storeId: string,
    opts?: { kind?: "memory" | "lesson" },
  ): MemoryStoredEntry[] | Promise<MemoryStoredEntry[]>;
  remove?(storeId: string, id: string): boolean | Promise<boolean>;
  shouldReflect?(ctx: MemoryReflectionSignalContext): boolean | Promise<boolean>;
  reflectionCandidates?(
    storeId: string,
    focus: string,
    excludeIds: readonly string[],
  ): (MemoryShown & { text: string })[] | Promise<(MemoryShown & { text: string })[]>;
  reflectionPrompt(
    input: MemoryReflectionInput,
  ): MemoryReflectionMessage[] | Promise<MemoryReflectionMessage[]>;
  curatePrompt?(
    diagnosis: string,
    input: MemoryReflectionInput,
  ): MemoryReflectionMessage[] | Promise<MemoryReflectionMessage[]>;
  parseReflection(raw: string): MemoryParsedReflection | Promise<MemoryParsedReflection>;
  reflectionLessons(
    shown: MemoryShown[],
    storeId?: string,
  ):
    | (MemoryShown & { text: string; proposals: string[]; proposalIds: string[] })[]
    | Promise<(MemoryShown & { text: string; proposals: string[]; proposalIds: string[] })[]>;
  applyReflection(
    row: MemoryReflectionRow,
    output: MemoryParsedReflection,
    opts: MemoryApplyReflectionOptions,
  ): boolean | MemoryApplyReflectionResult | Promise<boolean | MemoryApplyReflectionResult>;
  verify(
    turnId: string,
    outcome: string,
    source: "verified" | "user",
    operationId?: string,
  ):
    | { storeId: string | null; changed: boolean }
    | Promise<{ storeId: string | null; changed: boolean }>;
  renderLessons(storeId: string): void | Promise<void>;
}
