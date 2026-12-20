import type { Transport } from "./rpc.ts";
import { MAX_IN_FLIGHT, type Frame } from "./wire.ts";

/** A parent can send readiness while the child is importing its entry. Keep that bounded input until the peer subscribes. */
export function bufferBootstrap(transport: Transport): Transport {
  const queue: unknown[] = [];
  let receiver: ((frame: unknown) => void) | undefined;
  let closed = false;
  const closeListeners = new Set<() => void>();
  const offMessage = transport.onMessage((frame) => {
    if (closed) return;
    if (receiver) {
      receiver(frame);
      return;
    }
    if (queue.length >= MAX_IN_FLIGHT) {
      close();
      return;
    }
    queue.push(frame);
  });
  const offClose = transport.onClose(() => close());
  function close() {
    if (closed) return;
    closed = true;
    queue.length = 0;
    offMessage();
    offClose();
    transport.close();
    for (const listener of Array.from(closeListeners)) listener();
  }
  return {
    send: (frame: Frame) => transport.send(frame),
    onMessage(listener) {
      if (receiver) throw new Error("Plugin transport already has a receiver");
      receiver = listener;
      // Do not deliver buffered frames before the peer constructor has finished.
      queueMicrotask(() => {
        if (closed || receiver !== listener) return;
        for (const frame of queue.splice(0)) listener(frame);
      });
      return () => {
        if (receiver === listener) receiver = undefined;
      };
    },
    onClose(listener) {
      if (closed) queueMicrotask(listener);
      else closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close,
  };
}
