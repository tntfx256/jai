/**
 * One reply of a model, as JAI drives it: the session and round types, and the errors JAI knows by their class. A session knows its
 * service's wire format. The loop around it (the tools, the budgets, the rounds) is JAI's.
 *
 * Needed: `send`, `results` and `close` when there is something to clean up, plus `size`. Optional: `beforeCall`, `maskObservations`,
 * `maskableChars`, `media`, `mediaPolicy`, `steer` and `commitContinuation`.
 */
import type {
  ImagePart,
  MaskObservationsResult,
  OutputLimitContinuation,
  SessionMediaPolicy,
  SpillMeta,
  ToolCall,
  Usage,
  WireEvent,
} from "./contracts.ts";

/** A provider explicitly stopped generation at its output cap, with an optional staged continuation. */
export class OutputLimitError extends Error {
  readonly code = "OUTPUT_LIMIT";
  readonly usage?: Usage;
  /** includesText asserts that the staged continuation contains all text emitted by the capped response, exactly as emitted. */
  readonly continuation?: OutputLimitContinuation;
  constructor(message: string, usage?: Usage, continuation?: OutputLimitContinuation) {
    super(message);
    this.usage = usage;
    this.continuation = continuation;
    this.name = "OutputLimitError";
  }
}

export class ContextExhaustedError extends Error {
  /** The request's size as the budget counted it, in tokens (four characters each, or the provider's count). */
  requestTokens?: number;
  /** Refused before the reply's first request went out: nothing was sent and no tool ran. */
  beforeAnyWork?: boolean;
  constructor(requestTokens?: number) {
    super(
      "This reply needs more context than the model can hold. Start a new chat or ask for a narrower step.",
    );
    this.name = "ContextExhaustedError";
    if (requestTokens !== undefined) this.requestTokens = requestTokens;
  }
}

/** The one instruction a bridge appends to the not-yet-sent message of the last request when the context budget is used. */
export const CHECKPOINT_PROMPT =
  'JAI: the context budget for this turn is used, so no more tool calls are possible. Do not call tools. Write a checkpoint: what you did so far, what is established (with the evidence you have), and the single next step. Start it with "Checkpoint:". A new turn continues from it.';
/** A tool call as a session read it from the stream. `invalid` is set when its arguments could not be read: the loop answers it with that text. */
export interface RoundCall extends ToolCall {
  invalid?: string;
}

/** What one request produced: the calls the model asked for (none when it wrote its final answer) and what the provider counted. */
export interface RoundOutcome {
  calls: RoundCall[];
  /** Characters of the assistant content the session appended to its request for the next round. */
  chars: number;
  usage?: Usage;
  /** UTF-8 bytes of the serialized JSON wire payload sent in this request, if reported here instead of onRequest. */
  requestBytes?: number;
  /** Tokens cleared server-side on this request (e.g. Anthropic context_management). */
  clearedTokens?: number;
  /** True when the provider applied server-side context edits on this request. */
  contextCleared?: boolean;
}

export interface RoundResult {
  call: RoundCall;
  content: string;
  isError: boolean;
  spill?: SpillMeta;
  /** Set when the result came from a tool defined with `retain` and succeeded: proactive masking keeps it. */
  retain?: true;
  /** The pictures of the result that fit the turn's context and the request. */
  images?: readonly ImagePart[];
}

/** What a masking pass may touch. */
export interface MaskOptions {
  /** Leave retained results as they are, and count none of their characters as reclaimable. Proactive masking and the first emergency pass set it. */
  keepRetained?: boolean;
}

export interface SendOptions {
  /** The last request of the reply: the session forbids tool calls in it. */
  final: boolean;
  signal?: AbortSignal;
  /** Visible text of the answer, as it streams. */
  onText(text: string): void;
  /** The session calls this with the size in characters of each body it puts on the wire, as serialized, and optionally UTF-8 wire bytes. */
  onRequest?(chars: number, bytes?: number): void;
  /** The turn's log, stamped with this round (RunRequest.trace); absent while nothing records. */
  trace?: (event: WireEvent) => void;
}

/**
 * One reply in a provider's wire format. The session keeps the request body, and never changes what it already sent:
 * send() appends the assistant content of a tool round only after its stream completed, results() appends the tool results.
 */
export interface ModelSession {
  /** Size in characters of the request as first built. */
  readonly size: number;
  readonly contextWindow?: number;
  /** Sends the request as it stands and reads one streamed answer. Throws when the answer is incomplete or breaks the protocol. */
  send(options: SendOptions): Promise<RoundOutcome>;
  /** Runs before each tool call is dispatched; a session throws here when its account changed, so later calls of the batch do not run. */
  beforeCall?(call: RoundCall): Promise<void>;
  /** Appends the results of the last round's calls, in call order, and the checkpoint instruction when the turn must end. */
  results(results: RoundResult[], options: { checkpoint: boolean }): void | Promise<void>;
  /**
   * Optional client-side observation masking: replaces tool results older than the most recent
   * `keepPreviousRounds` rounds already recorded in the session with compact stubs (preserving tool name,
   * call ID, and spill path if spilled) without mutating signed thinking blocks or encrypted reasoning items.
   * Returns the number of characters reclaimed (or `{ reclaimed, mediaUnits, mediaBytes }` for cross-process sessions).
   * With `keepRetained`, results that carry `retain` stay as they are.
   */
  maskObservations?(
    keepPreviousRounds: number,
    options?: MaskOptions,
  ): MaskObservationsResult | Promise<MaskObservationsResult>;
  /**
   * Optional read-only estimate of how many characters `maskObservations(keepPreviousRounds)` would reclaim right now.
   * Enables Tier-1 proactive batch masking once stale tool outputs accumulate past `proactiveMaskMinChars` without
   * mutating the prefix on every round. With `keepRetained`, the characters of retained results are not counted.
   */
  maskableChars?(keepPreviousRounds: number, options?: MaskOptions): number | Promise<number>;
  /**
   * What a session that takes pictures in tool results says of them; without it (or `mediaPolicy`) the loop sends none.
   * `maskObservations` takes old pictures out with their results and lowers `units` and `bytes`, and still returns text
   * characters only; `maskableChars` counts the units it could free.
   */
  readonly media?: {
    /** Estimated tokens of one picture on this route. */
    tokens(image: ImagePart): number;
    /** Base64 characters the request holds now, the user's attachments included. */
    readonly bytes: number;
    /** Estimated tokens times four of the tool pictures the request holds now. */
    readonly units: number;
  };
  /** Declarative media admission state for cross-process sessions that cannot expose a sync `media.tokens` closure. */
  readonly mediaPolicy?: SessionMediaPolicy;
  /** Commits a staged output-limit continuation when `OutputLimitError.continuation.commit` is omitted across IPC. */
  commitContinuation?(): void | Promise<void>;
  /**
   * Optional mid-turn steering: appends user or harness steering messages after the latest tool results
   * while preserving provider turn alternation and prefix-cache invariants. Returns serialized characters added.
   */
  steer?(messages: string[]): number | void | Promise<number | void>;
  /** Optional session teardown (e.g. closing CLI child processes, MCP servers, or temp folders); always awaited in `finally`. */
  close?(): void | Promise<void>;
}

/** How often a request that failed for a transient reason is sent again, and how long to wait before each new attempt. */
export interface RetryOptions {
  attempts?: number;
  delayMs?: (attempt: number) => number;
}
