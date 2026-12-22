import * as React from "react";
import { Button } from "@jai/ui/components/ui/button";
import type { ToolActivityEntry } from "@jai/plugin-api/contracts";
import { ChatMarkdown, ChatTranscriptItem, SentMarkdown } from "./ChatTranscript";
import type { Chat } from "./chatStore";
import { useChatThumbs } from "./thumbStore";
import { useSessionShell } from "./SessionShell";
import { AgentNoticeItem, AgentRefStrip } from "./AgentRefs";
import { Compacted, splitCheckpoint } from "./Compacted";
import { FolderMove } from "./FolderMove";
import { JobRefStrip } from "./JobsHost";
import { toTranscriptAttachment } from "./attachmentHelpers";
import { ToolActivity } from "./ToolActivity";
import { OtherAccount } from "./OtherAccount";
import { PlannerActionsContext, PlannerCards, PlannerChanges } from "./PlannerCards";
import { openScheduleFromCard, ScheduleCardEntry } from "./SchedulesHost";
import { QueuedMessage, type QueueActions } from "./MessageQueue";
import { WorkingLine, workingOf } from "./JaiFace";
import { SkillSaveCard } from "./SkillSaveCard";
import type { Ref } from "@jai/plugin-api/refs";
import { SentRefs } from "./Refs";
import { LinkRouteContext, PathRouteContext } from "./LinkMenu";
import { ScheduledEmailText } from "./ScheduledEmailText";
import { describeRef } from "./useRefDetails";

// The newest message the user sent (sent or queued), so the transcript can follow it.
export function lastSentId(chat: Chat) {
  const queued = chat.queuedMessages?.at(-1);
  if (queued) return queued.id;
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const message = chat.messages[i];
    if (message.role === "user" && !message.eventLabel) return message.id;
  }
  return undefined;
}

const EMPTY_TOOLS: readonly ToolActivityEntry[] = [];

function sameActivityEntries(a: readonly ToolActivityEntry[], b: readonly ToolActivityEntry[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.messageId !== y.messageId ||
      x.name !== y.name ||
      x.status !== y.status ||
      x.startedAt !== y.startedAt ||
      x.finishedAt !== y.finishedAt ||
      x.agentId !== y.agentId ||
      x.jobId !== y.jobId ||
      x.jobCommand !== y.jobCommand ||
      x.folderMove?.kind !== y.folderMove?.kind ||
      x.folderMove?.folder !== y.folderMove?.folder ||
      x.folderMove?.branch !== y.folderMove?.branch ||
      Boolean(x.scheduleCard) !== Boolean(y.scheduleCard) ||
      x.plannerChange?.decisionId !== y.plannerChange?.decisionId ||
      x.plannerChange?.change.state !== y.plannerChange?.change.state ||
      Boolean(x.plannerCard) !== Boolean(y.plannerCard)
    )
      return false;
    if (
      (x.scheduleCard || x.plannerCard || x.plannerChange) &&
      (JSON.stringify(x.scheduleCard) !== JSON.stringify(y.scheduleCard) ||
        JSON.stringify(x.plannerCard) !== JSON.stringify(y.plannerCard) ||
        JSON.stringify(x.plannerChange) !== JSON.stringify(y.plannerChange))
    )
      return false;
  }
  return true;
}

/**
 * What the state holds if it already says this, else the new list. The list is read again on every change and each time a chat is
 * opened, and most often says what it said (an empty list is read as empty for any chat, so it needs no state of its own).
 */
const sameActivity =
  (chatId: string, entries: ToolActivityEntry[]) =>
  (
    previous: { chatId: string; entries: ToolActivityEntry[] } | undefined,
  ): { chatId: string; entries: ToolActivityEntry[] } =>
    previous &&
    (previous.chatId === chatId || entries.length === 0) &&
    sameActivityEntries(previous.entries, entries)
      ? previous
      : { chatId, entries };

/** The tool calls of one chat, by the message that made them, kept current while the chat runs. Asked for the chat it is given, so an agent in the inspector has its own. */
export function useToolsByMessage(chatId: string | undefined) {
  const [activity, setActivity] = React.useState<{
    chatId: string;
    entries: ToolActivityEntry[];
  }>();
  React.useEffect(() => {
    if (!chatId) return;
    let live = true;
    let request = 0;
    const refresh = async () => {
      const current = ++request;
      try {
        const entries = await window.jai.toolActivity(chatId);
        if (live && current === request) setActivity(sameActivity(chatId, entries));
      } catch {
        if (live && current === request) setActivity(sameActivity(chatId, []));
      }
    };
    const unsubscribe = window.jai.onChange((event) => {
      // A schedule card's state is its question's: answered or stopped, it changes with the decision.
      if (event.chatId === chatId && (event.type === "tool-activity" || event.type === "decision"))
        void refresh();
    });
    void refresh();
    return () => {
      live = false;
      unsubscribe();
    };
  }, [chatId]);
  return React.useMemo(() => {
    const grouped = new Map<string, ToolActivityEntry[]>();
    if (chatId && activity?.chatId === chatId) {
      for (const entry of activity.entries) {
        const entries = grouped.get(entry.messageId);
        if (entries) entries.push(entry);
        else grouped.set(entry.messageId, [entry]);
      }
    }
    return grouped;
  }, [chatId, activity]);
}

type MessageRowProps = {
  chatId: string;
  chatRole: Chat["role"];
  scheduledFirstMessage: boolean;
  message: Chat["messages"][number];
  isLast: boolean;
  messageTools: readonly ToolActivityEntry[];
  thumbs: Record<string, string> | undefined;
  renderSentRefs: (refs: readonly Ref[] | undefined, chatId: string) => React.ReactNode;
  openRouteDetails: (chatId: string, messageId: string) => void;
  openAttachmentPreview: (
    chatId: string,
    item: ReturnType<typeof toTranscriptAttachment>,
    trigger: HTMLElement,
  ) => void;
  returnFocus: React.RefObject<HTMLElement | null>;
};

const MessageRow = React.memo(function MessageRow({
  chatId,
  chatRole,
  scheduledFirstMessage,
  message,
  isLast,
  messageTools,
  thumbs,
  renderSentRefs,
  openRouteDetails,
  openAttachmentPreview,
  returnFocus,
}: MessageRowProps) {
  // A reply that went on in a fresh turn is not an answer: its checkpoint is one line, and the answer comes further down.
  const compacted = message.metrics?.continued
    ? splitCheckpoint(message.content ?? "", message.metrics.checkpointAt)
    : null;
  const user = message.role === "user" && !message.eventLabel;
  // A message the user gave to the running turn sits above the reply it went into; the caption says why it is there.
  const footer = message.sentNow ? (
    <span className="mq-state">Sent now</span>
  ) : (
    message.route &&
    !compacted && (
      <Button
        variant="ghost"
        className="ws-route"
        onClick={(e) => {
          returnFocus.current = e.currentTarget;
          openRouteDetails(chatId, message.id);
        }}
      >
        {message.route.model} · View route details
      </Button>
    )
  );
  const messageAttachments = message.attachments?.length
    ? message.attachments.map((a) => toTranscriptAttachment(a, thumbs?.[a.id]))
    : undefined;
  // What an agent sent is one card: its text is read in the Agents pane, not here.
  const note = message.sender === "agent" ? message.agentNote : undefined;
  const hasBody = Boolean(
    note ||
    message.eventLabel ||
    message.decisionAnswer ||
    messageTools.length > 0 ||
    message.content ||
    message.refs?.length ||
    message.error,
  );
  const nonPlannerTools =
    messageTools.length > 0
      ? messageTools.filter((entry) => !entry.plannerCard && !entry.plannerChange)
      : EMPTY_TOOLS;
  return (
    <ChatTranscriptItem
      id={message.id}
      user={user}
      footer={footer}
      attachments={messageAttachments}
      onPreviewAttachment={(item, trigger) => openAttachmentPreview(chatId, item, trigger)}
    >
      {hasBody ? (
        <>
          {note && <AgentNoticeItem message={message} />}
          {!note &&
            message.eventLabel &&
            (() => {
              // The first line names the sender; what follows (an agent's evidence) is its own markdown.
              const [head, ...rest] = message.eventLabel.split("\n");
              const detail = rest.join("\n").trim();
              return (
                <>
                  <strong className="ws-event-label">{head}</strong>
                  {detail && <ChatMarkdown content={detail} />}
                </>
              );
            })()}
          {message.decisionAnswer && (
            <strong className="ws-decision-answer">{message.decisionAnswer.question}</strong>
          )}
          {message.decisionAnswer?.note && (
            <span className="ss-note">{message.decisionAnswer.note}</span>
          )}
          {message.metrics?.folderLost && (
            <FolderMove kind="gone" folder={message.metrics.folderLost} />
          )}
          {/* A completed calendar_read or todo_read is a card of the Planner, drawn live; the trace line would say it twice. */}
          {nonPlannerTools.length > 0 && (
            <ToolActivity entries={nonPlannerTools as ToolActivityEntry[]} chatId={chatId} />
          )}
          {messageTools.length > 0 && (
            <>
              <PlannerCards entries={messageTools as ToolActivityEntry[]} />
              <PlannerChanges entries={messageTools as ToolActivityEntry[]} chatId={chatId} />
              {messageTools.map(
                (entry) => entry.folderMove && <FolderMove key={entry.id} {...entry.folderMove} />,
              )}
              {messageTools.map(
                (entry) =>
                  entry.scheduleCard && (
                    <ScheduleCardEntry
                      key={entry.id}
                      card={entry.scheduleCard}
                      routes={[]}
                      onOpenSchedule={openScheduleFromCard}
                    />
                  ),
              )}
              <AgentRefStrip entries={messageTools as ToolActivityEntry[]} />
              <JobRefStrip entries={messageTools as ToolActivityEntry[]} />
            </>
          )}
          {user ? (
            <>
              {renderSentRefs(message.refs, chatId)}
              {message.content &&
                (scheduledFirstMessage ? (
                  <ScheduledEmailText text={message.content} />
                ) : (
                  <SentMarkdown content={message.content} />
                ))}
            </>
          ) : compacted ? (
            <>
              {compacted.said && <ChatMarkdown content={compacted.said} />}
              <Compacted checkpoint={compacted.checkpoint} />
            </>
          ) : message.content && !note ? (
            <ChatMarkdown content={message.content} streaming={message.status === "streaming"} />
          ) : null}
          {message.error && (
            <p role="alert" dir="auto">
              {message.error}
            </p>
          )}
          {message.error && message.metrics?.accountEnd && chatRole !== "agent" && isLast && (
            <OtherAccount
              chatId={chatId}
              replyId={message.id}
              ended={message.metrics.accountEnd.account}
            />
          )}
        </>
      ) : undefined}
    </ChatTranscriptItem>
  );
});

/**
 * A chat's conversation as transcript items: what was said, what the tools did, what it does now (JAI's face and a few words), the
 * messages waiting, and the open question. The open chat and an agent in the inspector both draw it, from `first` on when a long
 * chat shows only its latest messages. It reads the chat it is given and the thumbnails of that chat; what reaches back into the
 * app (a dialog, an error) comes through the shell.
 */
export const ConversationItems = React.memo(function ConversationItems({
  chat: c,
  tools,
  first = 0,
  scheduleDiscussion = false,
}: {
  chat: Chat;
  scheduleDiscussion?: boolean;
  tools: Map<string, ToolActivityEntry[]>;
  /** The index of the first message to draw: the ones before it are not on screen (TranscriptWindow.tsx). */
  first?: number;
}) {
  const {
    answering,
    setAnswering,
    setError,
    openRouteDetails,
    openAttachmentPreview,
    returnFocus,
    queue,
    openChat,
  } = useSessionShell();
  const openPath = React.useContext(PathRouteContext);
  const links = React.useContext(LinkRouteContext);
  const planner = React.useContext(PlannerActionsContext);
  const sentRefs = React.useCallback(
    (refs: readonly Ref[] | undefined, chatId: string) =>
      refs?.length ? (
        <SentRefs
          refs={refs}
          describe={describeRef}
          onOpen={(ref) => {
            if (ref.kind === "chat") openChat(ref.chatId);
            else if (ref.kind === "todo") planner.openTodos?.();
            else if (ref.kind === "event") {
              if (ref.day) planner.openFull?.("day", ref.day);
            }
            // As a path link does: a file shows in the Files preview, a folder in the tree.
            else if (ref.kind === "file" || ref.kind === "folder") openPath(chatId, ref.path);
            // An element's page: a web page opens in the Browser, a file on this Mac in the Files preview.
            else if (ref.kind === "element") {
              if (/^file:/i.test(ref.url)) {
                try {
                  openPath(chatId, decodeURIComponent(new URL(ref.url).pathname));
                } catch {
                  /* not an address */
                }
              } else links.open(ref.url);
            }
          }}
        />
      ) : null,
    [openChat, planner, openPath, links],
  );
  const thumbs = useChatThumbs(c.id);
  // What the chat does now, said at the end of the transcript (JaiFace.tsx): the reply's own calls are above its text.
  const working = workingOf(c, tools);
  const queueActions = React.useMemo<QueueActions>(
    () => ({
      sendNow: (eventId) => queue.sendNow(c.id, eventId),
      undoSendNow: (eventId) => queue.undoSendNow(c.id, eventId),
      edit: (eventId, text) => queue.edit(c.id, eventId, text),
      hold: (eventId, held) => queue.hold(c.id, eventId, held),
      remove: (eventId) => queue.remove(c.id, eventId),
    }),
    [queue, c.id],
  );
  const visible = first > 0 ? c.messages.slice(first) : c.messages;
  const lastMessage = c.messages.at(-1);
  return (
    <>
      {visible.map((message, i) => {
        // JAI's note to the model after a compaction: the line in the reply before it says as much, also when a message came in between.
        if (message.continues) {
          let at = first + i - 1;
          while (at >= 0 && c.messages[at]!.role !== "assistant") at--;
          const reply = c.messages[at];
          if (!reply || reply.metrics?.continued) return null;
        }
        return (
          <MessageRow
            key={message.id}
            chatId={c.id}
            chatRole={c.role}
            scheduledFirstMessage={!scheduleDiscussion && Boolean(c.scheduleId) && first + i === 0}
            message={message}
            isLast={message === lastMessage}
            messageTools={tools.get(message.id) ?? EMPTY_TOOLS}
            thumbs={message.attachments?.length ? thumbs : undefined}
            renderSentRefs={sentRefs}
            openRouteDetails={openRouteDetails}
            openAttachmentPreview={openAttachmentPreview}
            returnFocus={returnFocus}
          />
        );
      })}
      {working && working.state !== "waits" && (
        <WorkingLine state={working.state} words={working.words} n={working.n} />
      )}
      {c.queuedMessages?.map((message) => {
        const queuedAttachments = (message.attachments ?? []).map((a) =>
          toTranscriptAttachment(a, thumbs[a.id]),
        );
        if (message.state)
          return (
            <QueuedMessage
              key={message.id}
              id={message.id}
              text={message.content ?? ""}
              attachments={queuedAttachments.length ? queuedAttachments : undefined}
              onPreviewAttachment={(item, trigger) => openAttachmentPreview(c.id, item, trigger)}
              state={message.state}
              references={sentRefs(message.refs, c.id)}
              hold={
                c.decision
                  ? "question"
                  : c.status === "running" && queuedAttachments.length
                    ? "files"
                    : undefined
              }
              actions={queueActions}
            />
          );
        return (
          <ChatTranscriptItem
            key={message.id}
            id={message.id}
            user
            queued
            attachments={queuedAttachments.length ? queuedAttachments : undefined}
            onPreviewAttachment={(item, trigger) => openAttachmentPreview(c.id, item, trigger)}
          >
            <span className="mm-queued-label">Waiting</span>
            {sentRefs(message.refs, c.id)}
            {message.decisionAnswer && (
              <strong className="ws-decision-answer">{message.decisionAnswer.question}</strong>
            )}
            {message.content}
          </ChatTranscriptItem>
        );
      })}
      {/* A skill card asks where a question does, with the file it saves (docs/design/settings-skills.md). */}
      {c.decision?.card === "skill" && c.decision.skill && (
        <SkillCard
          key={c.decision.id}
          decision={{ id: c.decision.id, options: c.decision.options, skill: c.decision.skill }}
          busy={answering === c.decision.id}
          onAnswer={(option) => {
            const id = c.decision!.id;
            setAnswering(id);
            window.jai.answerDecision(id, option).catch((e) => {
              setAnswering(null);
              setError(String(e.message || e));
            });
          }}
        />
      )}
      {/* A schedule card asks in the agent's message: no question card under it. */}
      {c.decision && !c.decision.card && (
        <div className="ws-decision" role="group" aria-label="Question">
          <p>
            <strong>{c.decision.question}</strong>
          </p>
          {c.decision.options.map((option, index) => (
            <Button
              key={index}
              variant="outline"
              disabled={answering === c.decision!.id}
              onClick={() => {
                setAnswering(c.decision!.id);
                window.jai.answerDecision(c.decision!.id, index).catch((e) => {
                  setAnswering(null);
                  setError(String(e.message || e));
                });
              }}
            >
              <span>
                {option}
                {index === c.decision!.recommended && <em> · Recommended</em>}
              </span>
            </Button>
          ))}
        </div>
      )}
      {working?.state === "waits" && <WorkingLine state="waits" words={working.words} />}
    </>
  );
});

/** The skill card, wired: its buttons answer by their labels, whatever order the engine stored the options in. */
function SkillCard({
  decision,
  busy,
  onAnswer,
}: {
  decision: {
    id: string;
    options: string[];
    skill: NonNullable<NonNullable<Chat["decision"]>["skill"]>;
  };
  busy: boolean;
  onAnswer: (option: number) => void;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const [picked, setPicked] = React.useState<number | null>(null);
  const save = decision.options.indexOf("Save");
  const dontSave = decision.options.findIndex((_, index) => index !== save);
  return (
    <SkillSaveCard
      proposal={decision.skill}
      expanded={expanded}
      busy={busy}
      saving={busy && picked === save}
      onToggle={() => setExpanded((open) => !open)}
      onSave={save >= 0 ? () => (setPicked(save), onAnswer(save)) : undefined}
      onDontSave={dontSave >= 0 ? () => (setPicked(dontSave), onAnswer(dontSave)) : undefined}
    />
  );
}
