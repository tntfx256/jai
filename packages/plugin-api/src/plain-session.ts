/**
 * A session for a service you call yourself. It keeps the request as a list of items in the service's own format, counts its size
 * and keeps the order of one reply: the request is reported before any text, text stops when the answer ends, what the model said is
 * kept only after its stream completed, and the results of its calls follow it, in call order, before the next request.
 */
import type { Usage } from "./contracts.ts";
import {
  CHECKPOINT_PROMPT,
  type ModelSession,
  type RoundCall,
  type RoundResult,
  type SendOptions,
} from "./model-session.ts";

/** What the service answered to one request. */
export interface PlainAnswer<Item> {
  /** The tools the model asked for. None means it wrote its final answer. */
  calls: RoundCall[];
  /** What the next request holds of this answer, in the service's format. */
  items: Item[];
  usage?: Usage;
}

export interface PlainSessionOptions<Item> {
  /** The conversation as the first request holds it. */
  items: Item[];
  contextWindow?: number;
  /** The whole request as it goes on the wire. `final` forbids tool calls. */
  body(items: readonly Item[], options: { final: boolean }): unknown;
  /** Sends `body` and reads the streamed answer. It must throw when the answer is incomplete. */
  send(
    body: string,
    options: { signal?: AbortSignal; onText(text: string): void },
  ): Promise<PlainAnswer<Item>>;
  /** One tool result as the service takes it. */
  result(result: RoundResult): Item;
  /** A message from JAI as the service takes a user's: it asks for a checkpoint when the reply must end. */
  message(text: string): Item;
  close?(): void | Promise<void>;
}

export function plainSession<Item>({
  items,
  contextWindow,
  body,
  send,
  result,
  message,
  close,
}: PlainSessionOptions<Item>): ModelSession {
  const history = [...items];
  const written = (final: boolean) => JSON.stringify(body(history, { final }));
  /** The calls of the last answer that have no result yet. */
  let waiting: RoundCall[] = [];
  let busy = false;
  const size = written(false).length;
  return {
    size,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    async send({ final, signal, onText, onRequest }: SendOptions) {
      if (busy) throw new Error("The session is already sending.");
      if (waiting.length) throw new Error("The last tool calls have no results yet.");
      signal?.throwIfAborted();
      busy = true;
      let open = true;
      try {
        const request = written(final);
        onRequest?.(request.length, new TextEncoder().encode(request).length);
        const answer = await send(request, {
          signal,
          // A service that keeps writing after its answer ended reaches nobody.
          onText: (text) => {
            if (open) onText(text);
          },
        });
        signal?.throwIfAborted();
        if (final && answer.calls.length)
          throw new Error("The model asked for a tool in a request that forbids it.");
        history.push(...answer.items);
        waiting = answer.calls;
        return {
          calls: answer.calls,
          chars: answer.items.length ? JSON.stringify(answer.items).length : 0,
          ...(answer.usage ? { usage: answer.usage } : {}),
        };
      } finally {
        open = false;
        busy = false;
      }
    },
    results(results, { checkpoint }) {
      if (busy) throw new Error("The session is still sending.");
      if (
        results.length !== waiting.length ||
        results.some((item, index) => item.call.id !== waiting[index].id)
      )
        throw new Error("The results must answer the last tool calls, in their order.");
      history.push(...results.map(result));
      if (checkpoint) history.push(message(CHECKPOINT_PROMPT));
      waiting = [];
    },
    ...(close ? { close } : {}),
  };
}
