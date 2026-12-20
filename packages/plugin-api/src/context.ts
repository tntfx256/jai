/**
 * The context slot's contract: what the core asks the chosen context manager, so that it never asks which one it is. Each choice
 * (Settings > Plugins) is one of these; the implementations are the context plugin's.
 */

/** What a turn's route says about where the limits are. */
export interface ContextRoute {
  contextWindow?: number;
  provider?: string;
}

/** Serializable tool-result item for batched cross-process result shaping. */
export interface ShapeResultItem {
  text: string;
  spillPath?: string | null;
}

/**
 * Host reverse RPCs given to a Context plugin's `prepare()` (ADR 0001 D7/D8):
 * `ModelCompactor` stays inside the context plugin while Core owns model dispatch, `LocalRetriever`,
 * and persisted tool-call / attachment lookups.
 */
export interface ContextPrepareHost {
  modelCall?(request: {
    messages: { role: "system" | "user" | "assistant"; content: string; instructions?: boolean }[];
    purpose: "compaction";
  }): Promise<string>;
  retrieve?(request: {
    chatId: string;
    messages: unknown[];
    focus: string;
    excludeIds?: string[];
  }): Promise<unknown>;
  loadToolCalls?(messageIds: readonly string[]): Promise<unknown[]>;
  loadAttachmentText(ids: readonly string[]): Promise<Record<string, string>>;
}

/**
 * A choice's own limits for one reply, in tokens, carried on the request to the tool loop (rounds.ts).
 * Cross-process plugins supply `shapeResults` (batched async) in addition to or instead of sync `shapeResult`.
 */
export interface ContextReplyBudget {
  /** Where the reply ends in a checkpoint. */
  soft: number;
  /** What no request may pass; Infinity when the window is unknown. */
  hard: number;
  /** False: earlier results are not hidden inside a reply, except as the last resort before the final request. */
  maskInTurn: boolean;
  /** The longest tool result kept whole; the core's own limit when absent. */
  resultChars?: number;
  /** A tool result as this choice records it on arrival. Pure; `spillPath` is called only when the choice needs the file. */
  shapeResult(text: string, spillPath: () => string | undefined): string;
  /** Optional batched async shaper for out-of-process context plugins (one RPC per tool round instead of N). */
  shapeResults?(items: readonly ShapeResultItem[]): Promise<readonly string[]>;
}

export interface ContextSlot<Manager = unknown> {
  id: string;
  version: number;
  /** What Settings shows. */
  label: string;
  /** A sentence or two on what it does, under the row. */
  hint: string;
  /** The longest tool result kept whole, on every route; the core's own limit when absent. */
  resultChars?: number;
  /** The limits of a reply on this route, or null for the core's own (its budget, its masking, results as they come). */
  budget(route: ContextRoute): ContextReplyBudget | null | Promise<ContextReplyBudget | null>;
  /** A stored result as this choice shows it again. A choice with its own `resultChars` finds it already cut to that. */
  shapeResult(text: string, spillPath: () => string | undefined): string;
  /** Optional batched async shaper for stored tool history in out-of-process context plugins. */
  shapeResults?(items: readonly ShapeResultItem[]): Promise<readonly string[]>;
  /** What later turns keep of a reply's tool calls. */
  records: {
    /** The share of the window one reply's record may take; Infinity keeps every call. */
    share: number;
    /** Whether a read whose text is not stored keeps the label stored in its place. */
    keepLabels: boolean;
  };
  /** Whether a first request refused for its size is measured, folded and tried once more. */
  retriesRefused: boolean;
  createManager(): Manager;
  /** Optional cross-process async prepare RPC replacing in-process `createManager()`. */
  prepare?(chatId: string, request: unknown, host: ContextPrepareHost): Promise<unknown>;
  /** Releases per-chat in-memory state (circuit breakers, caps) when a chat is deleted or evicted. */
  dropChat?(chatId: string): void | Promise<void>;
}
