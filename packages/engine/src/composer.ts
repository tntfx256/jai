// What the chat view lets the user do in each state. Kept apart from the component so tests can exercise it.

/** The parts of a chat the composer reads. */
export interface ComposerChat {
  status?: string;
  decision?: unknown;
  inbox?: { waiting?: string | null } | null;
}

/** Send and Enter work, in a running chat too (the engine queues the message), when at least one draft text or attachment is ready and none are pending or in error. */
export const canSend = (
  chat: ComposerChat | null | undefined,
  draft: unknown,
  hasRoutes: boolean,
  hasAttachments = false,
  hasPendingOrErrorAttachment = false,
  hasRefs = false,
): boolean =>
  Boolean(
    chat &&
    !hasPendingOrErrorAttachment &&
    (String(draft).trim() || hasAttachments || hasRefs) &&
    hasRoutes,
  );

/** A chat the user is waited on by: it asked a question, or reports wait in its inbox for a Resume (a running chat reads them itself). Its sidebar row has a dot. */
export const needsYou = (chat: ComposerChat | null | undefined): boolean =>
  Boolean(
    chat && (chat.decision || chat.inbox?.waiting === "loop" || chat.inbox?.waiting === "pending"),
  );
