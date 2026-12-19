/**
 * Keeps a streaming reply in step with the engine. A delta carries only the new text and where it starts. Whether it joins
 * what is shown is decided here, from the ends this module has accepted, never from inside a state update: React may run an
 * update later or twice, so nothing can be read back from it.
 */
export interface DeltaSyncHost {
  /** Length of the message's text in the state last rendered, or undefined when the message is not there. */
  lengthOf(chatId: string, messageId: string): number | undefined;
  /** Appends text that starts at `at`. The update must leave the message alone when its text does not end there. */
  append(chatId: string, messageId: string, at: number, text: string): void;
  /** Reads the chat again and shows it. Resolves with the length of the message's text in what it showed, or undefined when it could not show it. */
  reload(chatId: string, messageId: string): Promise<number | undefined>;
  /**
   * Whether the chat's full copy is in the state. A delta for a chat that is not loaded is dropped: there is nothing to append it to,
   * and reading the chat again for it would load a chat nobody is looking at. A host that leaves this out has every chat loaded.
   */
  isLoaded?(chatId: string): boolean;
}

/** A message is read again at most this often; past it, its deltas wait for the reply's final update. */
const MAX_RELOADS = 3;

/**
 * Appends streamed text onto `messageId` when its current length matches `at`,
 * preserving all other fields (including `attachments`) on every message.
 */
export function appendMessageText<M extends { id: string; content?: string | null }>(
  messages: readonly M[],
  messageId: string,
  at: number,
  text: string,
): M[] {
  return messages.map((m) =>
    m.id === messageId && (m.content || "").length === at
      ? { ...m, content: (m.content || "") + text }
      : m,
  );
}

/**
 * Replaces an existing client chat copy with an incoming full chat snapshot (`messages`,
 * `queuedMessages`, `draftAttachments`, etc.), preserving only the newer `lastUsedAt` timestamp.
 */
export function mergeChatSnapshot<C extends { lastUsedAt: string }>(existing: C, incoming: C): C {
  return {
    ...incoming,
    lastUsedAt:
      existing.lastUsedAt > incoming.lastUsedAt ? existing.lastUsedAt : incoming.lastUsedAt,
  };
}

export function createDeltaSync(host: DeltaSyncHost) {
  // Where each streaming message's text ends, counting every delta accepted, rendered or not.
  const ends = new Map<string, number>();
  // Which chat each message above (and each message being read again) belongs to, so that one chat can be forgotten.
  const chatOf = new Map<string, string>();
  // Deltas that arrived while the chat was being read again, by message.
  const waiting = new Map<string, { at: number; text: string }[]>();
  const reloads = new Map<string, number>();
  function delta(chatId: string, messageId: string, at: number, text: string): void {
    if (host.isLoaded && !host.isLoaded(chatId)) return;
    const held = waiting.get(messageId);
    if (held) {
      held.push({ at, text });
      return;
    }
    const end = ends.get(messageId) ?? host.lengthOf(chatId, messageId) ?? 0;
    // Text this copy already has, as after reading the chat again.
    if (at + text.length <= end) return;
    // A delta that joined several others on its way (the main process sends them in one) can start inside what is shown and run past
    // it: the part that is shown is dropped, and the rest continues from the end.
    if (at < end) {
      text = text.slice(end - at);
      at = end;
    }
    if (at === end) {
      reloads.delete(messageId);
      ends.set(messageId, at + text.length);
      chatOf.set(messageId, chatId);
      host.append(chatId, messageId, at, text);
      return;
    }
    // Text is missing before this delta (the window loaded in the middle of a reply): the chat is read again, and the
    // deltas that arrive meanwhile are applied to what it returns.
    const count = (reloads.get(messageId) ?? 0) + 1;
    if (count > MAX_RELOADS) return;
    reloads.set(messageId, count);
    chatOf.set(messageId, chatId);
    const queue = [{ at, text }];
    waiting.set(messageId, queue);
    host.reload(chatId, messageId).then(
      (length) => {
        // The chat was forgotten while it was being read: what came back is not for this copy.
        if (waiting.get(messageId) !== queue) return;
        waiting.delete(messageId);
        if (length === undefined) {
          ends.delete(messageId);
          return;
        }
        let reached = length;
        for (const d of queue) {
          if (d.at + d.text.length <= reached) continue;
          const part = d.at < reached ? d.text.slice(reached - d.at) : d.text;
          // A gap: the reply is read again by its next delta.
          if (Math.max(d.at, reached) !== reached) continue;
          host.append(chatId, messageId, reached, part);
          reached += part.length;
        }
        ends.set(messageId, reached);
      },
      () => {
        if (waiting.get(messageId) === queue) waiting.delete(messageId);
      },
    );
  }
  return {
    delta,
    /** What is shown was replaced by copies read elsewhere: every end is read from the state again. */
    reset(): void {
      ends.clear();
      reloads.clear();
      for (const id of chatOf.keys()) if (!waiting.has(id)) chatOf.delete(id);
    },
    /** A new connection snapshot supersedes all deltas and outstanding reads from the old session. */
    resetConnection(): void {
      ends.clear();
      reloads.clear();
      waiting.clear();
      chatOf.clear();
    },
    /**
     * One chat left what is shown (deleted, evicted) or was replaced by a copy that says nothing about where its replies were: its
     * messages are read from the state again, whatever was waiting on them is dropped, and what was being read for them is ignored.
     * `messageIds` names them when the caller knows them; otherwise they are the ones this module has seen for the chat.
     */
    forgetChat(chatId: string, messageIds?: Iterable<string>): void {
      const ids = messageIds ?? [...chatOf].filter(([, chat]) => chat === chatId).map(([id]) => id);
      for (const id of ids) {
        ends.delete(id);
        reloads.delete(id);
        waiting.delete(id);
        chatOf.delete(id);
      }
    },
    /** A full copy of the chat replaced what is shown: its messages end where that copy says. */
    seen(messages: readonly { id: string; content?: string | null }[]): void {
      for (const m of messages)
        if (ends.has(m.id) && !waiting.has(m.id)) ends.set(m.id, (m.content || "").length);
    },
    /**
     * A copy of the chat read by a request (the first load, a reload) is now what is shown. It may have been read before deltas that
     * were accepted since, so an end never moves back: `Math.max(end, length)`. The caller keeps the shown text from getting shorter
     * in the same way (see keepLongerText), so an end is never past the text.
     */
    seed(messages: readonly { id: string; content?: string | null }[], chatId?: string): void {
      for (const m of messages) {
        if (waiting.has(m.id)) continue;
        ends.set(m.id, Math.max(ends.get(m.id) ?? 0, (m.content || "").length));
        if (chatId) chatOf.set(m.id, chatId);
      }
    },
  };
}

/**
 * A chat read by a request, merged over the copy that is shown (see mergeChatSnapshot). The request may have been answered before
 * deltas that arrived since, so a reply that is still streaming in both keeps the longer text it has, when the shorter one is the
 * start of it. A reply that was written again (a retry) is not a start of the longer text, and the newer copy wins.
 */
export function keepLongerText<
  M extends { id: string; status?: string; content?: string | null },
  C extends { messages: M[] },
>(shown: C, merged: C): C {
  let byId: Map<string, M> | undefined;
  let messages: M[] | undefined;
  merged.messages.forEach((message, index) => {
    if (message.status !== "streaming") return;
    byId ??= new Map(shown.messages.map((m) => [m.id, m]));
    const before = byId.get(message.id);
    const text = message.content || "";
    const had = before?.content || "";
    if (before?.status === "streaming" && had.length > text.length && had.startsWith(text)) {
      messages ??= [...merged.messages];
      messages[index] = { ...message, content: had };
    }
  });
  return messages ? { ...merged, messages } : merged;
}
