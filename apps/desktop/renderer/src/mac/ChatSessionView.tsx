import * as React from "react";
import { modelKey } from "@jai/plugin-api/models";
import type { Ref } from "@jai/plugin-api/refs";
import { QuoteDialog, RefChips } from "./Refs";
import { describeMessages, QuoteLayer } from "./QuoteLayer";
import { addRef, newRefId, removeRef, replaceRef } from "./refStore";
import { PLANNER_DRAG } from "./Planner";
import { describeRef, useRefErrors } from "./useRefDetails";
import { useRefPicker } from "./useRefPicker";
import { ChatPromptInput } from "./ChatPromptInput";
import { useComposerMic } from "./ComposerMic";
import { useComposerScreen } from "./ComposerScreen";
import { agentStore } from "./agentStore";
import { countWork } from "./Permissions";
import { ChatTranscript } from "./ChatTranscript";
import { ConversationItems, lastSentId, useToolsByMessage } from "./ConversationItems";
import { ReportsInbox, showsResume } from "./ReportsInbox";
import { modelLabel } from "./ModelSelect";
import { PausedNotice, type ShownPause } from "./MessageQueue";
import { useSessionShell } from "./SessionShell";
import { useComposer } from "./useComposer";
import { cleanIpcErrorMessage, prioritizeImageAttachments } from "./attachmentHelpers";
import {
  chatStore,
  chatWithoutTranscript,
  useChatSummary,
  useLoadFailure,
  useLoadedChat,
  type Chat,
} from "./chatStore";
import { benchRender } from "./bench";
import { thumbStore } from "./thumbStore";
import { onScreen } from "./visible";
import { forgetTranscriptWindow, useTranscriptWindow } from "./TranscriptWindow";

type ScrollPosition = { top: number; atEnd: boolean };
/** Where the person left each chat's transcript, kept while the window lives (a chat that was open is open again where it was). */
const scrollPositions = new Map<string, ScrollPosition>();
/** The chat was deleted: where it was scrolled to goes with it. */
export const forgetScrollPosition = (chatId: string) => {
  scrollPositions.delete(chatId);
  forgetTranscriptWindow(chatId);
};

/** Set as a chat's page goes away with focus in its composer, for the page that takes its place in the same commit. */
let focusCarried = false;

function transcriptPosition(viewport: HTMLDivElement): ScrollPosition {
  const { scrollTop, scrollHeight, clientHeight } = viewport;
  return { top: scrollTop, atEnd: scrollHeight - scrollTop - clientHeight <= 8 };
}

/**
 * The transcript of a chat that has been read, and where it is scrolled to. It is drawn under its chat's id (the key), so it mounts
 * when the transcript arrives or the chat changes: a chat that was shown before opens where it was left, and one that was not
 * opens at its end, where its latest message is.
 */
function SessionTranscript({
  chat,
  tools,
  scheduleDiscussion,
}: {
  chat: Chat;
  scheduleDiscussion: boolean;
  tools: React.ComponentProps<typeof ConversationItems>["tools"];
}) {
  const { error } = useSessionShell();
  const viewportRef = React.useRef<HTMLDivElement>(null);
  // Decided once, as the transcript mounts: a chat left at its end, or never opened, opens at its end and stays there while its
  // messages settle to their sizes (the ones not drawn yet are estimated, and what they come to moves the end). One left anywhere else
  // opens where it was, which is restored below.
  const [startAt] = React.useState<"start" | "end">(() => {
    const saved = scrollPositions.get(chat.id);
    return saved && !saved.atEnd ? "start" : "end";
  });
  // A long chat draws its latest messages (TranscriptWindow.tsx); the window is as long as it was, and the position below is its own.
  const messageWindow = useTranscriptWindow({
    chatId: chat.id,
    total: chat.messages.length,
    viewportRef,
    leftAtEnd: startAt === "end",
  });
  React.useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const saved = scrollPositions.get(chat.id);
    if (saved && !saved.atEnd) viewport.scrollTop = saved.top;
    scrollPositions.set(chat.id, transcriptPosition(viewport));
  }, [chat.id]);
  return (
    <>
      <ChatTranscript
        viewportRef={viewportRef}
        defaultScrollPosition={startAt}
        prependHeader={messageWindow.header}
        preserveScrollOnPrepend={messageWindow.preserveScrollOnPrepend}
        announceAdditions={messageWindow.announceAdditions}
        placeOnReveal={(scrollToStart) => {
          const viewport = viewportRef.current;
          const saved = scrollPositions.get(chat.id);
          if (!viewport || !saved || saved.atEnd) return;
          scrollToStart({ behavior: "auto" });
          viewport.scrollTop = saved.top;
        }}
        followToken={lastSentId(chat)}
        live={chat.status === "running"}
        onScroll={(e) => {
          scrollPositions.set(chat.id, transcriptPosition(e.currentTarget));
        }}
      >
        {!chat.messages.length && (
          <div className="chatempty">
            <strong>What’s on your mind?</strong>Start a conversation with JAI.
          </div>
        )}
        <ConversationItems
          chat={chat}
          tools={tools}
          first={messageWindow.first}
          scheduleDiscussion={scheduleDiscussion}
        />
        {/* A reply that failed already says why; the failed send's error is shown only when it says something else. */}
        {error && error !== chat.messages.at(-1)?.error && <p role="alert">{error}</p>}
      </ChatTranscript>
      <QuoteLayer chatId={chat.id} root={viewportRef} describe={describeMessages} />
    </>
  );
}

/**
 * The open chat as a person meets it: its reports strip, its transcript and its composer, which holds Stop. It is the one
 * reader of the chat's transcript, so a reply that streams draws this and nothing above it. It reads the chat's summary, its full
 * copy (read when the chat is shown) and its drafts, thumbnails and tool activity from the stores; what belongs to the whole app comes
 * through the shell.
 */
export function ChatSessionView({
  chatId,
  empty,
  placeholder,
  scheduleDiscussion = false,
}: {
  chatId: string;
  /** Drawn in place of the transcript while the chat has no messages (a schedule's chat: what to ask). */
  empty?: React.ReactNode;
  /** The composer's words while nothing is typed and no card asks. */
  placeholder?: string;
  /** The schedule’s own chat, not an automated run. */
  scheduleDiscussion?: boolean;
}) {
  if (typeof __JAI_BENCH__ !== "undefined" && __JAI_BENCH__) benchRender("ChatSessionView");
  const section = React.useRef<HTMLElement>(null);
  const shell = useSessionShell();
  const summary = useChatSummary(chatId);
  const chat = useLoadedChat(chatId);
  const failure = useLoadFailure(chatId);
  const tools = useToolsByMessage(chatId);
  const {
    error,
    stoppingReply,
    resumingInbox,
    stopReply,
    resumeInbox,
    queue,
    resumingQueue,
    pickAttachments,
    removeAttachment,
    addFiles,
    openAttachmentPreview,
  } = shell;
  // However the chat became the open one (a click, a deletion that left it next), its transcript is read. A click on
  // the chat that is already open reads it again if the last read failed (the shell's selectChat), which is not a change of id.
  React.useEffect(() => {
    chatStore.loadChat(chatId).catch(() => {});
  }, [chatId]);
  // The images the chat shows, newest first. A delta changes the chat's copy and not these, so they are the same list until an image
  // comes or goes, and the thumbnails are asked for then and not on every delta.
  const wanted = prioritizeImageAttachments(chat);
  const wantedKey = wanted.map((att) => `${att.id}:${att.mimeType}`).join("\n");
  // The list of the render that first had this key is the one kept.
  const imageAttachments = React.useMemo(() => wanted, [wantedKey]);
  React.useEffect(() => {
    if (chat?.id) thumbStore.want(chat.id, imageAttachments);
  }, [chat?.id, imageAttachments]);
  // While the transcript is read, the composer works from the summary, so typing is not lost; sending waits for the full copy.
  const composerChat = React.useMemo(
    () => chat ?? (summary ? chatWithoutTranscript(summary) : undefined),
    [chat, summary],
  );
  const composer = useComposer(composerChat, shell, chat !== undefined);
  // Dictation into this composer (docs/design/voice-mic.md): words land in the draft, Send waits for the last of them.
  const mic = useComposerMic({
    chatId: summary?.id,
    draft: composer.draft,
    onDraftChange: composer.updateDraft,
    onSend: composer.send,
  });
  // Attach screen (docs/design/fullscreen-overlay.md): a button beside Attach files when the app has the bridge, and its notices.
  const screen = useComposerScreen({
    chatId: summary?.id,
    api: window.jai.screen,
    permissions: window.jai.permissions,
    working: () => countWork(chatStore.getSummaries(), agentStore.all()),
    hasPicture: composer.composerAttachments.some((item) => item.source === "screen"),
  });
  // Focus in this chat's composer goes with the person to the next chat's: a page that is hidden loses it, and a keyboard
  // switch (a shortcut) would leave the next chat's composer without it.
  React.useLayoutEffect(() => {
    const mine = section.current;
    if (!mine) return;
    const at = document.activeElement;
    if (focusCarried && (!at || at === document.body || !onScreen(at)))
      mine.querySelector<HTMLTextAreaElement>(".ws-composer textarea")?.focus();
    return () => {
      const at = document.activeElement;
      focusCarried =
        at instanceof HTMLElement && mine.contains(at) && at.closest(".ws-composer") !== null;
      requestAnimationFrame(() => (focusCarried = false));
    };
  }, []);
  const picker = useRefPicker({ chatId, draft: composer.draft, onDraftChange: mic.changeDraft });
  const refErrors = useRefErrors(chatId, composer.draftRefs);
  const [editing, setEditing] = React.useState<Extract<Ref, { kind: "quote" }> | null>(null);
  // Another chat closes the quote being edited; a page coming back on screen (kept mounted) keeps it.
  const editedIn = React.useRef(chatId);
  React.useEffect(() => {
    if (editedIn.current === chatId) return;
    editedIn.current = chatId;
    setEditing(null);
  }, [chatId]);
  if (!summary) return null;
  const latestMessage = chat?.messages.at(-1);
  const streamingReplyId =
    chat?.status === "running" &&
    latestMessage?.role === "assistant" &&
    latestMessage.status === "streaming"
      ? latestMessage.id
      : undefined;
  // The waiting messages are paused (docs/design/message-queue.md): the strip says why while any wait. A usage limit draws nothing: what
  // is typed goes at once, and what waited goes when a turn ends normally or the limit resets.
  const paused: ShownPause | null =
    chat?.queuePaused === "limited" ? null : (chat?.queuePaused ?? null);
  const waiting = chat?.queuedMessages?.some((message) => message.state) ?? false;
  const running = summary.status === "running";
  const resumeQueue = () => {
    void queue.resume(summary.id).then(() => {
      // This chat's own composer: a schedule's chat beside its page has one too.
      section.current?.querySelector<HTMLTextAreaElement>(".ws-composer textarea")?.focus();
    });
  };
  return (
    <section className="ws-session" ref={section}>
      {paused && waiting && (
        <div className="ws-strips">
          <PausedNotice
            reason={paused}
            onResume={resumeQueue}
            resuming={resumingQueue === summary.id}
          />
        </div>
      )}
      {chat && empty && !chat.messages.length && !chat.queuedMessages?.length ? (
        <>
          {empty}
          {error && <p role="alert">{error}</p>}
        </>
      ) : chat ? (
        <SessionTranscript
          key={chat.id}
          chat={chat}
          tools={tools}
          scheduleDiscussion={scheduleDiscussion}
        />
      ) : (
        // The transcript of a chat that has not been read yet: the transcript's own place with nothing in it (and no empty state,
        // which would say the chat has no messages), so the title, the sidebar and the composer do not move. When the read failed
        // it is not waited for any more: the reason is there, and choosing the chat again reads it again.
        <div className="ws-transcript ws-messages" aria-busy={failure ? undefined : "true"}>
          {failure !== undefined && <p role="alert">{cleanIpcErrorMessage(failure)}</p>}
          {error && <p role="alert">{error}</p>}
        </div>
      )}
      {showsResume(summary.inbox, resumingInbox === summary.id) && (
        <div className="ws-above-composer">
          <ReportsInbox
            inbox={summary.inbox}
            onResume={() => void resumeInbox(summary.id)}
            resuming={resumingInbox === summary.id}
          />
        </div>
      )}
      {/* An event or a todo dragged from the Planner onto the box becomes a chip. */}
      <div
        className="ref-dock"
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes(PLANNER_DRAG)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }}
        onDrop={(e) => {
          const data = e.dataTransfer.getData(PLANNER_DRAG);
          if (!data) return;
          e.preventDefault();
          try {
            addRef(summary.id, { ...JSON.parse(data), id: newRefId() });
          } catch {
            /* not one of ours */
          }
        }}
      >
        {picker.list}
        <ChatPromptInput
          chatId={summary.id}
          assist={picker.assist}
          references={
            composer.draftRefs.length > 0 && (
              <RefChips
                refs={composer.draftRefs}
                errors={refErrors}
                describe={describeRef}
                onRemove={(refId) => removeRef(summary.id, refId)}
                onEditQuote={(ref) => ref.kind === "quote" && setEditing(ref)}
              />
            )
          }
          referencesKey={composer.draftRefs.map((ref) => ref.id).join("\n")}
          draft={composer.draft}
          onDraftChange={mic.changeDraft}
          onSend={() => mic.send()}
          onSendNow={() => mic.send({ now: true })}
          dictation={mic.dictation}
          sendLabel={!summary.decision && running ? "Queue message" : "Send message"}
          canSend={composer.sendReady && !Object.keys(refErrors).length}
          placeholder={
            summary.decision?.card === "skill"
              ? "Choose above, or reply without saving"
              : summary.decision
                ? "Answer, or ask something else"
                : placeholder
          }
          routes={composer.pickerRoutes}
          disabledModel={composer.olderPin ? modelKey(composer.olderPin) : undefined}
          unavailableModel={
            composer.hiddenPin && composer.olderPin
              ? `${modelLabel(composer.olderPin)} (not offered)`
              : composer.preferred !== "automatic" && !composer.pinned
                ? composer.coolingPin
                  ? "Saved model cooling down"
                  : "Saved model unavailable"
                : undefined
          }
          modelValue={composer.modelValue}
          onModelChange={composer.setPreferred}
          effortLevels={composer.effortLevels}
          effortValue={composer.effort}
          onEffortChange={composer.setEffort}
          attachments={composer.composerAttachments}
          onAttachClick={() => {
            void pickAttachments(summary.id);
          }}
          onRemoveAttachment={(attachmentId) => {
            void removeAttachment(summary.id, attachmentId);
          }}
          // A screen picture opens large before it is sent.
          onPreviewAttachment={(item, trigger) =>
            openAttachmentPreview(
              summary.id,
              {
                id: item.id,
                kind: item.kind,
                name: item.name,
                sizeLabel: item.sizeLabel,
                thumbnailUrl: item.thumbnailUrl,
              },
              trigger,
            )
          }
          screen={screen}
          onAddFiles={(files) => {
            void addFiles(summary.id, files);
          }}
          compatibilityWarning={composer.compatibilityWarning}
          validationNotice={composer.validationNotice}
          stop={
            streamingReplyId
              ? {
                  onStop: () => void stopReply(summary.id, streamingReplyId),
                  stopping: stoppingReply === streamingReplyId,
                }
              : undefined
          }
        />
      </div>
      {editing && (
        <QuoteDialog
          editing
          text={editing.text}
          from={editing.from}
          code={editing.from.type === "file" && Boolean(editing.from.lines)}
          comment={editing.comment}
          onCancel={() => setEditing(null)}
          onAdd={(comment) => {
            replaceRef(summary.id, {
              ...editing,
              comment: comment.trim() ? comment : undefined,
            });
            setEditing(null);
          }}
        />
      )}
    </section>
  );
}
