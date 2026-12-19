import * as React from "react";
import { ChevronRight } from "lucide-react";
import type { ToolActivityEntry } from "@jai/plugin-api/contracts";
import { AgentStateIcon, agentUsage, type AgentCardData } from "./AgentCard";
import { outcomeState } from "./agentCards";
import { AgentNotice } from "./AgentNotice";
import type { Message } from "./chatStore";

/**
 * An agent as a card in the message that started it (docs/design/message-cards.md): its state, its title, and a chevron. It opens the
 * Agents pane on that agent's work. The agent comes from the chat's agent list, found by the id the start call recorded
 * (`ToolActivityEntry.agentId`); an agent the list does not know is not drawn. An agent the user archived has left the list and
 * nothing could bring it back, so its card stays, quiet, and is not a button.
 */
export type AgentRefs = {
  /** The open chat's agents, archived ones too, by id. */
  agents: ReadonlyMap<string, AgentCardData>;
  /** Opens the Agents pane on this agent's work. */
  open(id: string): void;
  /** Opens it with what it sent on top. */
  read?(id: string, received: Received): void;
};
/** What an agent sent its chat: the message it arrived as, and its text. */
export type Received = {
  id: string;
  kind: "message" | "report";
  text: string;
  /** Which opening this is: the same card clicked again brings its text back into view. */
  at?: number;
};

export const AgentRefsContext = React.createContext<AgentRefs | null>(null);

export function AgentRef({
  agent,
  onOpen,
  look,
}: {
  agent: AgentCardData;
  onOpen?: (id: string) => void;
  /** Design preview only: draws the hover or focus look. */
  look?: "hover" | "focus";
}) {
  const body = (
    <>
      <AgentStateIcon state={agent.state} />
      <span className="ws-agent-ref-words">
        <span className="ws-agent-ref-name">{agent.title}</span>
        {agentUsage(agent) && <span className="ws-agent-ref-usage">{agentUsage(agent)}</span>}
      </span>
      {!agent.archived && (
        <ChevronRight size={14} aria-hidden="true" className="ws-agent-ref-chevron" />
      )}
    </>
  );
  return agent.archived ? (
    <div className="ws-agent-ref" data-gone="">
      {body}
    </div>
  ) : (
    <button
      type="button"
      className="ws-agent-ref"
      data-preview={look}
      onClick={() => onOpen?.(agent.id)}
    >
      {body}
    </button>
  );
}

/** The cards of the agents a message's calls started, in the order they were started. */
export function AgentRefStrip({ entries }: { entries: readonly ToolActivityEntry[] }) {
  const refs = React.useContext(AgentRefsContext);
  if (!refs) return null;
  const seen = new Set<string>();
  const cards: AgentCardData[] = [];
  for (const entry of entries) {
    const agent = entry.agentId && !seen.has(entry.agentId) ? refs.agents.get(entry.agentId) : null;
    if (agent) {
      seen.add(agent.id);
      cards.push(agent);
    }
  }
  if (!cards.length) return null;
  return (
    <div className="ws-agent-refs">
      {cards.map((agent) => (
        <AgentRef key={agent.id} agent={agent} onOpen={refs.open} />
      ))}
    </div>
  );
}

/**
 * A message from an agent in the chat's transcript, as its card (docs/design/agent-messages.md). An archived agent is not in the pane,
 * so its card opens in place; one the list does not know yet still opens the pane, which shows it once it is listed.
 */
export function AgentNoticeItem({ message }: { message: Message }) {
  const refs = React.useContext(AgentRefsContext);
  const note = message.agentNote!;
  const agent = refs?.agents.get(note.agentId);
  // The reply usually ends with its evidence; where it does not (a cut reply, a turn JAI ended), the evidence is added.
  const evidence = note.evidence?.trim();
  const text =
    evidence && !message.content.includes(evidence)
      ? `${message.content}\n\n**Evidence:** ${evidence}`
      : message.content;
  return (
    <AgentNotice
      notice={{
        agentId: note.agentId,
        title: agent?.title || note.title,
        kind: note.kind,
        state: outcomeState(note.status) ?? "done",
        text,
      }}
      gone={!refs?.read || Boolean(agent?.archived)}
      onOpen={() =>
        // A report with no words (stopped, timed out) leaves nothing to put on top: its work opens as from the list.
        text
          ? refs?.read?.(note.agentId, { id: message.id, kind: note.kind, text })
          : refs?.open(note.agentId)
      }
    />
  );
}
