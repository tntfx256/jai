/** A stored message as a context choice reads it. */

import type { AttachmentSummary, MessagePart, ToolExchange } from "./contracts.ts";
import { attachmentAnchor, sanitizeFilename } from "./media.ts";

export interface HistoryAttachment extends AttachmentSummary {
  extractedText?: string | null;
}

/**
 * One message the user wrote themselves, as modelHistory records it on the history message it went into: a batch of several messages
 * is one history message, and the record keeps each of them apart, with the time it was sent and none of what an agent or JAI added.
 */
export interface UserMessageRecord {
  id?: string;
  createdAt?: string;
  /** The words as the user typed them: nothing for a message of attachments alone. */
  text: string;
  /** What they attached, which the kept messages show as the stubs of what was left out. */
  parts?: readonly MessagePart[];
  /** The question a typed answer answers: the entry shows it, short, so the answer says what it is about. */
  question?: string;
}

/** A stored message as the context manager reads it: a request message plus who sent it and how it arrived. */
export interface HistoryMessage {
  role: string;
  content: string;
  id?: string;
  parts?: readonly MessagePart[];
  attachments?: readonly HistoryAttachment[];
  /** The user's own messages that went into this one, oldest first: only what modelHistory could tell was theirs. */
  userMessages?: readonly UserMessageRecord[];
  /** Each ref block inside `content` with what replaces it where copied text must not be read as the sender's (refs.ts). */
  refBlocks?: readonly (readonly [block: string, stub: string])[];
  /** An assistant message's tool calls with their results, when the chat keeps them (tool-exchange.ts). */
  exchange?: readonly ToolExchange[];
  /** A reply that was stopped, cut off or failed: in the history only because its tools' results are kept. */
  cutOff?: boolean;
  /**
   * In an agent's chat, the words of the messages its parent sent, as they read in `content`: a wake batch joins several inputs into one
   * message whose sender is the first input's, so who sent which part is kept here (Codex's block lists only these).
   */
  parentText?: string;
  [key: string]: unknown;
}

/** The message with what its refs quoted or copied left out. */
export function withoutRefContent(m: HistoryMessage): HistoryMessage {
  if (!m.refBlocks?.length) return m;
  let content = m.content;
  for (const [block, stub] of m.refBlocks) content = content.replace(block, () => stub);
  return { ...m, content };
}

export function buildAttachmentUserText(
  atts: readonly HistoryAttachment[],
  parts: readonly MessagePart[],
): string {
  const names = atts.length
    ? atts.map((a) => ({ filename: a.filename }))
    : parts.map((p) => ({ filename: p.filename || "attachment" }));
  const header = attachmentAnchor(names);
  if (!header) return "";
  const excerpts: string[] = [];
  let totalExcerptChars = 0;
  for (const part of parts) {
    if (part.type !== "text_file") continue;
    const text = part.text.trim();
    if (!text) continue;
    const room = Math.min(500, 1200 - totalExcerptChars);
    if (room <= 0) break;
    const slice = text.slice(0, room);
    excerpts.push(`${sanitizeFilename(part.filename)}: ${slice}${text.length > room ? "…" : ""}`);
    totalExcerptChars += slice.length;
  }
  return excerpts.length ? `${header}\n${excerpts.join("\n")}` : header;
}
