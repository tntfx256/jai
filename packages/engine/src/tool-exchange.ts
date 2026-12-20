// What a reply's tools were asked and answered, kept in the conversation for the turns after it (the engine's `toolTrace: "kept"`).
// Between compactions a reply's record never changes, so a request begins with the one before it and the provider's cache serves it.
import type { ProviderAuthority, ToolExchange } from "@jai/plugin-api/contracts";
import type { ContextSlot } from "@jai/plugin-api/context";
import { APP_CONTEXT, contextSystems } from "@jai/context-plugin/slots";
import { exchangeChars } from "@jai/plugin-api/exchange";

const NO_RESULT =
  "No result: the turn was cut off. The call may have run; check before you repeat it.";
const NOT_KEPT = "[Not kept here. Read it again if you need it.]";
/** Stored in place of workspace text, which stays out of tool history (tools/run.ts): the reads, whose text the engine may still hold. */
const READ_LABELS = new Set([
  "Workspace skill read",
  "Workspace memory read",
  "Workspace memory search",
  "Workspace skill search",
  "Chat history search",
  "Referenced chat read",
]);

/** What the Planner's reads store is ids alone: events, todos and emails are other people's text and stay out of tool history. */
const ID_READS = new Set(["calendar_read", "todo_read", "email_search", "email_read"]);
const FAILED = "The call failed. Why is not kept here.";
const IDS_ONLY = "\n[Only the ids are kept here. Read it again for what it says.]";

const UNKNOWN_WINDOW = 32_000;
/** Few characters a token, so that dense output does not pass the share. */
const CHARS_PER_TOKEN = 3;
/** A longer argument text (a whole file written in one call) keeps its beginning. */
const MAX_ARGUMENT_CHARS = 16_000;

export interface StoredCall {
  id: string;
  name: string;
  arguments: string;
  status: string;
  result: string | null;
  /** JSON of the file that holds the whole result, when it was too long to keep (tools/spill.ts). */
  spill?: string | null;
}

/** What the tools that read skills and memories gave the model. The database keeps only a label of it, so this is in memory alone: after a restart the model reads again. */
export class ServedTexts {
  #texts = new Map<string, { chatId: string; text: string }>();
  #chars = 0;
  readonly maxChars: number;
  constructor(maxChars = 8_000_000) {
    this.maxChars = maxChars;
  }
  keep(chatId: string, callId: string, text: string) {
    this.#texts.set(callId, { chatId, text });
    this.#chars += text.length;
    for (const [id, oldest] of this.#texts) {
      if (this.#chars <= this.maxChars) break;
      this.#texts.delete(id);
      this.#chars -= oldest.text.length;
    }
  }
  get(callId: string) {
    return this.#texts.get(callId)?.text;
  }
  forgetChat(chatId: string) {
    for (const [id, entry] of this.#texts)
      if (entry.chatId === chatId) {
        this.#texts.delete(id);
        this.#chars -= entry.text.length;
      }
  }
}

const argumentsOf = (text: string) =>
  text.length <= MAX_ARGUMENT_CHARS
    ? text
    : JSON.stringify({
        cut: `The first ${MAX_ARGUMENT_CHARS / 2} of ${text.length} characters of this call's arguments`,
        arguments: text.slice(0, MAX_ARGUMENT_CHARS / 2),
      });
const spillPath = (raw: string | null | undefined): string | undefined => {
  try {
    const path = raw ? JSON.parse(raw).path : undefined;
    return typeof path === "string" ? path : undefined;
  } catch {
    return undefined;
  }
};
const spillOf = (raw: string | null | undefined, result: string) => {
  try {
    const path = raw ? JSON.parse(raw).path : undefined;
    return typeof path === "string" && !result.includes(path) ? `\n[Full output: ${path}]` : "";
  } catch {
    return "";
  }
};

/** A stored result as the model is shown it: cut as the context choice cuts it, with where the whole is, once. */
const shown = (stored: string, spill: string | null | undefined, context: ContextSlot) => {
  const text = context.shapeResult(stored, () => spillPath(spill));
  return text + spillOf(spill, text);
};
/**
 * A reply's record: its newest calls that fit, whole, in order. `held` gives the workspace text a read returned, while the engine has it.
 * The context choice says how much of the window a record may take, what a result looks like and whether an unheld read is labelled.
 */
export function exchangeOf(
  calls: readonly StoredCall[],
  window: number | undefined,
  held: (callId: string) => string | undefined = () => undefined,
  context: ContextSlot = contextSystems[APP_CONTEXT],
): ToolExchange[] {
  const { share, keepLabels } = context.records;
  const room = Number.isFinite(share)
    ? Math.floor((window || UNKNOWN_WINDOW) * share) * CHARS_PER_TOKEN
    : Infinity;
  const out: ToolExchange[] = [];
  let used = 0;
  for (const call of [...calls].reverse()) {
    const stored = call.result;
    const entry: ToolExchange = {
      id: call.id,
      name: call.name,
      arguments: argumentsOf(call.arguments),
      result:
        stored === null || call.status === "interrupted" || call.status === "running"
          ? NO_RESULT
          : stored === "" && call.status === "error"
            ? FAILED
            : READ_LABELS.has(stored)
              ? (held(call.id) ?? NOT_KEPT)
              : shown(stored, call.spill, context) +
                (call.status === "complete" && ID_READS.has(call.name) ? IDS_ONLY : ""),
      ...(call.status === "complete" ? {} : { isError: true as const }),
      ...(keepLabels && stored !== null && READ_LABELS.has(stored) ? { label: stored } : {}),
    };
    used += exchangeChars([entry]);
    if (used > room) break;
    out.unshift(entry);
  }
  return out;
}

/**
 * Async version of `exchangeOf` for out-of-process Context plugins: when `context.shapeResults` is provided,
 * shapes all stored tool results for this reply in one batched RPC call instead of N per-call calls.
 */
export async function exchangeOfAsync(
  calls: readonly StoredCall[],
  window: number | undefined,
  held: (callId: string) => string | undefined = () => undefined,
  context: ContextSlot = contextSystems[APP_CONTEXT],
): Promise<ToolExchange[]> {
  if (!context.shapeResults) return exchangeOf(calls, window, held, context);
  const { share, keepLabels } = context.records;
  const room = Number.isFinite(share)
    ? Math.floor((window || UNKNOWN_WINDOW) * share) * CHARS_PER_TOKEN
    : Infinity;
  const reversed = [...calls].reverse();
  const toShapeIndices: number[] = [];
  const toShapeItems: { text: string; spillPath?: string }[] = [];
  for (let i = 0; i < reversed.length; i++) {
    const call = reversed[i];
    const stored = call.result;
    if (
      stored === null ||
      call.status === "interrupted" ||
      call.status === "running" ||
      (stored === "" && call.status === "error") ||
      READ_LABELS.has(stored)
    )
      continue;
    const path = spillPath(call.spill);
    toShapeIndices.push(i);
    toShapeItems.push({ text: stored, ...(path ? { spillPath: path } : {}) });
  }
  const shapedByIndex = new Map<number, string>();
  if (toShapeItems.length > 0) {
    const shaped = await context.shapeResults(toShapeItems);
    for (let j = 0; j < toShapeIndices.length; j++) {
      shapedByIndex.set(toShapeIndices[j], shaped[j] ?? toShapeItems[j].text);
    }
  }
  const out: ToolExchange[] = [];
  let used = 0;
  for (let i = 0; i < reversed.length; i++) {
    const call = reversed[i];
    const stored = call.result;
    const shapedText = shapedByIndex.get(i);
    const entry: ToolExchange = {
      id: call.id,
      name: call.name,
      arguments: argumentsOf(call.arguments),
      result:
        stored === null || call.status === "interrupted" || call.status === "running"
          ? NO_RESULT
          : stored === "" && call.status === "error"
            ? FAILED
            : READ_LABELS.has(stored)
              ? (held(call.id) ?? NOT_KEPT)
              : (shapedText ?? stored) +
                spillOf(call.spill, shapedText ?? stored) +
                (call.status === "complete" && ID_READS.has(call.name) ? IDS_ONLY : ""),
      ...(call.status === "complete" ? {} : { isError: true as const }),
      ...(keepLabels && stored !== null && READ_LABELS.has(stored) ? { label: stored } : {}),
    };
    used += exchangeChars([entry]);
    if (used > room) break;
    out.unshift(entry);
  }
  return out;
}

/** The providers whose turns share their tools' results when a chat moves between them: the user's own subscriptions. */
const SUBSCRIPTIONS = new Set(["codex", "claude"]);
/** Whether results a reply of provider `from` got may be sent to provider `to`. */
export const sharesResults = (
  from: string | undefined,
  to: string | undefined,
  authorityFor?: (provider: string | undefined) => ProviderAuthority | undefined,
) => {
  if (from === undefined) return false;
  if (from === to) return true;
  if (authorityFor) {
    const fromAuth = authorityFor(from);
    const toAuth = authorityFor(to);
    if (fromAuth !== undefined || toAuth !== undefined)
      return fromAuth?.sharesResults === true && toAuth?.sharesResults === true;
  }
  return SUBSCRIPTIONS.has(from) && SUBSCRIPTIONS.has(to ?? "");
};
