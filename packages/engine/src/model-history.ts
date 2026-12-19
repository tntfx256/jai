/** The history a model is sent, built from the stored chat. */

import { refsAnchor, refsBlock, refsOwnWords, refsStub, type Ref } from "@jai/plugin-api/refs";
import { eventLabel } from "@jai/plugin-api/agent-text";
import type { MessagePart } from "@jai/plugin-api/contracts";
import { attachmentAnchor, sanitizeFilename } from "@jai/plugin-api/media";
import { buildAttachmentUserText } from "@jai/plugin-api/history";
import type { HistoryAttachment, UserMessageRecord, HistoryMessage } from "@jai/plugin-api/history";

/** The label of the user's own words in a turn that also holds an agent's or JAI's input (modelHistory). */
export const USER_LABEL = "Message from the user:";

/** Ends a reply that did not finish, where a chat that keeps its tools' results carries it on. */
export const CUT_OFF_NOTE =
  "[This reply was cut off before it finished. What it had done is above: go on from there.]";

/**
 * Prepares stored messages for the context manager. A message that arrived as an event gets a label rendered from
 * its sender, because the transport only knows system, user and assistant. The inputs of one wake batch are joined
 * into one user message, so a batch counts as one user-led turn. The user's own messages carry no label, except in a batch that
 * also holds an event: there they start with USER_LABEL.
 */
export function modelHistory(
  messages: any[],
  payloadFor: (message: any) => unknown = () => null,
  attachmentTextFor?: (attachmentIds: readonly string[]) => Map<string, string>,
  options: {
    /** Records each message the user wrote apart, for a turn that lists them (the kept messages). Without it the history has no such field. */
    userMessages?: boolean;
    /** When the user sent a message, if that is not when its row was written (a message queued while a turn ran is written when it is claimed). */
    sentAt?: (message: any) => string | undefined;
    /** False leaves what refs add out of `content`: for the search index, which holds what was written in the chat. */
    refContent?: boolean;
    /** Which replies that were stopped, cut off or failed belong in the history too, for a chat that keeps its tools' results. */
    cutOff?: (message: any) => boolean;
  } = {},
): HistoryMessage[] {
  const record = options.userMessages === true;
  const textIds: string[] = [];
  const batchStats = new Map<string, { count: number; hasMedia: boolean; hasEvent: boolean }>();
  for (const message of messages) {
    if (message.status !== "complete" || message.role !== "user") continue;
    const hasAtt =
      (Array.isArray(message.attachments) && message.attachments.length > 0) ||
      (Array.isArray(message.parts) && message.parts.length > 0);
    const event = Boolean(message.sender) && message.sender !== "user";
    if (message.batchId) {
      const cur = batchStats.get(message.batchId);
      if (!cur) batchStats.set(message.batchId, { count: 1, hasMedia: hasAtt, hasEvent: event });
      else {
        cur.count++;
        if (hasAtt) cur.hasMedia = true;
        if (event) cur.hasEvent = true;
      }
    }
    if (attachmentTextFor && Array.isArray(message.attachments)) {
      for (const att of message.attachments) {
        if (att?.kind === "text" && att.id && att.extractedText === undefined) textIds.push(att.id);
      }
    }
  }
  const textMap =
    textIds.length && attachmentTextFor ? attachmentTextFor(textIds) : new Map<string, string>();
  const output: HistoryMessage[] = [];
  for (const message of messages) {
    if (
      message.role === "assistant" &&
      (message.status === "interrupted" || message.status === "error") &&
      options.cutOff?.(message)
    ) {
      const said = String(message.content ?? "").trim();
      output.push({
        ...message,
        status: "complete",
        content: `${said ? `${said}\n\n` : ""}${CUT_OFF_NOTE}`,
        cutOff: true,
      });
      continue;
    }
    if (message.status !== "complete" || (message.role !== "user" && message.role !== "assistant"))
      continue;
    // userLed and userText keep who spoke through batching and compaction: only the user's own words count as a request.
    const own = !message.sender || message.sender === "user";
    if (message.role !== "user") {
      output.push(message);
      continue;
    }
    const atts: HistoryAttachment[] = Array.isArray(message.attachments) ? message.attachments : [];
    const msgParts: MessagePart[] = atts.length
      ? atts.map((a): MessagePart => {
          const safeName = sanitizeFilename(a.filename);
          if (a.kind === "image") {
            return {
              type: "image",
              attachmentId: a.id,
              mimeType: a.mimeType,
              filename: safeName,
              byteSize: a.byteSize,
              ...(a.width != null ? { width: a.width } : {}),
              ...(a.height != null ? { height: a.height } : {}),
              estimatedTokens: a.estimatedTokens,
              data: "",
            };
          }
          if (a.kind === "pdf") {
            return {
              type: "pdf",
              attachmentId: a.id,
              mimeType: "application/pdf",
              filename: safeName,
              byteSize: a.byteSize,
              ...(a.pageCount != null ? { pageCount: a.pageCount } : {}),
              estimatedTokens: a.estimatedTokens,
              data: "",
            };
          }
          const text =
            typeof a.extractedText === "string" ? a.extractedText : (textMap.get(a.id) ?? "");
          return {
            type: "text_file",
            attachmentId: a.id,
            filename: safeName,
            mimeType: a.mimeType,
            byteSize: a.byteSize,
            text,
          };
        })
      : Array.isArray(message.parts)
        ? [...message.parts]
        : [];

    const refs: Ref[] = own && Array.isArray(message.refs) ? message.refs : [];
    const block = options.refContent === false ? "" : refsBlock(refs);
    const refBlocks = block ? [[block, refsStub(refs)] as const] : [];
    const ownRefWords = refsOwnWords(refs);
    const withRefs = (text: string) => [block, text].filter(Boolean).join("\n\n");
    const hasMedia = atts.length > 0 || msgParts.length > 0;
    const partNames = hasMedia
      ? (atts.length ? atts : msgParts).map((p) => sanitizeFilename(p.filename || "attachment"))
      : [];
    const batchMeta = message.batchId ? batchStats.get(message.batchId) : undefined;
    const multiMediaBatch = Boolean(batchMeta && batchMeta.count > 1 && batchMeta.hasMedia);
    const filesTag = hasMedia ? `[Files for this message: ${partNames.join(", ")}]` : "";
    const anchorText = hasMedia
      ? attachmentAnchor(partNames.map((filename) => ({ filename })))
      : "";
    // A message of refs alone still has words: what they said on them, else what they named.
    const ownText = own
      ? String(message.content ?? "").trim()
        ? String(message.content)
        : buildAttachmentUserText(atts, msgParts)
      : "";
    const ownUserText = [ownText, ownRefWords].filter(Boolean).join("\n") || refsAnchor(refs);

    // What the user wrote, apart from what was added around it: the words as typed, and a note of what they attached. The attachment
    // anchor JAI writes for a message of files alone is not their words, and neither is an option they picked for a question.
    const rawText = String(message.content ?? "");
    const typed = hasMedia && (!rawText.trim() || rawText === anchorText) ? "" : rawText;
    const ownRecord = (picked: boolean): UserMessageRecord[] => {
      if (!own || picked || !(typed.trim() || msgParts.length || refs.length)) return [];
      const words = [typed.trim() ? typed : "", ownRefWords].filter(Boolean).join("\n");
      const sent = options.sentAt?.(message) ?? message.createdAt;
      const question = message.decisionAnswer?.question;
      return [
        {
          id: message.id,
          ...(sent ? { createdAt: sent } : {}),
          text: words || (msgParts.length ? "" : refsAnchor(refs)),
          ...(msgParts.length ? { parts: msgParts } : {}),
          ...(typeof question === "string" && question.trim() ? { question } : {}),
        },
      ];
    };
    if (!message.batchId && own) {
      const content = withRefs(
        String(message.content ?? "").trim()
          ? String(message.content)
          : anchorText || String(message.content ?? ""),
      );
      const answer = record && message.decisionAnswer ? payloadFor(message) : null;
      output.push({
        ...message,
        content,
        userLed: true,
        userText: ownUserText,
        ...(refBlocks.length ? { refBlocks } : {}),
        ...(record
          ? {
              userMessages: ownRecord(
                Boolean(
                  answer && typeof answer === "object" && "picked" in answer && answer.picked,
                ),
              ),
            }
          : {}),
        ...(msgParts.length ? { parts: msgParts } : {}),
      });
      continue;
    }
    const payload = !own || message.decisionAnswer ? payloadFor(message) : null;
    const picked = Boolean(
      record &&
      message.decisionAnswer &&
      payload &&
      typeof payload === "object" &&
      "picked" in payload &&
      payload.picked,
    );
    const label = !own ? eventLabel(message.sender, payload) : "";
    const turnText =
      message.decisionAnswer && payload && typeof payload === "object" && "content" in payload
        ? String(payload.content ?? message.content)
        : String(message.content ?? "");
    let effectiveTurnText = turnText.trim() ? turnText : anchorText || turnText;
    if (multiMediaBatch && filesTag) {
      effectiveTurnText = turnText.trim() ? `${turnText}\n${filesTag}` : filesTag;
    }
    // In a turn that also holds an agent's or JAI's input, the user's own words are labelled too, so they don't read as the end
    // of the input before them (the act eval's held-pr task, 7 December 2026: "Push it" read as the advisor's words).
    const ownLabel =
      own && batchMeta?.hasEvent && withRefs(effectiveTurnText).trim() ? USER_LABEL : "";
    const content = label
      ? label + (effectiveTurnText ? "\n" + effectiveTurnText : "")
      : ownLabel
        ? ownLabel + "\n" + withRefs(effectiveTurnText)
        : withRefs(effectiveTurnText);
    const fromParent = message.sender === "parent" && content.trim() ? content : "";
    const last = output.at(-1);
    if (message.batchId && last?.role === "user" && last.batchId === message.batchId) {
      if (fromParent)
        last.parentText = last.parentText ? `${last.parentText}\n\n${fromParent}` : fromParent;
      last.content =
        last.content && content ? last.content + "\n\n" + content : last.content || content;
      if (refBlocks.length) last.refBlocks = [...(last.refBlocks ?? []), ...refBlocks];
      if (msgParts.length) last.parts = [...(last.parts ?? []), ...msgParts];
      if (atts.length) last.attachments = [...(last.attachments ?? []), ...atts];
      if (own) {
        last.userLed = true;
        last.userText =
          last.userText && ownUserText
            ? last.userText + "\n\n" + ownUserText
            : last.userText || ownUserText;
      }
      if (record) (last.userMessages as UserMessageRecord[]).push(...ownRecord(picked));
    } else {
      output.push({
        ...message,
        content,
        userLed: own,
        userText: ownUserText,
        ...(refBlocks.length ? { refBlocks } : {}),
        ...(record ? { userMessages: ownRecord(picked) } : {}),
        ...(fromParent ? { parentText: fromParent } : {}),
        ...(msgParts.length ? { parts: msgParts } : {}),
        ...(atts.length ? { attachments: atts } : {}),
      });
    }
  }
  return output;
}
