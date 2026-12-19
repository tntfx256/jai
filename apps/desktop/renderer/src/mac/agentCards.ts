import type { AgentCardData, AgentState } from "./AgentCard";

/** An agent as the engine lists it for its starter. */
export type ListedAgent = {
  id: string;
  title: string;
  role: string;
  status: string;
  workState: string | null;
  outcome?: string | null;
  summary?: string | null;
  brief?: string | null;
  acceptance?: string | null;
  createdAt?: string;
  updatedAt?: string;
  seconds?: number;
  toolCalls?: number;
  latestTool?: string | null;
  failure?: string | null;
  /** When the user archived it, if they did. */
  archivedAt?: string | null;
  /** The latest reply's provider, model and effort, and the tokens of all its replies; null while not recorded. */
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  cached?: number | null;
};

/** The state an outcome is drawn as, or none for an outcome that does not say. */
export const outcomeState = (outcome?: string | null): AgentState | null => {
  switch (outcome) {
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "blocked":
      return "blocked";
    case "unreported":
      return "unverified";
    case "timed_out":
      return "timed_out";
    case "stopped":
      return "stopped";
    case "interrupted":
      return "interrupted";
    default:
      return null;
  }
};

const stateOf = (agent: ListedAgent): AgentState => {
  if (agent.workState === "working" || agent.status === "running") return "working";
  return (
    outcomeState(agent.outcome) ??
    (agent.workState === "failed" || agent.status === "error"
      ? "failed"
      : agent.status === "interrupted"
        ? "interrupted"
        : "done")
  );
};

const toolWord = (name: string) => (name === "bash" ? "a command" : name.replace(/_/g, " "));

/** The card an agent is shown as: its state in words the card knows, how long it ran, and one line of what it is doing or why it ended. */
export function agentCard(agent: ListedAgent, now = Date.now()): AgentCardData {
  const state = stateOf(agent);
  const start = agent.createdAt ? Date.parse(agent.createdAt) : NaN;
  const end = state === "working" ? now : agent.updatedAt ? Date.parse(agent.updatedAt) : now;
  const seconds =
    Number.isFinite(start) && Number.isFinite(end)
      ? Math.max(0, Math.round((end - start) / 1000))
      : (agent.seconds ?? 0);
  const ended = state === "failed" || state === "timed_out" || state === "blocked";
  return {
    id: agent.id,
    title: agent.title,
    state,
    seconds,
    toolCalls: agent.toolCalls ?? 0,
    latest:
      state === "working" && agent.latestTool
        ? `Last ran ${toolWord(agent.latestTool)}`
        : undefined,
    summary: agent.summary ?? null,
    failure: ended
      ? agent.failure ||
        agent.summary ||
        (state === "timed_out" ? "It ran out of time." : "It did not finish.")
      : undefined,
    acceptance: agent.acceptance ?? undefined,
    brief: agent.brief ?? undefined,
    canStop: state === "working",
    archived: Boolean(agent.archivedAt),
    provider: agent.provider ?? undefined,
    model: agent.model ?? undefined,
    effort: agent.effort ?? undefined,
    tokensIn: agent.tokensIn ?? undefined,
    tokensOut: agent.tokensOut ?? undefined,
    cached: agent.cached ?? undefined,
  };
}

/** The agents of a chat. */
export const agentCards = (
  list: readonly ListedAgent[] | undefined,
  now = Date.now(),
): AgentCardData[] =>
  (list ?? []).filter((agent) => agent.role === "agent").map((agent) => agentCard(agent, now));
