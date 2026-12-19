/**
 * The context slot's contract: what the core asks the chosen context manager, so that it never asks which one it is. Each choice
 * (Settings > Plugins) is one of these; the implementations are the context plugin's.
 */

/** What a turn's route says about where the limits are. */
export interface ContextRoute {
  contextWindow?: number;
  provider?: string;
}

/**
 * A choice's own limits for one reply, in tokens, carried on the request to the tool loop (rounds.ts). It is used in this process
 * only: it holds a function.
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
  budget(route: ContextRoute): ContextReplyBudget | null;
  /** A stored result as this choice shows it again. A choice with its own `resultChars` finds it already cut to that. */
  shapeResult(text: string, spillPath: () => string | undefined): string;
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
}
