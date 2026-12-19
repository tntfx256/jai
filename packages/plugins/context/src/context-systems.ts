/**
 * How Claude Code and Codex keep a long conversation, as far as JAI copies them (docs/context-choice-plan.md lists what differs): their
 * compaction line, what a fold keeps, their summary, how a tool result is cut when it arrives, and a reply's budget. slots.ts puts the
 * choices together from these.
 */
import type { ContextRoute } from "@jai/plugin-api/context";
import { CODEX_COMPACT_PROMPT, CODEX_SUMMARY_PREFIX } from "./codex-compact.ts";

export type ContextKind = "jai" | "claude-code" | "codex";

/** A reply's budget, in tokens: where it ends in a checkpoint (`soft`) and what no request may pass (`hard`). */
export interface ReplyBudget {
  soft: number;
  hard: number;
}

const WINDOW_FALLBACK = 32_000;
/** Claude Code's reserve for the reply: the model's max output, at most 20,000. JAI's routes report no max output, and today's models' is above it. */
const CLAUDE_RESERVE = 20_000;
/** Claude Code compacts this far under its effective window, and refuses a request this far under it. */
const CLAUDE_BUFFER = 13_000,
  CLAUDE_BLOCK = 3_000;
/** The window Claude Code compacts in on a model of a larger one (its docs: 367,000 on a 1,000,000 window). */
const CLAUDE_WINDOW_CAP = 400_000;
/** Codex compacts at 90% of the window and refuses a request past 95%. */
const CODEX_LINE = 0.9,
  CODEX_HARD = 0.95;

const known = (window: number | undefined) =>
  Number.isFinite(window) && window! > 0 ? window! : 0;
/** JAI's own reserve for the reply under its hard limit (rounds.ts createContextBudget). */
const jaiReserve = (window: number) => Math.min(8000, Math.floor(window * 0.1));

/** Claude Code's line and hard limit on a window: the line never under half of the window it compacts in (the formula goes negative on small windows). */
function claudeBudget(window: number): ReplyBudget {
  const a = Math.min(window, CLAUDE_WINDOW_CAP);
  const soft = Math.max(a - CLAUDE_RESERVE - CLAUDE_BUFFER, Math.floor(a * 0.5));
  // Claude Code's own blocking limit is the full window less the reserve; JAI holds a reply near its line instead, and leaves at least
  // its own output reserve above the line.
  const hard = Math.min(
    window,
    Math.max(a - CLAUDE_RESERVE - CLAUDE_BLOCK, soft + jaiReserve(window)),
  );
  return { soft, hard };
}

/**
 * The reply budget a turn on this route is held to, in tokens, or null for JAI's own (65% and 90% less its reserve). On a Claude route
 * Claude Code runs under the reply with its own limits, so Codex's are clamped to them.
 */
export function replyBudget(kind: ContextKind, route: ContextRoute): ReplyBudget | null {
  if (kind === "jai") return null;
  const window = known(route.contextWindow);
  const w = window || WINDOW_FALLBACK;
  const claude = claudeBudget(w);
  if (kind === "claude-code") return window ? claude : { soft: claude.soft, hard: Infinity };
  const codex = { soft: Math.floor(w * CODEX_LINE), hard: Math.floor(w * CODEX_HARD) };
  const clamped =
    route.provider === "claude"
      ? { soft: Math.min(codex.soft, claude.soft), hard: Math.min(codex.hard, claude.hard) }
      : codex;
  return window ? clamped : { soft: clamped.soft, hard: Infinity };
}

/** Kept user messages after a Codex fold: newest first up to this many tokens. */
export const CODEX_KEPT_TOKENS = 20_000;
/** A tool result Codex records: 12,000 tokens at four characters each (its 10,000-token limit, times 1.2). */
export const CODEX_RESULT_CHARS = 48_000;
/** Claude Code writes a result over this many characters to a file and shows its start. */
export const CLAUDE_RESULT_CHARS = 50_000,
  CLAUDE_PREVIEW_CHARS = 2_000;

/** Codex's middle cut: half from the start, half from the end, and its marker in place of what went, all within `max`. */
export function codexCut(text: string, max = CODEX_RESULT_CHARS): string {
  if (text.length <= max) return text;
  const marker = (removed: number) => `…${Math.ceil(removed / 4)} tokens truncated…`;
  // The marker's length depends on how much goes, which depends on the marker: the longest it can be is used.
  const keep = Math.max(0, max - marker(text.length).length);
  let head = Math.floor(keep / 2),
    from = text.length - (keep - head);
  if (head > 0 && /[\uD800-\uDBFF]/.test(text[head - 1])) head--;
  if (from < text.length && /[\uDC00-\uDFFF]/.test(text[from])) from++;
  return `${text.slice(0, head)}${marker(from - head)}${text.slice(from)}`;
}

/** Claude Code's result over its limit: where the whole of it is, and its first 2,000 characters. */
export function claudePreview(text: string, path: string | undefined): string {
  let end = CLAUDE_PREVIEW_CHARS;
  if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;
  return path
    ? `[Output too large (${text.length} characters). The whole output is in ${path}; read it there.]\nPreview (first ${end} characters):\n${text.slice(0, end)}\n[…]`
    : codexCut(text, CLAUDE_RESULT_CHARS);
}

/** The largest result a reply keeps whole under the choice, where JAI's own is rounds.ts `maxResultChars`. */
export const resultChars = (kind: ContextKind): number | undefined =>
  kind === "codex" ? CODEX_RESULT_CHARS : kind === "claude-code" ? CLAUDE_RESULT_CHARS : undefined;

/**
 * A result as the choice records it when it arrives, and when an earlier reply's record is built again (the database keeps what the
 * tool returned, not what the model was shown). `path` is where the whole output was written, if it was.
 */
export function arrival(kind: ContextKind, text: string, path?: string): string {
  if (kind === "codex") return codexCut(text);
  if (kind === "claude-code" && text.length > CLAUDE_RESULT_CHARS) return claudePreview(text, path);
  return text;
}

/** What Claude Code's summary asks for, in JAI's words: an analysis to think in, then nine parts. */
export const CLAUDE_COMPACT_PROMPT = `Write a summary of the conversation so far that lets you carry on the work without it: the conversation will continue from your summary and the newest messages alone.

First think in a block <analysis>…</analysis>: go through the conversation in order and note what the user asked for, how you went about it, the decisions made, file names, code, signatures and edits, the errors met and how they were fixed, and above all where the user corrected you or changed direction. Then check it for accuracy.

Then write the summary in a block <summary>…</summary> with these nine numbered parts:
1. Request and intent: everything the user asked for, in detail.
2. Key technical concepts: the technologies, frameworks and ideas the work involves.
3. Files and code: the files read, changed or created, why each matters, what changed, and the snippets that count, the newest work first.
4. Errors and fixes: each error and how it was fixed, with what the user said about it.
5. Problem solving: the problems solved and those still open.
6. All user messages: every message of the user that is not a tool result, in order; keep any rule they set word for word.
7. Pending tasks: what was asked and is not done.
8. Current work: exactly what was being worked on just before this summary, with file names and snippets.
9. Next step: the step that follows directly from the latest request, if any, quoting the newest messages word for word so nothing drifts; none if the work is done or the next step was not asked for.`;

/** The line a Claude Code summary opens with, in JAI's words. */
export const CLAUDE_SUMMARY_LEAD =
  "This conversation continues from an earlier part that ran out of room. The summary below covers that part.";

/**
 * Claude Code keeps the summary only: the analysis goes. Where Claude Code fails a reply with no summary block, JAI takes what is left
 * once the analysis is out, so a model that wrote no tags does not stop compaction for three turns. Null when nothing is left.
 */
export function claudeSummary(raw: string): string | null {
  // Closed analyses go whole first, so one that mentions the summary tag leaves nothing behind; one never closed ends where the
  // summary starts.
  const text = raw
    .replace(/<analysis>[\s\S]*?<\/analysis>/gi, "")
    .replace(/<analysis>[\s\S]*?(?=<summary>|$)/gi, "");
  const found = /<summary>([\s\S]*?)(?:<\/summary>|$)/i.exec(text);
  const body = (found ? found[1] : text).replace(/\n{3,}/g, "\n\n").trim();
  return body ? `Summary:\n${body}` : null;
}

/** Codex's summary as it keeps it: its prefix, a newline, and the model's text. */
export const codexSummary = (raw: string) => `${CODEX_SUMMARY_PREFIX}\n${raw.trim()}`;
/** An earlier Codex summary without its prefix, to be folded again, so the prefix never doubles. */
export const withoutCodexPrefix = (summary: string) =>
  summary.startsWith(`${CODEX_SUMMARY_PREFIX}\n`)
    ? summary.slice(CODEX_SUMMARY_PREFIX.length + 1)
    : summary;

export { CODEX_COMPACT_PROMPT, CODEX_SUMMARY_PREFIX };
