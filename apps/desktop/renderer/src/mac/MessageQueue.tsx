import * as React from "react";
import { CircleAlert, CirclePause, Ellipsis } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import type { PauseReason } from "@jai/chat-state/types";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@jai/ui/components/ui/dropdown-menu";
import type { TranscriptAttachment } from "./AttachmentUI";
import { ChatTranscriptItem } from "./ChatTranscript";

/**
 * The message queue (docs/design/message-queue.md). A message the user sends while a chat works waits here, in the transcript where it
 * will land: Send Now gives it to the running turn at its next step (or starts a turn), ⋯ edits or removes it. The strip above the
 * transcript says when the waiting messages are paused, and why.
 */

/** What a waiting message is doing: waiting its turn, open for editing, or handed to the running turn and not taken yet. */
export type QueueState = "waiting" | "editing" | "going";
/** Why Send Now is not offered: files cannot go into a running turn, and a message sent while a question is open would answer it. */
export type SendNowHold = "files" | "question";
/** Why the queue is not sending (the engine's `queuePaused`). */
export type { PauseReason };
/** The pauses the strip names. A usage limit has none: what is typed goes at once. */
export type ShownPause = Exclude<PauseReason, "limited">;

const holdText: Record<SendNowHold, string> = {
  files: "Files go in after this reply",
  question: "Answer the question first",
};
const stateLabel: Record<QueueState, string> = {
  waiting: "Waiting",
  editing: "Editing",
  going: "Goes in at the next step",
};
/** The start of a message, for the names of its buttons: several waiting messages must not all announce the same name. */
export const queuedName = (text: string) => {
  const line = (text.split("\n")[0] ?? "").trim();
  return line.length > 36 ? line.slice(0, 36).trimEnd() + "…" : line || "message with files";
};
/** A long message shows three lines and Show More. */
export const isLong = (text: string) => text.split("\n").length > 3 || text.length > 280;

/**
 * Where focus goes when a waiting message leaves the queue (sent, taken or removed) while focus was on it: the next waiting message's
 * Send Now, else the first one's, else the composer.
 */
export function focusAfterQueued(row: HTMLElement | null) {
  nextQueuedFocus(row)?.focus();
}
/** What focusAfterQueued focuses, read while the row is still in the page (its place among the others is known only then). */
export function nextQueuedFocus(row: HTMLElement | null): HTMLElement | null {
  const root = row?.ownerDocument ?? document;
  const sends = [...root.querySelectorAll<HTMLButtonElement>("[data-queue-send]")].filter(
    (button) => !row?.contains(button) && !button.disabled,
  );
  const next =
    sends.find(
      (button) => row && row.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING,
    ) ?? sends[0];
  return next ?? root.querySelector<HTMLTextAreaElement>(".ws-composer textarea");
}

const noActions: QueueActions = {
  sendNow: async () => {},
  undoSendNow: async () => {},
  edit: async () => false,
  hold: () => {},
  remove: async () => {},
};

/** A state a design board draws at rest (DesignPreview): the editor open, the menu open, or keyboard focus on one control. */
export type QueuedPreview = {
  editing?: boolean;
  menuOpen?: boolean;
  menuContainer?: HTMLElement | null;
  focus?: "send" | "more";
};

export type QueueActions = {
  sendNow(eventId: string): Promise<void>;
  undoSendNow(eventId: string): Promise<void>;
  edit(eventId: string, text: string): Promise<boolean>;
  hold(eventId: string, held: boolean): void;
  remove(eventId: string): Promise<void>;
};

/** A message that waits for its turn: the user's bubble, marked Waiting, with Send Now and a ⋯ menu (Edit, Remove). */
export function QueuedMessage({
  id,
  text,
  attachments,
  onPreviewAttachment,
  references,
  state: engineState = "waiting",
  hold,
  actions = noActions,
  preview,
}: {
  id: string;
  text: string;
  attachments?: TranscriptAttachment[];
  onPreviewAttachment?: (item: TranscriptAttachment, trigger: HTMLElement) => void;
  /** The message's refs, above its words. */
  references?: React.ReactNode;
  state?: "waiting" | "going";
  hold?: SendNowHold;
  actions?: QueueActions;
  preview?: QueuedPreview;
}) {
  const [editing, setEditing] = React.useState(preview?.editing ?? false);
  const [expanded, setExpanded] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const rowRef = React.useRef<HTMLDivElement>(null);
  const editRef = React.useRef<HTMLTextAreaElement>(null);
  const moreRef = React.useRef<HTMLButtonElement>(null);
  const undoRef = React.useRef<HTMLButtonElement>(null);
  // Where focus goes once the row has drawn its next state: Undo after Send Now, ⋯ after Save or Cancel.
  const focusNext = React.useRef<"undo" | "more" | null>(null);
  // Edit and Remove move focus themselves (to the editor, to the next message); Escape returns it to ⋯.
  const menuMovesFocus = React.useRef(false);
  const state: QueueState = editing ? "editing" : engineState;
  const name = queuedName(text);
  const long = isLong(text);

  React.useLayoutEffect(() => {
    if (focusNext.current === "undo" && state === "going") undoRef.current?.focus();
    if (focusNext.current === "more" && state === "waiting") moreRef.current?.focus();
    if (state === "editing" && !preview) {
      editRef.current?.focus();
      editRef.current?.select();
    }
    focusNext.current = null;
  }, [state]);
  // The queue does not send a message that is open for editing; one taken or removed meanwhile closes the editor.
  const holdRef = React.useRef(actions.hold);
  holdRef.current = actions.hold;
  React.useEffect(() => {
    if (!editing) return;
    holdRef.current(id, true);
    return () => holdRef.current(id, false);
  }, [editing, id]);
  // A message that leaves the queue while focus is on it hands focus on (to the next Send Now, or the composer).
  React.useLayoutEffect(() => {
    const row = rowRef.current;
    return () => {
      if (row?.contains(row.ownerDocument.activeElement)) {
        const next = nextQueuedFocus(row);
        queueMicrotask(() => next?.focus());
      }
    };
  }, []);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
    } finally {
      setBusy(false);
    }
  };
  const save = () => {
    const value = editRef.current?.value ?? text;
    if (value === text) {
      focusNext.current = "more";
      setEditing(false);
      return;
    }
    void run(async () => {
      if (await actions.edit(id, value)) {
        focusNext.current = "more";
        setEditing(false);
      }
    });
  };
  const cancel = () => {
    focusNext.current = "more";
    setEditing(false);
  };

  return (
    <ChatTranscriptItem
      id={id}
      user
      queued
      attachments={attachments}
      onPreviewAttachment={onPreviewAttachment}
      footer={
        <div className="mq-actions" ref={rowRef}>
          {state === "waiting" && (
            <>
              {hold && <span className="mq-reason">{holdText[hold]}</span>}
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-queue-send=""
                data-preview={preview?.focus === "send" ? "focus" : undefined}
                disabled={Boolean(hold) || busy}
                aria-label={`Send Now: ${name}`}
                onClick={() => {
                  focusNext.current = "undo";
                  void run(() => actions.sendNow(id));
                }}
              >
                Send Now
              </Button>
              <DropdownMenu
                open={preview?.menuOpen || undefined}
                modal={preview?.menuOpen ? false : undefined}
                onOpenChange={(open) => {
                  if (open) menuMovesFocus.current = false;
                }}
              >
                <DropdownMenuTrigger
                  render={
                    <Button
                      ref={moreRef}
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`More for ${name}`}
                      data-preview={preview?.focus === "more" ? "focus" : undefined}
                    />
                  }
                >
                  <Ellipsis size={16} aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="cl-menu w-max"
                  aria-label={`More for ${name}`}
                  container={preview?.menuContainer}
                  collisionAvoidance={preview?.menuOpen ? { side: "none" } : undefined}
                  finalFocus={() => !menuMovesFocus.current}
                >
                  <DropdownMenuItem
                    onClick={() => {
                      menuMovesFocus.current = true;
                      setEditing(true);
                    }}
                  >
                    Edit
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() => {
                      menuMovesFocus.current = true;
                      const row = rowRef.current;
                      void actions.remove(id).then(() => focusAfterQueued(row));
                    }}
                  >
                    Remove
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          )}
          {state === "editing" && (
            <>
              <Button type="button" variant="ghost" size="sm" onClick={cancel}>
                Cancel
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={save}>
                Save
              </Button>
            </>
          )}
          {state === "going" && (
            <Button
              ref={undoRef}
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Undo Send Now: ${name}`}
              // Not disabled while Send Now is still answered: it takes focus as it appears (a disabled button cannot).
              onClick={() => {
                if (!busy) void run(() => actions.undoSendNow(id));
              }}
            >
              Undo
            </Button>
          )}
        </div>
      }
    >
      <span className="mm-queued-label">{stateLabel[state]}</span>
      {references}
      {state === "editing" ? (
        <textarea
          ref={editRef}
          className="mq-edit"
          aria-label="Edit waiting message"
          rows={3}
          defaultValue={text}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              cancel();
            } else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              save();
            }
          }}
        />
      ) : (
        <>
          <span className={long && !expanded ? "mq-clamp" : undefined}>{text}</span>
          {long && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="mq-more"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? "Show Less" : "Show More"}
            </Button>
          )}
        </>
      )}
    </ChatTranscriptItem>
  );
}

const pauseText: Record<ShownPause, string> = {
  stopped: "You stopped the reply.",
  failed: "The reply failed.",
  timedout: "The reply timed out.",
  question: "JAI is waiting for your answer.",
  restart: "JAI was closed while it worked.",
};

/**
 * The queue's status, in the strip above the transcript: it says the waiting messages are paused and why. A queue that waits on the
 * user's answer has no Resume, since the answer ends it; the others offer Resume, which sends the oldest waiting message now.
 */
export function PausedNotice({
  reason,
  onResume,
  resuming = false,
}: {
  reason: ShownPause;
  onResume?: () => void;
  resuming?: boolean;
}) {
  const warn = reason === "failed" || reason === "timedout";
  const Icon = reason === "stopped" || reason === "restart" ? CirclePause : CircleAlert;
  return (
    <div className={"mm-banner mq-banner" + (warn ? " mm-banner-warning" : "")} role="status">
      <Icon size={15} className="mm-banner-icon mq-banner-icon" aria-hidden="true" />
      <p className="mm-banner-text">
        <strong>Waiting messages paused.</strong> {pauseText[reason]}
      </p>
      {reason !== "question" && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="mm-banner-action"
          aria-label="Resume the waiting messages"
          disabled={resuming}
          onClick={onResume}
        >
          Resume
        </Button>
      )}
    </div>
  );
}
