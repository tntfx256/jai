/**
 * The tool loop of one reply, written once for every provider. An adapter opens a ModelSession, which knows its wire format: how to
 * send the request as it stands and read one streamed answer, and how to append tool results. runRounds owns everything else:
 * the rounds, the tool and context budgets, bounding each result once, the checkpoint and the last request that forbids calls.
 */
import type {
  ImagePart,
  MaskObservationsResult,
  OutputLimitContinuation,
  RunRequest,
  SessionMediaPolicy,
  SpillMeta,
  ToolCall,
  ToolHost,
  ToolResult,
  Usage,
  WireEvent,
} from "@jai/plugin-api/contracts";
import type { ContextReplyBudget } from "@jai/plugin-api/context";
import { softBudgetTokens } from "@jai/plugin-api/budget";
import { estimateMediaTokens } from "@jai/plugin-api/media";
import {
  CHECKPOINT_PROMPT,
  ContextExhaustedError,
  OutputLimitError,
  type MaskOptions,
  type ModelSession,
  type RetryOptions,
  type RoundCall,
  type RoundOutcome,
  type RoundResult,
  type SendOptions,
} from "@jai/plugin-api/model-session";

// The session contract and its errors belong to the plugin API, so a plugin and the engine share one copy.
export { CHECKPOINT_PROMPT, ContextExhaustedError, OutputLimitError };
export type {
  MaskOptions,
  ModelSession,
  RetryOptions,
  RoundCall,
  RoundOutcome,
  RoundResult,
  SendOptions,
};

const OUTPUT_LIMIT_STEER =
  "JAI: The last response hit the output limit. No tools from it ran. Continue with one short tool call. If writing a file, append or patch at most 8 lines in this call and continue in later calls. Split any long line across calls. Avoid rewriting the whole file or explaining the plan.";
const OUTPUT_LIMIT_GENERIC_STEER =
  "JAI: The last response hit the output limit. No tools from it ran. Continue with one short action, splitting oversized arguments into smaller steps supported by the available tools.";
const OUTPUT_LIMIT_FINAL_STEER =
  "JAI: The last response reached its output limit; none of its tools ran. Resume from completed results and give a brief final answer or checkpoint.";

export interface ToolBudget {
  /** True once the engine refused a call or a backstop was reached. */
  readonly spent: boolean;
  endRound(): void;
  /** Counts a call that was answered without running, such as one whose arguments could not be read: it still uses the backstop. */
  countRefused(): void;
  call(call: ToolCall, signal?: AbortSignal): Promise<ToolResult>;
}

export type SpillResult = SpillMeta;

export type SpillFn = (name: string, text: string, callId?: string) => SpillMeta | null;

export interface ContextBudgetOptions {
  trigger?: number;
  maxTokens?: number;
  fallbackWindow?: number;
  hardShare?: number;
  reserve?: number;
  spill?: SpillFn;
  /**
   * The context choice's reply limits, in tokens, and its rule for a result as it arrives. Absent: the soft and hard limits above and
   * `maxResultChars`.
   */
  choice?: ContextReplyBudget;
}

export interface ContextBatch {
  size: number;
  remaining: number;
  callId?: string;
  spill?: SpillMeta;
  onSpill?: (meta: SpillMeta) => void;
  /** Already-shaped text from batched `contextBudget.shapeResults()`; `whole` still carries the unshaped output for spilling. */
  preShapedText?: string;
}

export interface ContextBudget {
  soft: number;
  hard: number;
  /** The running size in budget units: characters at four per token, so soft and hard compare directly. Calibration makes it follow the provider's count. */
  readonly size: number;
  /** Characters accumulated so far (the base, assistant output and bounded results), whatever calibration did to the estimate. */
  readonly chars: number;
  /** Characters per token the budget now assumes for appended tool results: 4 until density is learned, then between 1 and 4. */
  readonly charsPerToken: number;
  readonly exhausted: boolean;
  note(chars: number): void;
  /**
   * Feeds back what the provider counted for the request just answered (`inputTokens` and optional `outputTokens`). Non-finite,
   * non-positive, below-earlier-count, or above-window counts are ignored, keeping the existing estimate and learned density (or
   * four characters per token before any calibration). Otherwise the size becomes the provider's count (never below accumulated
   * characters), and smoothed characters-per-token density (1..4) is learned from accumulated tool-result characters against net
   * token growth once enough result characters have been observed.
   */
  calibrate(
    inputTokens: number | undefined,
    outputTokens?: number,
    options?: { contextCleared?: boolean },
  ): void;
  /** Reclaims budget characters freed by intra-turn observation masking. */
  reclaim(reclaimedChars: number): void;
  /**
   * Adds the pictures of a tool result, in budget units (estimated tokens times four). Unlike text they are never scaled by the learned
   * density, and the count they bring is kept out of it.
   */
  addMedia(units: number): void;
  /** Takes back the units of pictures that masking took out of the request. */
  releaseMedia(units: number): void;
  /** Maximum raw/wire characters that can still be appended for mid-turn steering without overflowing `hardFinal`. */
  availableSteerChars(final?: boolean): number;
  endRound(): void;
  /** Throws ContextExhaustedError if the running size exceeds `hard` (or the model window minus a minimal output reserve when `final` is true). */
  check(final?: boolean): void;
  /** Whether the next request fits: what check() would let through. */
  fits(final?: boolean): boolean;
  bound(name: string, text: string, batch?: ContextBatch): string;
}

// A backstop above the engine's own per-turn caps (100 calls in a chat turn, 150 in an agent turn). The engine refuses calls past its cap
// with an error result, and the model then answers; these only stop a model that ignores the refusals.
export const maxToolRounds = 200;
export const maxToolCalls = 200;
export const maxToolFragments = 4096;
export const maxToolArgumentBytes = 1_048_576;

export function validateTools(tools?: ToolHost): boolean {
  if (tools === undefined) return false;
  if (
    !tools ||
    !Array.isArray(tools.definitions) ||
    typeof tools.call !== "function" ||
    tools.definitions.some(
      (d) =>
        !d ||
        typeof d.name !== "string" ||
        !d.name ||
        typeof d.description !== "string" ||
        !d.inputSchema ||
        typeof d.inputSchema !== "object" ||
        Array.isArray(d.inputSchema),
    ) ||
    new Set(tools.definitions.map((d) => d.name)).size !== tools.definitions.length
  )
    throw new Error("Invalid tool definitions.");
  return tools.definitions.length > 0;
}

/** A picture a tool may answer with: PNG or JPEG, which every route that takes images takes. */
const isToolImage = (image: ImagePart | null | undefined): boolean =>
  image?.type === "image" &&
  (image.mimeType === "image/png" || image.mimeType === "image/jpeg") &&
  typeof image.data === "string" &&
  image.data.length > 0;

export async function invokeTool(
  tools: ToolHost,
  call: ToolCall,
  signal?: AbortSignal,
): Promise<ToolResult> {
  signal?.throwIfAborted();
  if (
    typeof call.id !== "string" ||
    !call.id.length ||
    call.id.length > 256 ||
    !call.name ||
    !tools.definitions.some((d) => d.name === call.name) ||
    !call.arguments ||
    typeof call.arguments !== "object" ||
    Array.isArray(call.arguments)
  ) {
    return { content: "Invalid tool name or arguments.", isError: true };
  }
  const result = await tools.call(call);
  signal?.throwIfAborted();
  if (
    !result ||
    typeof result.content !== "string" ||
    typeof result.isError !== "boolean" ||
    (result.images !== undefined &&
      (!Array.isArray(result.images) || !result.images.every(isToolImage)))
  )
    throw new Error("Invalid tool result.");
  return result;
}

/**
 * Counts one reply's tool rounds and calls against the bridge backstops and the engine's own cap. spent is true once the engine
 * refused a call (tools.exhausted) or a backstop was reached: the bridge then answers the pending calls and sends one last request
 * that forbids calls, so the model writes a final answer. Calls past the backstop get an error result instead of running.
 */
export function createToolBudget(tools?: ToolHost): ToolBudget {
  let rounds = 0,
    calls = 0;
  return {
    get spent() {
      return tools?.exhausted === true || rounds >= maxToolRounds || calls >= maxToolCalls;
    },
    endRound() {
      rounds++;
    },
    countRefused() {
      calls++;
    },
    async call(call, signal) {
      if (calls >= maxToolCalls)
        return {
          content:
            "The tool call limit for this reply was reached. Answer with the results you already have.",
          isError: true,
        };
      calls++;
      return invokeTool(tools!, call, signal);
    },
  };
}

/** JAI's own longest result kept whole, as the engine's tools cut it; a context choice may set its own (`resultChars`). */
export const maxResultChars = 16_000;
/** Fewest tool-result characters accumulated before updating the smoothed density estimate. */
const minSampleChars = 4000;
/** Densest text the budget assumes: one character per token. Sparser text than four per token is never assumed. */
const minCharsPerToken = 1;
const defaultCharsPerToken = 4;
/** Conservative prior used for multi-call uncalibrated batches before live density is learned. */
const uncalibratedBatchScale = 2;
const densityEmaWeight = 0.5;
const withheldText = "[withheld: context full]";
/** Reserve in budget units for CHECKPOINT_PROMPT and per-result provider framing inside a tool batch. */
const checkpointReserveUnits = 300;
const perResultFramingUnits = 80;
const minFinalOutputReserve = 1000;
/** Below this much room under the soft budget, after at least one tool round, the turn ends with a checkpoint. */
export const minRoomChars = 3000;
const minResultChars = 1000;
/**
 * Most base64 one request may hold for a tool's picture to be added. The adapters refuse a request over 32 MiB, which would fail the
 * turn; the rest is room for its text.
 */
export const maxMediaChars = 24 * 1024 * 1024;
const hints: Record<string, string> = {
  bash: 'Run a narrower command (for example with head, tail or grep), or for a background job call bash with action "tail", the jobId and the nextCursor.',
  web_fetch: "Call web_fetch again with the Next cursor header to read on.",
  web_search: "Search again with a narrower query.",
};
const defaultHint = "Narrow the call (a smaller range or a more specific query).";
/** Consecutive identical failing tool calls or identical error outputs before injecting a doom-loop steer warning. */
export const DOOM_LOOP_THRESHOLD = 3;
const DOOM_LOOP_ERROR_CAP = 2000;
const MIN_DOOM_ERROR_CHARS = 16;
export function doomLoopPrompt(toolName: string): string {
  return `JAI: ${toolName} failed ${DOOM_LOOP_THRESHOLD} times in a row with the same inputs or error. Stop repeating the same call and try a different approach, inspect why it failed, or answer with what you know.`;
}

/** Deterministic canonical JSON serialization for comparing tool arguments regardless of object key order. */
export function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (typeof value !== "object") {
    return "null";
  }
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return "[" + value.map((item) => canonicalJson(item, seen)).join(",") + "]";
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((key) => {
        const v = obj[key];
        return v !== undefined && typeof v !== "function" && typeof v !== "symbol";
      })
      .sort();
    return (
      "{" +
      keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key], seen)}`).join(",") +
      "}"
    );
  } finally {
    seen.delete(value);
  }
}

/**
 * Keeps one reply's tool results inside the route's context window without ever changing what was already sent. A bridge reports the
 * size in characters of what it first sends and of each assistant message it appends (note), passes every tool result through bound()
 * once, before the result goes into a request, and calls check() before each request. Providers require earlier context, with its signed
 * thinking blocks, to be replayed unchanged, and prompt caches key on the unchanged prefix, so nothing in a request body is edited later.
 * Soft budget: 65% of the window. bound() lets one result take at most half of the room left under it (and never
 * more than the hard limit leaves after reserving space for remaining results in the batch and the checkpoint instruction), cutting the
 * middle and saying how to read more. Once a tool round has run and under minRoomChars are left, exhausted is true: the bridge then
 * asks for a checkpoint instead of another tool round. The hard limit is 90% of the window minus an 8,000-token output reserve; check()
 * throws ContextExhaustedError above it, while final/checkpoint requests validate against the model window minus a minimal output reserve
 * so a turn whose accepted request crossed hard can still send its checkpoint. Without a known window the soft budget uses the 32,000
 * token default and check() never throws.
 *
 * The size is kept in units of four characters per token, so it compares with the soft and hard limits. The estimate starts at
 * chars / 4. calibrate() sets it to max(chars, inputTokens * 4) from the provider's count of the request just answered, and learns a
 * smoothed characters-per-token density (1..4) from accumulated tool-result characters against net token growth (excluding opaque
 * assistant output tokens). Multi-call batches before density is learned use a conservative 2 chars/token prior.
 */
export function createContextBudget(
  route: { contextWindow?: number },
  baseChars = 0,
  {
    trigger = 0.65,
    maxTokens = Infinity,
    fallbackWindow = 32_000,
    hardShare = 0.9,
    reserve = 8000,
    spill,
    choice,
  }: ContextBudgetOptions = {},
): ContextBudget {
  const window =
    Number.isFinite(route?.contextWindow) && route.contextWindow! > 0 ? route.contextWindow! : 0;
  const soft = choice
    ? choice.soft * 4
    : softBudgetTokens(window, { trigger, maxTokens, fallbackWindow }) * 4;
  // The output reserve is at most a tenth of a small window, so such a window still has room for input.
  const hard = choice
    ? Number.isFinite(choice.hard)
      ? choice.hard * 4
      : Infinity
    : window
      ? (Math.floor(window * hardShare) - Math.min(reserve, Math.floor(window * 0.1))) * 4
      : Infinity;
  // The longest result kept whole, and the choice's own cut of a result as it arrives, before the room left bounds it.
  const longest = choice?.resultChars ?? maxResultChars;
  // Final/checkpoint requests (calls forbidden after an accepted request) only need a small output reserve inside the model window.
  const hardFinal = window
    ? (window - Math.min(minFinalOutputReserve, Math.floor(window * 0.05))) * 4
    : Infinity;
  // total is in budget units (four characters per token); scale converts tool-result characters to units: 4 / density.
  let total = baseChars,
    chars = baseChars,
    density = defaultCharsPerToken,
    scale = 1,
    densityLearned = false,
    rounds = 0,
    lastTokens = 0,
    sampleBaselineValid = false,
    reanchoredByMask = false,
    prevOutputTokens: number | undefined,
    roundResultChars = 0,
    roundNoteChars = 0,
    pendingChars = 0,
    pendingTokens = 0;
  // What was counted so far no longer matches what the next count will say: the density sample starts again from that count.
  const dropSample = () => {
    sampleBaselineValid = false;
    prevOutputTokens = undefined;
    roundResultChars = 0;
    roundNoteChars = 0;
  };
  return {
    soft,
    hard,
    get size() {
      return total;
    },
    get chars() {
      return chars;
    },
    get charsPerToken() {
      return density;
    },
    get exhausted() {
      return rounds > 0 && soft - total < minRoomChars;
    },
    note(count) {
      chars += count;
      roundNoteChars += count;
      // Assistant items may carry opaque reasoning/signature payloads; keep 1:1 units until provider usage arrives.
      total += count;
    },
    reclaim(reclaimedChars) {
      if (!Number.isFinite(reclaimedChars) || reclaimedChars <= 0) return;
      const saved = Math.floor(reclaimedChars);
      chars = Math.max(0, chars - saved);
      total = Math.max(chars, total - Math.floor(saved * scale));
      dropSample();
      reanchoredByMask = true;
    },
    addMedia(units) {
      if (!Number.isFinite(units) || units <= 0) return;
      const added = Math.ceil(units);
      chars += added;
      total += added;
      dropSample();
    },
    releaseMedia(units) {
      if (!Number.isFinite(units) || units <= 0) return;
      const freed = Math.ceil(units);
      chars = Math.max(0, chars - freed);
      total = Math.max(chars, total - freed);
      dropSample();
      reanchoredByMask = true;
    },
    availableSteerChars(final = true) {
      const limit = final ? hardFinal : hard;
      if (limit === Infinity) return Infinity;
      return Math.max(0, limit - total - checkpointReserveUnits - perResultFramingUnits);
    },
    calibrate(inputTokens, outputTokens, options) {
      const cleared = options?.contextCleared === true || reanchoredByMask;
      if (
        !Number.isFinite(inputTokens) ||
        inputTokens! <= 0 ||
        (!cleared && inputTokens! < lastTokens) ||
        (window > 0 && inputTokens! > window)
      ) {
        // Re-anchor on the next valid report so a gapped or bogus round never distorts the density delta.
        sampleBaselineValid = false;
        prevOutputTokens = undefined;
        roundResultChars = 0;
        roundNoteChars = 0;
        return;
      }
      const nextOutput =
        Number.isFinite(outputTokens) && outputTokens! >= 0 ? outputTokens! : undefined;
      if (cleared) {
        reanchoredByMask = false;
        sampleBaselineValid = false;
        if (options?.contextCleared === true) {
          chars = Math.min(chars, inputTokens! * defaultCharsPerToken);
        }
      } else if (sampleBaselineValid) {
        const grownTokens = inputTokens! - lastTokens;
        const assistantTokens =
          prevOutputTokens ?? Math.ceil(roundNoteChars / defaultCharsPerToken);
        const netResultTokens = grownTokens - assistantTokens;
        if (roundResultChars > 0 && netResultTokens > 0) {
          pendingChars += roundResultChars;
          pendingTokens += netResultTokens;
          if (pendingChars >= minSampleChars) {
            const observed = Math.min(
              Math.max(pendingChars / pendingTokens, minCharsPerToken),
              defaultCharsPerToken,
            );
            density = density * (1 - densityEmaWeight) + observed * densityEmaWeight;
            scale = defaultCharsPerToken / density;
            densityLearned = true;
            pendingChars = 0;
            pendingTokens = 0;
          }
        }
      }
      lastTokens = inputTokens!;
      sampleBaselineValid = true;
      prevOutputTokens = nextOutput;
      roundResultChars = 0;
      roundNoteChars = 0;
      total = Math.max(chars, inputTokens! * defaultCharsPerToken);
    },
    endRound() {
      rounds++;
    },
    check(final = false) {
      if (total > (final ? hardFinal : hard)) throw new ContextExhaustedError(Math.ceil(total / 4));
    },
    fits(final = false) {
      return total <= (final ? hardFinal : hard);
    },
    bound(name, whole, batch) {
      let spillMeta = batch?.spill;
      const ensureSpill = () => {
        if (!spillMeta && spill) {
          try {
            const written = spill(name, whole, batch?.callId);
            if (written?.path) spillMeta = written;
          } catch {}
        }
        if (spillMeta) batch?.onSpill?.(spillMeta);
        return spillMeta;
      };
      // The choice's own cut of a result as it arrives, which may write the whole of it to a file.
      const text =
        batch?.preShapedText !== undefined
          ? batch.preShapedText
          : choice
            ? choice.shapeResult(whole, () => ensureSpill()?.path)
            : whole;
      const batchSize = batch?.size ?? 1;
      const remaining = Math.max(0, batch?.remaining ?? 0);
      const batchCount = Math.max(batchSize, remaining + 1);
      const activeScale = !densityLearned && batchSize > 1 ? uncalibratedBatchScale : scale;
      const charge = (len: number) => Math.ceil(len * activeScale);
      const batchReserve = Math.max(
        2000,
        checkpointReserveUnits +
          batchCount * perResultFramingUnits +
          remaining * withheldText.length,
      );
      // Room is in units; the text is measured in characters, so a dense route lets fewer of them in.
      const hardRoom = Math.floor((hard - total - batchReserve) / activeScale);
      const cap = Math.min(
        longest,
        Math.max(Math.floor((soft - total) / 2 / activeScale), minResultChars),
        hardRoom,
      );
      const accept = (out: string) => {
        chars += out.length;
        roundResultChars += out.length;
        total += charge(out.length);
        return out;
      };
      const withhold = () => {
        if (text.length <= longest && charge(text.length) <= withheldText.length) {
          return accept(text);
        }
        const meta = ensureSpill();
        if (meta) {
          const ref = `[output spilled to ${meta.path} (${meta.bytes} B)]`;
          const minTailReserve =
            checkpointReserveUnits + remaining * (perResultFramingUnits + withheldText.length);
          if (hard - total - charge(ref.length) >= minTailReserve) {
            return accept(ref);
          }
        }
        // Fixed ASCII text of a few tokens whatever the density; excluded from density sampling.
        chars += withheldText.length;
        total += withheldText.length;
        return withheldText;
      };
      if (cap <= 0) return withhold();
      if (text.length <= cap) return accept(text);
      const meta = ensureSpill();
      const spillInfo = meta
        ? ` Full output (${meta.bytes} bytes, ${meta.lines} lines${meta.capped ? ", capped" : ""}) spilled to ${meta.path}.`
        : "";
      const note = `\n[Output of ${name} cut from ${text.length} to about ${cap} characters to fit the context.${spillInfo} ${hints[name] ?? defaultHint}]\n`;
      const keep = cap - note.length;
      if (keep <= 0) return withhold();
      const head = Math.floor(keep * 0.6),
        tail = keep - head;
      let first = text.slice(0, head),
        last = tail ? text.slice(-tail) : "";
      if (/[\uD800-\uDBFF]/.test(first.at(-1) ?? "")) first = first.slice(0, -1);
      if (/[\uDC00-\uDFFF]/.test(last[0] ?? "")) last = last.slice(1);
      return accept(first + note + last);
    },
  };
}

export const defaultKeepRecentRounds = 2;

/** Builds a compact observation-masking stub that preserves tool name, call ID, size, error status, and spill metadata. */
export function formatMaskedToolResult({
  name,
  callId,
  content,
  isError = false,
  spill,
}: {
  name: string;
  callId: string;
  content: string;
  isError?: boolean;
  spill?: SpillMeta;
}): string {
  const status = isError ? ", error" : "";
  const location = spill
    ? `; full output (${spill.bytes} B, ${spill.lines} lines${spill.capped ? ", capped" : ""}) at ${spill.path}`
    : "";
  return `[Output of ${name} (${callId}, ${content.length} chars${status}) masked to save context${location}.]`;
}

export type RoundsRequest = Pick<
  RunRequest,
  | "tools"
  | "signal"
  | "onDelta"
  | "onUsage"
  | "onRound"
  | "retryRateLimits"
  | "keepRecentRounds"
  | "proactiveKeepRecentRounds"
  | "proactiveMaskMinChars"
  | "proactiveMinBudgetShare"
  | "pollSteering"
  | "trace"
  | "contextBudget"
> & {
  retry?: RetryOptions;
  /** Optional synchronous spill callback for oversized tool results cut by ContextBudget.bound(). */
  spill?: SpillFn;
};

/**
 * True for a failure of the service or the connection, not of the request: an adapter marks it `transient`, and a fetch that
 * failed or a stream the peer closed is a TypeError. A usage limit carries a code and is never transient.
 */
export function isTransient(error: unknown): boolean {
  if (
    !error ||
    typeof error !== "object" ||
    (error as { code?: unknown }).code === "QUOTA_EXHAUSTED"
  )
    return false;
  if ((error as { transient?: unknown }).transient === true) return true;
  return (
    error instanceof TypeError && /fetch failed|terminated|network|socket/i.test(error.message)
  );
}

/** Waits `ms`, or ends with the signal's reason when it fires first. */
export const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Runs one reply to its final answer: the text, or when it ended at the context budget `{ content, checkpoint: true, checkpointAt }`,
 * where `checkpointAt` is where in the content the checkpoint begins, when the model said something while it worked.
 */
export async function runRounds(
  session: ModelSession,
  {
    tools,
    signal,
    onDelta = () => {},
    onUsage = () => {},
    onRound,
    retryRateLimits,
    retry = {},
    keepRecentRounds = defaultKeepRecentRounds,
    proactiveKeepRecentRounds = 4,
    proactiveMaskMinChars = 64_000,
    proactiveMinBudgetShare = 0.5,
    spill,
    pollSteering,
    trace,
    contextBudget,
  }: RoundsRequest,
): Promise<string | { content: string; checkpoint: true; checkpointAt?: number }> {
  try {
    const useTools = tools !== undefined && tools.definitions.length > 0;
    const { attempts = 2, delayMs = (attempt: number) => 1000 * 4 ** (attempt - 1) } = retry;
    const spillFn = spill ?? (tools as (ToolHost & { spill?: SpillFn }) | undefined)?.spill;
    const budget = createToolBudget(tools),
      context = createContextBudget(
        { contextWindow: session.contextWindow },
        session.size,
        spillFn || contextBudget
          ? {
              ...(spillFn ? { spill: spillFn } : {}),
              ...(contextBudget ? { choice: contextBudget } : {}),
            }
          : undefined,
      );
    const keepPrevious = Math.max(0, keepRecentRounds - 1);
    // Tier-1 proactive batch masking only runs once the turn crosses `proactiveMinBudgetShare` of the soft budget AND
    // stale unmasked tool outputs beyond `proactiveKeepRecentRounds` exceed `proactiveMaskMinChars`, avoiding premature
    // cache misses or dropped outputs when most of the context window is still free.
    const proactiveKeepPrevious = Math.max(
      keepPrevious,
      Math.max(0, proactiveKeepRecentRounds - 1),
    );
    // A context choice may hide nothing inside a reply (see mask).
    const masks = contextBudget?.maskInTurn ?? true;
    const proactiveTriggerSize = !masks
      ? Infinity
      : Number.isFinite(context.soft)
        ? Math.floor(context.soft * Math.max(0, proactiveMinBudgetShare))
        : Infinity;
    // Retained results (the pages of a long skill, read in sequence) outlive proactive masking, which would hide the earlier pages of a read
    // still in progress. An exhausted context masks them last, and as any other result is masked.
    const keepRetained: MaskOptions = { keepRetained: true };
    // Cross-process sessions supply declarative `mediaPolicy` instead of live sync `session.media` closures.
    const policyState =
      !session.media && session.mediaPolicy
        ? { bytes: session.mediaPolicy.bytes, units: session.mediaPolicy.units }
        : null;
    const media =
      session.media ??
      (session.mediaPolicy
        ? {
            tokens: (image: ImagePart) => estimateMediaTokens(image, session.mediaPolicy!.route),
            get bytes() {
              return policyState!.bytes;
            },
            get units() {
              return policyState!.units;
            },
          }
        : undefined);
    /** One masking pass: the text it freed and the pictures it took out leave the budget, also when it freed no text. */
    // A choice that does not mask (Claude Code's and Codex's copies, which hide no earlier results): a reply that runs out of room ends
    // in a checkpoint (a picture that finds no room is not shown, and says so). The one exception is the last
    // resort below: a request that would otherwise be refused.
    const mask = async (keepPreviousRounds: number, options?: MaskOptions, lastResort = false) => {
      if ((!masks && !lastResort) || budget.spent || typeof session.maskObservations !== "function")
        return;
      const held = media?.units ?? 0;
      const masked = await session.maskObservations(keepPreviousRounds, options);
      const reclaimed = typeof masked === "number" ? masked : masked.reclaimed;
      if (policyState && typeof masked === "object" && masked !== null) {
        if (typeof masked.mediaUnits === "number") policyState.units = masked.mediaUnits;
        if (typeof masked.mediaBytes === "number") policyState.bytes = masked.mediaBytes;
      }
      if (reclaimed > 0) context.reclaim(reclaimed);
      context.releaseMedia(held - (media?.units ?? 0));
    };
    const tryMask = async () => {
      if (!masks || budget.spent || typeof session.maskObservations !== "function") return;
      if (context.exhausted) {
        await mask(keepPrevious, keepRetained);
        if (context.exhausted) await mask(keepPrevious);
        return;
      }
      if (
        proactiveMaskMinChars > 0 &&
        context.size >= proactiveTriggerSize &&
        typeof session.maskableChars === "function" &&
        (await session.maskableChars(proactiveKeepPrevious, keepRetained)) >= proactiveMaskMinChars
      )
        await mask(proactiveKeepPrevious, keepRetained);
    };
    /**
     * Adds the round's pictures to its bounded results, in call order: each needs room under the soft budget and in the request. The first
     * that has none hides older results once, pictures and text, and is tried again: a picture nobody needs any more must not keep a new
     * one out. One that still has no room is left out, and its result says so.
     */
    const admitImages = async (results: RoundResult[], answers: readonly ToolResult[]) => {
      let admitted = 0,
        admittedUnits = 0,
        masked = false;
      for (const [i, result] of results.entries()) {
        const images = result.isError ? [] : (answers[i].images ?? []);
        const kept: ImagePart[] = [];
        const left: number[] = [];
        let why = "";
        for (const [n, image] of images.entries()) {
          const units = media ? media.tokens(image) * 4 : 0;
          const missing = () =>
            !media
              ? "this model cannot be shown pictures here"
              : context.soft - context.size - units < minRoomChars
                ? "the context of this reply is nearly full"
                : media.bytes + admitted + image.data.length > maxMediaChars
                  ? "this reply already holds as many pictures as one request can"
                  : "";
          let reason = missing();
          if (reason && media && !masked) {
            masked = true;
            await mask(keepPrevious, keepRetained);
            reason = missing();
          }
          if (reason) {
            left.push(n + 1);
            why = reason;
            continue;
          }
          context.addMedia(units);
          admitted += image.data.length;
          admittedUnits += units;
          kept.push(image);
        }
        if (kept.length) result.images = kept;
        if (left.length) {
          const which =
            images.length === 1
              ? "The picture is"
              : left.length === images.length
                ? "The pictures are"
                : `Of the ${images.length} pictures, number ${left.join(", ")} ${left.length === 1 ? "is" : "are"}`;
          const note = `\n[${which} not shown: ${why}. You have not seen ${left.length === 1 ? "it" : "them"}.]`;
          result.content += note;
          context.note(note.length);
        }
      }
      return { bytes: admitted, units: admittedUnits };
    };
    let text = "",
      final = false,
      checkpoint = false,
      checkpointAt = 0,
      lastCallKey: string | null = null,
      callStreak = 0,
      lastErrorKey: string | null = null,
      errorStreak = 0,
      outputLimitConsecutive = 0,
      outputLimitTotal = 0,
      continuingShown = false,
      // The last round put a question on a card (ask_user), which tells the model to end its turn: the request after it only closes the turn.
      cardShown = false;
    const recentFailCalls: string[] = [];
    rounds: for (let round = 0; ; round++) {
      signal?.throwIfAborted();
      // Codex's line leaves little room under the final request's limit on a small window (a tenth of it, less 1,000 tokens): a long last
      // message can pass it. Older results are hidden then, as JAI hides them, so the reply ends in its checkpoint, not in an error.
      if (!masks && !context.fits(final)) {
        await mask(keepPrevious, keepRetained, true);
        if (!context.fits(final)) await mask(keepPrevious, undefined, true);
        if (!context.fits(final)) await mask(0, undefined, true);
      }
      try {
        context.check(final);
      } catch (error) {
        // The first request refused: the engine learns its size from this, and a context choice that retries folds and tries once more.
        if (round === 0 && error instanceof ContextExhaustedError) error.beforeAnyWork = true;
        throw error;
      }
      const emit = (part: string) => {
        text += part;
        onDelta(part);
      };
      let outcome: RoundOutcome;
      // The size the adapter put on the wire; the context budget's running estimate stands in until a session reports one.
      let requestChars = context.chars,
        requestBytes: number | undefined,
        retries = 0;
      const sent = Date.now(),
        onRequest = (chars: number, bytes?: number) => {
          requestChars = chars;
          if (typeof bytes === "number" && Number.isFinite(bytes)) requestBytes = bytes;
        };
      for (let attempt = 0; ; attempt++) {
        // A round's leading whitespace is held until it shows text, and visible rounds are separated by a blank line.
        let held = "",
          visible = !useTools,
          shown = false;
        const onText = (part: string) => {
          if (!part) return;
          if (visible) {
            shown = true;
            return emit(part);
          }
          held += part;
          if (!held.trim()) return;
          if (text && !continuingShown) emit("\n\n");
          emit(held);
          held = "";
          visible = shown = true;
        };
        signal?.throwIfAborted();
        try {
          outcome = await session.send({
            final,
            signal,
            onText,
            onRequest,
            ...(trace ? { trace: (event: WireEvent) => trace({ ...event, round }) } : {}),
          });
          continuingShown = false;
          break;
        } catch (error) {
          // Transient failures retry the same request only before text is shown. Output-limit recovery may instead
          // commit a staged continuation and steer a new request; no tools run from an incomplete stream.
          if (error instanceof OutputLimitError) {
            if (round === 0 && error.usage) onUsage(error.usage);
            context.calibrate(error.usage?.inputTokens, 0);
            const continuation = error.continuation;
            const continuationValid =
              continuation &&
              Number.isSafeInteger(continuation.chars) &&
              continuation.chars >= 0 &&
              (typeof continuation.commit === "function" ||
                typeof session.commitContinuation === "function");
            const baseSteer = final
              ? OUTPUT_LIMIT_FINAL_STEER
              : error.usage?.outputTokens !== undefined &&
                  error.usage.outputTokens <= 1024 &&
                  tools?.definitions.some((d) => d.name === "bash")
                ? OUTPUT_LIMIT_STEER
                : OUTPUT_LIMIT_GENERIC_STEER;
            const recoverySteer = shown
              ? `${baseSteer} Continue after what was already shown.`
              : baseSteer;
            const steerSize = JSON.stringify([{ role: "user", content: recoverySteer }]).length;
            const room = context.availableSteerChars(final);
            const continuationFits = continuationValid && continuation.chars + steerSize <= room;
            const canRecover =
              (round > 0 || useTools) &&
              outputLimitConsecutive < 2 &&
              outputLimitTotal < 10 &&
              (!shown || (continuationFits && continuation.includesText === true)) &&
              !signal?.aborted &&
              typeof session.steer === "function" &&
              room >= steerSize;
            onRound?.({
              n: round,
              requestChars,
              ...(requestBytes !== undefined ? { requestBytes } : {}),
              toolCalls: 0,
              retries,
              usage: error.usage,
              outputLimit: canRecover ? "retry" : "stop",
              failed: !canRecover || undefined,
              ms: Date.now() - sent,
            });
            if (canRecover) {
              signal?.throwIfAborted();
              outputLimitConsecutive++;
              outputLimitTotal++;
              if (continuationFits) {
                if (continuation.commit) await continuation.commit();
                else await session.commitContinuation?.();
                context.note(continuation.chars);
              }
              continuingShown ||= shown;
              const added = await session.steer!([recoverySteer]);
              context.note(Math.max(steerSize, typeof added === "number" ? added : 0));
              continue rounds;
            }
            throw error;
          }
          const rateLimitFallback =
            round === outputLimitTotal &&
            !text &&
            retryRateLimits === false &&
            (error as { code?: string })?.code === "RATE_LIMITED";
          if (
            shown ||
            attempt >= attempts ||
            signal?.aborted ||
            rateLimitFallback ||
            !isTransient(error)
          ) {
            // A request that got no answer is reported too, so a failed turn keeps what it sent. One the user stopped did not fail.
            onRound?.({
              n: round,
              requestChars,
              ...(requestBytes !== undefined ? { requestBytes } : {}),
              toolCalls: 0,
              retries,
              ...(signal?.aborted ? {} : { failed: true }),
              ms: Date.now() - sent,
            });
            // The card is shown and the turn's work is done: a closing request that ends with no text, or that a model service kept failing
            // before any, does not fail the turn (chat 54855336, 10 December 2026: every turn that asked on a card ended "ChatGPT ended without
            // a complete reply"). A limit, a sign-in or a changed account still fails it, so the engine records them.
            if (
              cardShown &&
              !shown &&
              !signal?.aborted &&
              ((error as { emptyReply?: unknown })?.emptyReply === true || isTransient(error))
            )
              return text;
            throw error;
          }
          retries++;
          await pause(delayMs(attempt + 1), signal);
        }
      }
      const finalRequestBytes =
        requestBytes ??
        (typeof outcome.requestBytes === "number" && Number.isFinite(outcome.requestBytes)
          ? outcome.requestBytes
          : undefined);
      onRound?.({
        n: round,
        usage: outcome.usage,
        requestChars,
        ...(finalRequestBytes !== undefined ? { requestBytes: finalRequestBytes } : {}),
        toolCalls: outcome.calls.length,
        retries,
        ms: Date.now() - sent,
      });
      signal?.throwIfAborted();
      // Only the first request measures the context as the engine built it; later ones also carry tool results.
      if (round === 0 && outcome.usage) onUsage(outcome.usage);
      // Every request carries the tool results so far, so each count corrects the running estimate before the next results are added.
      context.calibrate(outcome.usage?.inputTokens, outcome.usage?.outputTokens, {
        contextCleared: outcome.contextCleared === true || (outcome.clearedTokens ?? 0) > 0,
      });
      if (!outcome.calls.length)
        return checkpoint
          ? { content: text, checkpoint: true, ...(checkpointAt ? { checkpointAt } : {}) }
          : text;
      context.note(outcome.chars);
      // Calls run in the order the model made them. Consecutive calls to tools that only read run together: each is started
      // in call order before any is awaited, so the engine admits them against its cap and records them in that order.
      const parallel = (call: RoundCall) =>
        !call.invalid && tools?.definitions.find((d) => d.name === call.name)?.parallel === true;
      const answers: ToolResult[] = [];
      for (let at = 0; at < outcome.calls.length;) {
        const first = outcome.calls[at];
        let end = at + 1;
        if (parallel(first))
          while (end < outcome.calls.length && parallel(outcome.calls[end])) end++;
        const group = outcome.calls.slice(at, end);
        if (first.invalid) {
          // Answered without running, but counted: a model that keeps sending calls it cannot form still reaches the backstop.
          budget.countRefused();
          answers.push({ content: first.invalid, isError: true });
        } else {
          await session.beforeCall?.(first);
          answers.push(...(await Promise.all(group.map((call) => budget.call(call, signal)))));
        }
        at = end;
      }
      await tryMask();
      // When the context choice supplies batched async `shapeResults`, shape the whole round in one RPC before bounding.
      const preSpills: (SpillMeta | undefined)[] = outcome.calls.map((_, i) => answers[i].spill);
      let preShaped: readonly string[] | null = null;
      if (contextBudget?.shapeResults && outcome.calls.length > 0) {
        const shapeLimit = contextBudget.resultChars ?? maxResultChars;
        const items = outcome.calls.map((call, i) => {
          let meta = preSpills[i];
          if (!meta && spillFn && answers[i].content.length > shapeLimit) {
            try {
              const written = spillFn(call.name, answers[i].content, call.id);
              if (written?.path) {
                meta = written;
                preSpills[i] = written;
              }
            } catch {}
          }
          return {
            text: answers[i].content,
            ...(meta?.path ? { spillPath: meta.path } : {}),
          };
        });
        preShaped = await contextBudget.shapeResults(items);
      }
      // Results go back in call order, each bounded once against the room left.
      const results: RoundResult[] = outcome.calls.map((call, i) => {
        let spillMeta = preSpills[i];
        const shapedText = preShaped ? (preShaped[i] ?? answers[i].content) : undefined;
        const content = context.bound(call.name, answers[i].content, {
          size: outcome.calls.length,
          remaining: outcome.calls.length - 1 - i,
          callId: call.id,
          ...(shapedText !== undefined ? { preShapedText: shapedText } : {}),
          ...(spillMeta ? { spill: spillMeta } : {}),
          onSpill: (meta) => {
            spillMeta = meta;
          },
        });
        const isError = answers[i].isError === true;
        const retain =
          !isError &&
          !call.invalid &&
          tools?.definitions.find((d) => d.name === call.name)?.retain === true;
        return {
          call,
          content,
          isError,
          ...(spillMeta ? { spill: spillMeta } : {}),
          ...(retain ? { retain: true as const } : {}),
        };
      });
      const pendingMedia = await admitImages(results, answers);
      budget.endRound();
      context.endRound();
      await tryMask();
      const cardRound = outcome.calls.some(
        (call, i) => call.name === "ask_user" && !call.invalid && answers[i].isError !== true,
      );
      let doomLoopTool: string | null = null;
      let doomLoopIndex = -1;
      for (let i = 0; i < outcome.calls.length; i++) {
        const call = outcome.calls[i];
        const answer = answers[i];
        if (answer.isError !== true) {
          lastCallKey = null;
          callStreak = 0;
          lastErrorKey = null;
          errorStreak = 0;
          recentFailCalls.length = 0;
          continue;
        }
        const callKey = `${call.name}\0${canonicalJson(call.arguments)}`;
        if (callKey === lastCallKey) callStreak++;
        else {
          lastCallKey = callKey;
          callStreak = 1;
        }
        recentFailCalls.push(callKey);
        if (recentFailCalls.length > 6) recentFailCalls.shift();
        const alternating =
          recentFailCalls.length === 6 &&
          recentFailCalls[0] !== recentFailCalls[1] &&
          recentFailCalls[0] === recentFailCalls[2] &&
          recentFailCalls[2] === recentFailCalls[4] &&
          recentFailCalls[1] === recentFailCalls[3] &&
          recentFailCalls[3] === recentFailCalls[5];
        const strippedErr = answer.content
          .trim()
          .replace(/\r?\n?\[(?:exit \d+|Cancelled|Timed out)\]$/i, "")
          .trim()
          .slice(0, DOOM_LOOP_ERROR_CAP);
        const errKey =
          strippedErr.length >= MIN_DOOM_ERROR_CHARS ? `${call.name}\0${strippedErr}` : null;
        if (errKey && errKey === lastErrorKey) errorStreak++;
        else {
          lastErrorKey = errKey;
          errorStreak = errKey ? 1 : 0;
        }
        if (
          callStreak >= DOOM_LOOP_THRESHOLD ||
          errorStreak >= DOOM_LOOP_THRESHOLD ||
          alternating
        ) {
          doomLoopTool = call.name;
          doomLoopIndex = i;
          lastCallKey = null;
          callStreak = 0;
          lastErrorKey = null;
          errorStreak = 0;
          recentFailCalls.length = 0;
        }
      }
      // Incorporate doom-loop warnings and mid-turn user steers before deciding checkpoint/final so ContextBudget rechecks overflow.
      const steerSupported = typeof session.steer === "function";
      const canSteer = !budget.spent && !context.exhausted;
      const doomPrompt = canSteer && doomLoopTool ? doomLoopPrompt(doomLoopTool) : null;
      const pendingSteers: string[] = [];
      if (doomPrompt && steerSupported) pendingSteers.push(doomPrompt);
      if (canSteer && steerSupported && pollSteering) {
        const doomReserve = doomPrompt
          ? JSON.stringify({ role: "user", content: doomPrompt }).length
          : 0;
        const maxSteerChars = Math.max(0, context.availableSteerChars() - doomReserve);
        if (maxSteerChars > 0) {
          signal?.throwIfAborted();
          const userSteers = await pollSteering(maxSteerChars);
          if (Array.isArray(userSteers) && userSteers.length) {
            for (const msg of userSteers)
              if (typeof msg === "string" && msg.trim()) pendingSteers.push(msg);
          }
        }
      }
      // A round that also took in the user's words is not only closing the turn: its next request answers them.
      cardShown = cardRound && !pendingSteers.length;
      let preNotedSteerChars = 0;
      if (doomPrompt && !steerSupported && doomLoopIndex >= 0) {
        const suffix = `\n\n${doomPrompt}`;
        results[doomLoopIndex].content += suffix;
        context.note(suffix.length);
        await tryMask();
      } else if (pendingSteers.length) {
        preNotedSteerChars = pendingSteers.reduce(
          (sum, msg) => sum + JSON.stringify({ role: "user", content: msg }).length,
          0,
        );
        context.note(preNotedSteerChars);
        await tryMask();
      }
      // Once the engine or a backstop has refused calls, or the context budget is used, one last request forbids calls so the model writes its answer.
      checkpoint = !budget.spent && context.exhausted;
      if (checkpoint) checkpointAt = text.length;
      final = budget.spent || checkpoint;
      await session.results(results, { checkpoint });
      if (policyState) {
        policyState.bytes += pendingMedia.bytes;
        policyState.units += pendingMedia.units;
      }
      if (results.some((result) => !result.isError)) outputLimitConsecutive = 0;
      if (pendingSteers.length && steerSupported) {
        const added = await session.steer!(pendingSteers);
        if (typeof added === "number" && added > preNotedSteerChars) {
          context.note(added - preNotedSteerChars);
        }
      }
    }
  } finally {
    await session.close?.();
  }
}
