import { availableEfforts, resolveEffort } from "@jai/plugin-api/effort";
import type { Effort } from "@jai/plugin-api/effort";

import type { Route } from "@jai/plugin-api/contracts";
import { matchesModelKey } from "@jai/plugin-api/models";
import type { TurnProfile, RoutePlan, TurnFacts, TurnMessage } from "@jai/plugin-api/router";
export type { Route };

/** Why Automatic took a class: what decided it, beyond the words of the latest message (`text`). */
export type TaskCause =
  | "class"
  | "frustration"
  | "failed"
  | "long-task"
  | "continues"
  | "keyword"
  | "translate"
  | "default";

/** The instruction of a message, leaving quoted text, code and long attachment lines out, bounded for the patterns below. */
function instructionOf(message: string, apostrophes = true): string {
  // Quotes are taken out line by line, after long lines are dropped, so no message makes them slow. With `apostrophes` false a
  // single quote counts only around words ('wrong', ‘wrong’), so contractions stay ("doesn't").
  const quotes = apostrophes
    ? /"[^"\n]*"|'[^'\n]*'|“[^”\n]*”|‘[^’\n]*’/g
    : /"[^"\n]*"|“[^”\n]*”|(?<![\p{L}\p{N}])['‘][^'’\n]*['’](?![\p{L}\p{N}])/gu;
  const [opening = "", ...rest] = message
    .replace(/```[\s\S]*?```/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith(">"));
  const lines = [opening.slice(0, 300), ...rest.filter((line) => line.length <= 300)]
    .map((line) => line.replace(quotes, ""))
    .join(" ");
  return (
    lines.length > 3000 ? lines.slice(0, 2400) + " " + lines.slice(-600) : lines
  ).toLowerCase();
}

const QUICK_WORDS = /\b(?:translate|summari[sz]e)\b|(?:^|\s)(?:çevir|özetle)(?:$|[\s.!?])/iu;
const REASONING_WORDS =
  /\b(analy[sz](?:e|is)|reason(?:ed|ing)?|compar(?:e|ison)|proof|debug|architect|complex|plan|evaluate|explain why|research|race condition|deadlock)\b|(?:neden|niçin).*(?:bul|açıkla|kilit)|(?:hata|yarış durumu|kilitlen)/iu;
/**
 * The user is unhappy with what the replies did: anger, or a correction of the last reply. English, with a few Turkish and Persian
 * words. The classifier uses a conservative set of terms.
 */
const FRUSTRATION =
  /\b(?:fuck\w*|wt[a]?f|damn|stupid|idiot\w*|dumb|sucks?|crap|bullshit|useless|moron)\b|\bnot what i\b|\bi (?:said|told you)\b|\bas i said\b|\bi still see\b|\bstill (?:not|doesn'?t|don'?t|isn'?t|broken|wrong)\b|\bdoesn'?t work|\bdidn'?t (?:work|change)|\bwrong\b|\bwhy (?:did|are) you\b|\bwhy can'?t you\b|\bwhat are you (?:\w+ )?waiting\b|\bare you sure\b|\bi don'?t like\b|\bnot working\b|\bdoesn'?t (?:look|have|even)\b|\byou (?:forgot|missed|ignored)\b|(?:^|\s)(?:yanlış|aptal|salak|siktir)(?:$|[\s.!?,])|(?:اشتباه|احمق|لعنتی|بهت گفتم)/iu;
/** A message that only carries on: it opens with a go-ahead or a nudge, or is a few words long. It has no task of its own. */
const GO_AHEAD =
  /^\W*(?:yes|yeah|yep|ok(?:ay)?|sure|go ahead|go on|do it|do that|continue|carry on|proceed)\b/iu;
const FOLLOW_UP_WORDS = 3;
const followsUp = (instruction: string) =>
  GO_AHEAD.test(instruction) || instruction.split(/\s+/).filter(Boolean).length <= FOLLOW_UP_WORDS;
/** How far back a frustration still counts, through the user's follow-ups after it. */
const FRUSTRATION_REACH = 3;
/** A reply that took this many model requests was multi-step work, and the message after it carries that work on. */
const LONG_TASK_REQUESTS = 8;
/** How far back a follow-up looks for the request it continues. */
const FOLLOW_UP_DEPTH = 5;

/** The index of the last item that passes, or -1. The renderer's library has no `findLastIndex`. */
function lastIndex<T>(items: readonly T[], test: (item: T) => boolean): number {
  for (let i = items.length - 1; i >= 0; i--) if (test(items[i])) return i;
  return -1;
}

/**
 * Whether the user is unhappy with a reply: one of their own messages, after a reply, says so, and the messages they sent since
 * only carry on (a go-ahead, a few words). A new request ends it, and so does the frustration's age (FRUSTRATION_REACH). Agents'
 * reports in between neither count nor end it. A first message has no reply to correct, so "what's wrong with this function?" is not.
 */
function frustrated(messages: readonly TurnMessage[]): boolean {
  let seen = 0;
  for (let i = messages.length - 1; i >= 0 && seen < FRUSTRATION_REACH; i--) {
    const message = messages[i];
    if (!fromUser(message) || (message.decisionAnswer as { picked?: boolean } | null)?.picked)
      continue;
    seen++;
    const replied = messages.slice(0, i).some((m) => m.role === "assistant");
    // Apostrophes stay: the corrections are mostly contractions ("doesn't", "that's not").
    if (replied && FRUSTRATION.test(instructionOf(message.content, false))) return true;
    if (!followsUp(instructionOf(message.content).trim())) return false;
  }
  return false;
}

/** A message the user wrote: reports from agents, the engine or a parent chat are user-role messages that the user did not type. */
const fromUser = (m: TurnMessage) => m.role === "user" && (m.sender == null || m.sender === "user");

/**
 * Automatic's class for a chat's next reply, and why. The latest user-role message gives the words, as before; the chat around it
 * decides when the words alone would mislead (docs/plan.md, "Automatic"):
 * 1. a class the chat was given (an agent started on Automatic) stands;
 * 2. frustration with a reply steps up to reasoning, and stays while the user's next messages only carry on (up to three);
 * 3. translate or summarize asks for a quick model;
 * 4. after a failed reply, or one that ran many model requests, reasoning;
 * 5. a follow-up ("do it", "yes", "so?") takes the class of the request it continues;
 * 6. otherwise the keywords decide.
 */
export function explainTask(
  chat: { messages?: readonly TurnMessage[]; text?: string },
  taskClass?: string,
  depth = 0,
): { kind: "quick" | "reasoning"; cause: TaskCause } {
  // A follow-up takes the class of the request it continues (depth > 0), not the step-up that request's reply got: a frustration
  // or a failure lasts only as long as rules 2 and 4 say.
  const outcomes = depth === 0;
  if (taskClass) return { kind: taskClass === "reasoning" ? "reasoning" : "quick", cause: "class" };
  const messages = chat.messages ?? [];
  const last = lastIndex(messages, (m) => m.role === "user");
  const message = (last >= 0 ? messages[last].content : "") || chat.text || "";
  const instruction = instructionOf(message);
  if (outcomes && frustrated(messages.slice(0, last + 1)))
    return { kind: "reasoning", cause: "frustration" };
  if (QUICK_WORDS.test(instruction)) return { kind: "quick", cause: "translate" };
  // The reply before this message: the one this message answers. The reply being written now comes after it.
  const before = last >= 0 ? messages.slice(0, last) : [];
  const previous = before[lastIndex(before, (m) => m.role === "assistant")];
  if (outcomes && previous?.status === "error") return { kind: "reasoning", cause: "failed" };
  if (outcomes && (previous?.metrics?.modelRequests ?? 0) >= LONG_TASK_REQUESTS)
    return { kind: "reasoning", cause: "long-task" };
  if (REASONING_WORDS.test(instruction)) return { kind: "reasoning", cause: "keyword" };
  if (
    depth < FOLLOW_UP_DEPTH &&
    last >= 0 &&
    fromUser(messages[last]) &&
    followsUp(instruction.trim())
  ) {
    const earlier = lastIndex(before, fromUser);
    if (earlier >= 0) {
      const { kind } = explainTask(
        { messages: before.slice(0, earlier + 1) },
        undefined,
        depth + 1,
      );
      if (kind === "reasoning") return { kind, cause: "continues" };
    }
  }
  return { kind: "quick", cause: "default" };
}

/** The end causes that say a reply was too hard, not that it was cut off by a limit, a sign-in, a Stop or a quit. */
const DIFFICULTY_CAUSES = new Set(["error", "timed_out"]);
const CODE_OR_PATH =
  /```|`[^`\n]+`|(?:^|\s)(?:~|\.{1,2})?\/[\w.@-]+\/|\b[\w-]+\.(?:[cm]?[jt]sx?|py|rb|go|rs|swift|kt|java|json|ya?ml|toml|md|css|html|sql|sh)\b/;
const TIERS = { fast: "Luna", everyday: "Sol", frontier: "Astra", visual: "Terra" } as const;

/**
 * cards@1's table (docs/adr/0001-pluggable-harness.md, Router): a turn's profile, tier and effort from its messages and the engine's
 * facts. Rows are tried in order: stuck, hard, work, visual, light; anything else is general. The request is the latest message the user
 * typed, read as `instructionOf` text, so agent reports, wake notes and pasted logs never decide it; a follow-up takes the profile of the
 * request it follows. Pure: no request, no time.
 */
export function planTurn(messages: readonly TurnMessage[], facts: TurnFacts = {}): RoutePlan {
  const plan = (
    profile: TurnProfile,
    tier: RoutePlan["tier"],
    effort: RoutePlan["effort"],
    signal: string,
  ): RoutePlan => ({
    profile,
    tier,
    effort,
    why: `${TIERS[tier]}, ${effort}: ${signal}`.slice(0, 120),
  });
  const typedAt = lastIndex(messages, fromUser);
  // A follow-up ("yes", "do it") is read as the request it carries on, up to five back.
  let requestAt = typedAt;
  for (let depth = 0; requestAt >= 0 && depth < 5; depth++) {
    if (!followsUp(instructionOf(messages[requestAt].content).trim())) break;
    const earlier = lastIndex(messages.slice(0, requestAt), fromUser);
    if (earlier < 0) break;
    requestAt = earlier;
  }
  const request =
    requestAt >= 0 ? instructionOf(messages[requestAt].content) : instructionOf(facts.brief ?? "");
  const before = typedAt >= 0 ? messages.slice(0, typedAt) : messages;
  const previous = before[lastIndex(before, (m) => m.role === "assistant")];
  // Difficulty failures, counted per reply from the newest back: a reply that ended in an error or a deadline, or that the user's next
  // typed message complained about. A reply that finished and drew no complaint ends the run, and so does the user's last request
  // (a typed message that is neither a complaint nor a follow-up) or, for an agent, the last message its starter or the user sent it.
  let boundary = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (facts.agent && m.role === "user" && (m.sender === "parent" || m.sender === "user")) {
      boundary = i;
      break;
    }
    if (!fromUser(m)) continue;
    const said = instructionOf(m.content, false);
    const replied = messages.slice(0, i).some((x) => x.role === "assistant");
    if ((replied && FRUSTRATION.test(said)) || followsUp(instructionOf(m.content).trim())) continue;
    boundary = i;
    break;
  }
  let failures = 0;
  for (let i = messages.length - 1; i > boundary; i--) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    const after = messages.slice(i + 1).find(fromUser);
    const complained = Boolean(after && FRUSTRATION.test(instructionOf(after.content, false)));
    const errored =
      m.status !== "complete" && DIFFICULTY_CAUSES.has(String(m.metrics?.endCause ?? ""));
    if (!complained && !errored) break;
    failures++;
  }
  if (failures >= 3) return plan("stuck", "frontier", "xhigh", `${failures} failed tries in a row`);
  if (failures === 2) return plan("stuck", "frontier", "high", "two failed tries in a row");
  const previousRequests = previous?.metrics?.modelRequests ?? 0;
  if (REASONING_WORDS.test(request))
    return plan("hard", "everyday", "high", "the request asks for reasoning");
  if (previousRequests >= LONG_TASK_REQUESTS)
    return plan("hard", "everyday", "high", "the last turn was long work");
  if (request.length > 2000) return plan("hard", "everyday", "high", "a long request");
  if (failures === 1) return plan("hard", "everyday", "high", "the last try failed");
  const toolsLastTurn = previousRequests > 1;
  if (facts.agent) return plan("work", "everyday", "medium", "an agent's turn");
  if (facts.folder) return plan("work", "everyday", "medium", "a folder is attached");
  if (toolsLastTurn) return plan("work", "everyday", "medium", "the last turn used tools");
  // Code or paths count wherever they are, pasted blocks included, which `instructionOf` leaves out of the request's words.
  const raw =
    requestAt >= 0 ? String(messages[requestAt].content ?? "") : String(facts.brief ?? "");
  if (CODE_OR_PATH.test(raw))
    return plan("work", "everyday", "medium", "code or paths in the request");
  if (facts.image) return plan("visual", "visual", "medium", "an image is attached");
  if (QUICK_WORDS.test(request)) return plan("light", "fast", "medium", "translate or summarize");
  if (request.length < 300) return plan("light", "fast", "medium", "a short question");
  return plan("general", "everyday", "medium", "everyday work");
}

/** Effort levels in order, for the cap of `planEffort`. */
const EFFORT_RANK = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
/**
 * The effort a model runs at under cards@1: the planned level if it offers it, else the nearest offered level below, else its default
 * when that is not above the plan, else its lowest. Never above the planned level, so never above the cap the table keeps (high, or
 * xhigh when stuck).
 */
export function planEffort(
  levels: readonly string[],
  planned: string,
  fallback?: string,
): string | undefined {
  if (!levels.length) return undefined;
  if (levels.includes(planned)) return planned;
  const rank = (level: string) => EFFORT_RANK.indexOf(level);
  const below = levels.filter((level) => rank(level) >= 0 && rank(level) < rank(planned));
  if (below.length) return below.reduce((a, b) => (rank(a) > rank(b) ? a : b));
  if (fallback && levels.includes(fallback) && rank(fallback) <= rank(planned)) return fallback;
  return [...levels].sort((a, b) => rank(a) - rank(b))[0];
}

/** Automatic's class for a chat's next reply (`explainTask`). */
export function classifyTask(
  chat: { messages?: readonly TurnMessage[]; text?: string },
  taskClass?: string,
): "quick" | "reasoning" {
  return explainTask(chat, taskClass).kind;
}

/** What a reason says when the chat, not the words of the latest message, decided the class. */
export const TASK_CAUSE_NOTES: Partial<Record<TaskCause, string>> = {
  frustration: "Stepped up after your correction; ",
  failed: "Stepped up after the last reply failed; ",
  "long-task": "Continues a multi-step task; ",
  continues: "Continues the earlier request; ",
};

/** Admit current models and only the active task's saved older default before resolving effort. */
export function automaticRouteAdmission<R extends Route>(
  current: R[],
  saved: R[],
  defaultKey?: string | null,
  requested?: Effort,
  /** The API-key pass: once every subscription is limited, Automatic admits the key routers' routes instead of the subscriptions'. */
  { keys = false }: { keys?: boolean } = {},
) {
  const billed = (route: R) => (keys ? route.billing === "key" : route.billing !== "key");
  const eligible = current.filter(
    (route) =>
      !route.exhausted &&
      billed(route) &&
      !route.managedSession &&
      !route.userTurnOnly &&
      !route.chatPickOnly,
  );
  const older = saved.filter(
    (route) =>
      !route.exhausted &&
      billed(route) &&
      !route.managedSession &&
      !route.userTurnOnly &&
      !route.chatPickOnly &&
      defaultKey &&
      matchesModelKey(route, defaultKey),
  );
  const effortLevels = availableEfforts([...eligible, ...older]);
  const effort = resolveEffort(effortLevels, requested);
  const compatible = (routes: R[]) =>
    effort === undefined ? routes : routes.filter((route) => route.efforts?.includes(effort));
  const matchingCurrent = compatible(eligible);
  return {
    current: matchingCurrent.length ? matchingCurrent : eligible,
    saved: compatible(older),
    effortLevels,
    effort,
  };
}
