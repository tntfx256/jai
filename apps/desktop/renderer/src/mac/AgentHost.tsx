import * as React from "react";
import type { AgentCardData } from "./AgentCard";
import { AgentComposer } from "./AgentComposer";
import type { Received } from "./AgentRefs";
import { QuoteLayer, describeMessages } from "./QuoteLayer";
import { AgentDetails, AgentNoWork, AgentPane, type AgentFocus } from "./AgentPane";
import { ChatIdContext } from "./LinkMenu";
import { cleanIpcErrorMessage } from "./attachmentHelpers";
import type { Chat } from "./chatStore";
import { ChatTranscript } from "./ChatTranscript";
import { ConversationItems, useToolsByMessage, lastSentId } from "./ConversationItems";
import { useTranscriptWindow } from "./TranscriptWindow";

/** How often a working agent's text is read while its work is open: it does not stream to the window. Its tool calls come as they happen. */
const READ_MS = 250;

/**
 * An agent's own conversation, read while it is on show. An agent is not one of the window's chats (it has no summary and the store
 * does not keep it), and its text does not stream to the window, so the open pane asks for it: at once, each second while the agent
 * works, and once more when it has ended, again until that read succeeds. Nothing is read for an agent nobody looks at.
 */
export function useAgentChat(agentId: string, working: boolean) {
  const [state, setState] = React.useState<{ id: string; chat?: Chat; failure?: unknown }>({
    id: agentId,
  });
  React.useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      let again = working;
      try {
        const chat = await window.jai.getChat(agentId);
        if (live)
          setState((had) =>
            had.id === agentId && had.chat && same(had.chat, chat) ? had : { id: agentId, chat },
          );
      } catch (failure) {
        // What was read stays; a later read may work, and the one after the end has the result.
        again = true;
        if (live)
          setState((had) => (had.id === agentId && had.chat ? had : { id: agentId, failure }));
      }
      if (live && again) timer = setTimeout(read, READ_MS);
    };
    void read();
    // A saved pick changed by the app, such as "pick again": an idle agent is not read otherwise.
    const off = window.jai.onChange((event) => {
      if (event.chatId !== agentId || event.type !== "preferredRoute") return;
      clearTimeout(timer);
      void read();
    });
    return () => {
      live = false;
      off();
      clearTimeout(timer);
    };
  }, [agentId, working]);
  return state.id === agentId ? state : { id: agentId };
}
const same = (a: Chat, b: Chat) =>
  (a.queuedMessages?.length ?? 0) === (b.queuedMessages?.length ?? 0) &&
  a.draft === b.draft &&
  a.preferredRoute === b.preferredRoute &&
  a.messages.length === b.messages.length &&
  a.messages.every((message, i) => {
    const other = b.messages[i];
    return (
      message.id === other.id &&
      message.status === other.status &&
      message.content === other.content &&
      message.error === other.error
    );
  });

/**
 * What of the agent's conversation is its work: not the engine's first note, which starts it on its brief (the brief has its own
 * card). What the user wrote while it works waits at the end, without the queue's actions.
 */
export function agentWork(chat: Chat): Chat {
  return {
    ...chat,
    queuedMessages: (chat.queuedMessages ?? []).map(({ state, ...message }) => {
      void state;
      return message;
    }),
    decision: null,
    messages: chat.messages.filter(
      (message, i) => !(i === 0 && message.role === "user" && message.sender === "engine"),
    ),
  };
}

function Work({
  chat,
  details,
  fromTop,
  live,
}: {
  chat: Chat;
  details: React.ReactNode;
  fromTop?: boolean;
  live: boolean;
}) {
  const tools = useToolsByMessage(chat.id);
  const viewportRef = React.useRef<HTMLDivElement>(null);
  const messageWindow = useTranscriptWindow({
    chatId: chat.id,
    total: chat.messages.length,
    viewportRef,
    leftAtEnd: false,
  });
  return (
    <ChatTranscript
      viewportRef={viewportRef}
      // A work longer than the pane opens at its newest step, and a working agent is followed. Opened from a card of what it sent,
      // it opens at the top, where that is.
      defaultScrollPosition={fromTop ? "start" : "end"}
      // What the user writes to it is where the view goes, as in a chat.
      followToken={lastSentId(chat)}
      live={live}
      prependHeader={messageWindow.header}
      preserveScrollOnPrepend={messageWindow.preserveScrollOnPrepend}
      announceAdditions={messageWindow.announceAdditions}
    >
      {/* The details are the first items of the work, so the brief and the work scroll together (docs/design/agent-work.md). */}
      {details}
      <ConversationItems chat={chat} tools={tools} first={messageWindow.first} />
    </ChatTranscript>
  );
}

/** An agent's details and work as one scroll, and the agent with its whole brief once it is read (the list cuts a long one). */
function useAgentWork(
  agent: AgentCardData,
  received?: Received | null,
  receivedRef?: React.Ref<HTMLDivElement>,
) {
  const { chat, failure } = useAgentChat(agent.id, agent.state === "working");
  const shown = React.useMemo(() => (chat ? agentWork(chat) : undefined), [chat]);
  const whole = chat?.brief ? { ...agent, brief: chat.brief } : agent;
  const last = shown?.messages.at(-1);
  const replied = Boolean(last?.role === "assistant" && last.content?.trim());
  const details = (
    <AgentDetails
      agent={whole}
      replied={replied}
      received={received ?? undefined}
      receivedRef={receivedRef}
    />
  );
  const work = shown?.messages.length ? (
    <Work
      // Opened from another card, it starts again at the top.
      key={`${agent.id}|${received?.id ?? ""}|${received?.at ?? ""}`}
      chat={shown}
      details={details}
      fromTop={Boolean(received)}
      live={agent.state === "working"}
    />
  ) : failure !== undefined ? (
    <AgentNoWork details={details}>
      <p role="alert" className="ws-agent-none">
        {cleanIpcErrorMessage(failure)}
      </p>
    </AgentNoWork>
  ) : chat ? (
    <AgentNoWork details={details}>
      {/* An agent that ended with a report shows it in its details, not a line saying it did nothing. */}
      {agent.state === "working" || !agent.summary ? (
        <p className="ws-agent-none">
          {agent.state === "working" ? "Starting. Its first step appears here." : "It did no work."}
        </p>
      ) : null}
    </AgentNoWork>
  ) : (
    <AgentNoWork details={details} />
  );
  return { work, agent: whole, chat };
}

/** An agent's work in the pane. */
export function AgentPaneHost({
  agent: card,
  received,
  chatId,
  ...actions
}: {
  agent: AgentCardData;
  received?: Received | null;
  /** The chat that started it, whose composer takes a quote of what it sent. */
  chatId: string;
  focus: AgentFocus;
  backRef: React.RefObject<HTMLButtonElement | null>;
  onStop: (id: string) => void;
  onArchive: (id: string) => void;
  stopError?: string;
  onBack: () => void;
}) {
  const sent = React.useRef<HTMLDivElement>(null);
  const { agent, work, chat } = useAgentWork(card, received, sent);
  return (
    // A path in its brief and its work is where the agent works, which can differ from its chat's folder.
    <ChatIdContext.Provider value={agent.id}>
      <AgentPane
        agent={agent}
        work={work}
        composer={
          <AgentComposer key={agent.id} agent={agent} chat={chat} onStop={actions.onStop} />
        }
        {...actions}
      />
      {received && <QuoteLayer chatId={chatId} root={sent} describe={describeMessages} />}
    </ChatIdContext.Provider>
  );
}
