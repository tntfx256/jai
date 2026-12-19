import * as React from "react";
import type { Route, RouteCooldown } from "@jai/plugin-api/contracts";
import type { TranscriptAttachment } from "./AttachmentUI";
import type { AppSettings } from "./SettingsDialog";

/**
 * What `JaiApp` keeps, and the parts of a chat's session that sit under it need: the app's models and settings, the errors and the
 * work in progress that are shown in a transcript or beside a composer, and the actions that reach back into the shell (opening a
 * dialog, an attachment). `JaiApp` provides one value, memoized: nothing in it changes with a delta or a keystroke, so a
 * reply that streams re-renders the session that shows it and not the shell around it. The functions have a stable identity.
 */
export interface SessionShell {
  // ---- State ---------------------------------------------------------------------------------------------------------------------
  routes: Route[];
  cooldowns: RouteCooldown[];
  settings: AppSettings | undefined;
  /** The last error of the open chat: shown in its transcript. */
  error: string;
  /** The reply being stopped, the chat whose inbox is being resumed, the question being answered. */
  stoppingReply: string | null;
  resumingInbox: string | null;
  answering: string | null;
  /** Attachments being read for a chat (a count each), and the reason the last attempt for a chat failed. */
  pendingIngests: Record<string, number>;
  validationErrors: Record<string, string>;

  // ---- Refs ----------------------------------------------------------------------------------------------------------------------
  /** The chat that is open now, read by what answers later. */
  activeRef: React.RefObject<string>;
  /** Chats whose latest send the engine has taken ('started' or 'queued'): a later rejection is the turn's, not the send's. */
  acked: React.RefObject<Set<string>>;
  /** Where focus goes when the dialog that is opened from here closes. */
  returnFocus: React.RefObject<HTMLElement | null>;

  // ---- Actions -------------------------------------------------------------------------------------------------------------------
  setError(message: string): void;
  setAnswering(decisionId: string | null): void;
  setChatValidationError(chatId: string, message: string | null): void;
  stopReply(id: string, replyId: string): Promise<void>;
  resumeInbox(id: string): Promise<void>;
  /** A chat's waiting messages (docs/design/message-queue.md). Edit says whether the text was saved; Remove offers Undo in a toast. */
  queue: {
    sendNow(chatId: string, eventId: string): Promise<void>;
    undoSendNow(chatId: string, eventId: string): Promise<void>;
    edit(chatId: string, eventId: string, text: string): Promise<boolean>;
    hold(chatId: string, eventId: string, held: boolean): void;
    remove(chatId: string, eventId: string): Promise<void>;
    resume(chatId: string): Promise<void>;
  };
  /** The chat whose waiting messages are being resumed. */
  resumingQueue: string | null;
  /** Opens the route dialog for one reply. The message is read from the chat's copy when the dialog shows it. */
  openRouteDetails(chatId: string, messageId: string): void;
  openAttachmentPreview(chatId: string, item: TranscriptAttachment, trigger: HTMLElement): void;
  pickAttachments(chatId: string): Promise<void>;
  removeAttachment(chatId: string, attachmentId: string): Promise<void>;
  addFiles(chatId: string, files: readonly File[] | FileList): Promise<void>;
  /** Opens a chat that a message refers to. */
  openChat(chatId: string): void;
}

export const SessionShellContext = React.createContext<SessionShell | null>(null);

/** The shell's state and actions, for what is drawn under `JaiApp`'s provider. */
export function useSessionShell(): SessionShell {
  const shell = React.useContext(SessionShellContext);
  if (!shell) throw new Error("A chat session is drawn outside the app's SessionShellContext.");
  return shell;
}
