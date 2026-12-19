import {
  Ban,
  Check,
  CircleAlert,
  CirclePause,
  CircleQuestionMark,
  CircleStop,
  Clock,
  Timer,
} from "lucide-react";

import { effortLabel } from "./EffortSelect";
import { modelLabel } from "./ModelSelect";
/** An agent: a worker a chat started for one job. Shown as a card in the Agents pane of that chat. */
export type AgentState =
  | "working"
  | "done"
  | "failed"
  | "stopped"
  | "timed_out"
  | "interrupted"
  | "blocked"
  | "unverified";
export type AgentCardData = {
  id: string;
  title: string;
  state: AgentState;
  seconds: number;
  toolCalls: number;
  /** What it is doing now, while it works. */
  latest?: string;
  /** Its result, when it has finished. */
  summary?: string | null;
  /** Why it failed, in a sentence. */
  failure?: string;
  /** What counts as done, as its starter wrote it. */
  acceptance?: string;
  brief?: string;
  canStop?: boolean;
  /** The user archived it: it is not in the Agents list. */
  archived?: boolean;
  /** What it ran on: the model's name or id with its provider, and the effort. */
  provider?: string;
  model?: string;
  effort?: string;
  /** Tokens over all its requests, known once a reply of its has ended. `cached` is the part of `tokensIn` read from cache. */
  tokensIn?: number;
  tokensOut?: number;
  cached?: number;
};

/** Each state has its own shape as well as its colour, so it is told apart without either. Its word is only its name and tooltip. */
const look: Record<AgentState, { word: string; tone: string; Icon: typeof Clock }> = {
  working: { word: "Working", tone: "accent", Icon: Clock },
  done: { word: "Done", tone: "green", Icon: Check },
  failed: { word: "Failed", tone: "red", Icon: CircleAlert },
  stopped: { word: "Stopped", tone: "neutral", Icon: CircleStop },
  timed_out: { word: "Timed out", tone: "red", Icon: Timer },
  interrupted: { word: "Interrupted", tone: "neutral", Icon: CirclePause },
  blocked: { word: "Blocked", tone: "orange", Icon: Ban },
  unverified: { word: "Unverified", tone: "neutral", Icon: CircleQuestionMark },
};
/** The order of a list: what needs a look, then the working, then the rest, the done last. */
export const agentRank = (state: AgentState) =>
  state === "failed" || state === "timed_out" || state === "blocked"
    ? 0
    : state === "working"
      ? 1
      : state === "done"
        ? 3
        : 2;

export const duration = (seconds: number) =>
  seconds < 60
    ? `${seconds}s`
    : seconds < 3600
      ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
      : `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, "0")}m`;

/** 950, 6.1k, 1.05M. */
export const tokenCount = (tokens: number) =>
  tokens < 1000
    ? String(tokens)
    : tokens < 999_500
      ? `${(tokens / 1000).toFixed(tokens < 100_000 ? 1 : 0).replace(/\.0$/, "")}k`
      : `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;

/** The model and effort by the names the pickers use: "GPT 6.2 Sol · High". */
export const agentModel = (agent: AgentCardData) =>
  [
    agent.model && modelLabel({ provider: agent.provider ?? "", model: agent.model }),
    agent.effort && effortLabel(agent.effort),
  ]
    .filter(Boolean)
    .join(" · ");

/** What an agent ran on and what it used: "GPT 6.2 Sol · High · 1.05M in · 6.1k out". Empty when nothing is known. */
export const agentUsage = (agent: AgentCardData) =>
  [
    agentModel(agent),
    agent.tokensIn === undefined ? "" : `${tokenCount(agent.tokensIn)} in`,
    agent.tokensOut === undefined ? "" : `${tokenCount(agent.tokensOut)} out`,
  ]
    .filter(Boolean)
    .join(" · ");

/** An agent's state as an icon, with no word beside it (docs/design/agent-remove.md): the word is its spoken name and tooltip. */
export function AgentStateIcon({ state, size = 14 }: { state: AgentState; size?: number }) {
  const { word, tone, Icon } = look[state];
  return (
    <span className="ws-agent-state" data-tone={tone} role="img" aria-label={word} title={word}>
      <Icon size={size} aria-hidden="true" />
    </span>
  );
}
