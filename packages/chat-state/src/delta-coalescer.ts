/**
 * Joins the streamed text of one reply into fewer `jai:change` messages. The engine emits a `delta` for every piece a model sends (the
 * text, and where it starts); sent one by one, a reply of 500 pieces is 500 IPC messages and 500 renders. Pieces that follow one another
 * for the same message are held for a short window and sent as one delta, so the window gets about 35 messages a second at most.
 *
 * What the renderer sees stays in order. A delta that does not continue the held text sends it first. Any other event for the chat
 * sends it first too, so an event, which carries the chat as it was when it was made, never arrives before text that came before it.
 * The caller does the same for a read of the chat (`flush(chatId)`).
 */

/** How long the first piece of a batch waits for the pieces after it. The window opens at the first piece and does not slide. */
export const COALESCE_MS = 28;

export interface ChangeEvent {
  chatId: string;
  type: string;
  [key: string]: unknown;
}

interface Batch {
  messageId: string;
  /** Where the batch's text starts in the message. */
  offset: number;
  text: string;
  timer: ReturnType<typeof setTimeout>;
}

export interface DeltaCoalescer {
  /** Takes an event from the engine: holds a delta, or sends any other event after the chat's held text. */
  push(event: ChangeEvent): void;
  /** Sends what is held for a chat, or for every chat. Call it before anything that reads the chat's text. */
  flush(chatId?: string): void;
  /** Sends what is held, clears every timer and passes later events straight through. */
  dispose(): void;
}

const isDelta = (
  event: ChangeEvent,
): event is ChangeEvent & { messageId: string; delta: string; offset: number } =>
  event.type === "delta" &&
  typeof event.messageId === "string" &&
  typeof event.delta === "string" &&
  typeof event.offset === "number" &&
  Number.isInteger(event.offset);

/**
 * Wraps an IPC handler whose result is a copy of a chat. Text held for any chat goes to the window before the handler runs, so the copy it
 * takes is not ahead of text still held, and again before the result goes back, for what came while it ran. Without it a copy that holds
 * text a held batch also covers makes the window drop the batch, and the reply stops until the next event that is not a delta.
 */
export function flushAround<A extends unknown[], R>(
  coalescer: Pick<DeltaCoalescer, "flush">,
  handler: (...args: A) => R | Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args) => {
    coalescer.flush();
    const result = await handler(...args);
    coalescer.flush();
    return result;
  };
}

export function createDeltaCoalescer({
  send,
  windowMs = COALESCE_MS,
}: {
  send(event: ChangeEvent): void;
  windowMs?: number;
}): DeltaCoalescer {
  // One batch per chat: a chat streams one reply at a time, and a delta that is not the next piece of it sends it.
  const batches = new Map<string, Batch>();
  let disposed = false;

  const take = (chatId: string) => {
    const batch = batches.get(chatId);
    if (!batch) return undefined;
    clearTimeout(batch.timer);
    batches.delete(chatId);
    return batch;
  };
  const sendBatch = (chatId: string, batch: Batch) =>
    send({
      chatId,
      type: "delta",
      messageId: batch.messageId,
      delta: batch.text,
      offset: batch.offset,
    });
  const flush = (chatId?: string) => {
    for (const id of chatId === undefined ? [...batches.keys()] : [chatId]) {
      const batch = take(id);
      if (batch) sendBatch(id, batch);
    }
  };

  return {
    push(event) {
      if (disposed) return send(event);
      if (isDelta(event)) {
        const held = batches.get(event.chatId);
        if (
          held &&
          held.messageId === event.messageId &&
          held.offset + held.text.length === event.offset
        ) {
          held.text += event.delta;
          return;
        }
        flush(event.chatId);
        const batch: Batch = {
          messageId: event.messageId,
          offset: event.offset,
          text: event.delta,
          timer: setTimeout(() => {
            // A timer has nobody to throw to: a window that went away or a message that cannot be sent is logged, not thrown.
            try {
              flush(event.chatId);
            } catch (error) {
              console.error("Could not send streamed text to the window:", error);
            }
          }, windowMs),
        };
        batches.set(event.chatId, batch);
        return;
      }
      if (event.type === "deleted") {
        // The chat is gone from the window (or hidden until Undo, which sends it whole): text held for it, and for what went with it, is not wanted.
        const removed = Array.isArray(event.removed) ? event.removed : [];
        for (const id of [event.chatId, ...removed]) if (typeof id === "string") take(id);
      } else flush(event.chatId);
      send(event);
    },
    flush,
    dispose() {
      if (disposed) return;
      try {
        flush();
      } finally {
        disposed = true;
        for (const id of batches.keys()) take(id);
      }
    },
  };
}
