import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { CoreError, MAX_FRAME_BYTES, type CoreTransport, type Message } from "./protocol.ts";

/** Bind a launcher-owned private stdio child. Close ends stdin, waits, and terminates a stuck child. */
export function stdioTransport(child: ChildProcessWithoutNullStreams): CoreTransport {
  const messages = new Set<(message: Message) => void>();
  const closes = new Set<() => void>();
  let closed = false;
  let chunks: Buffer[] = [];
  let bytes = 0;
  let exited: () => void;
  const exit = new Promise<void>((resolve) => {
    exited = resolve;
  });
  const notifyClose = () => {
    if (closed) return;
    closed = true;
    for (const listener of closes) listener();
  };
  child.once("error", () => {
    notifyClose();
    exited();
  });
  child.once("exit", () => {
    notifyClose();
    exited();
  });
  child.stdin.on("error", notifyClose);
  child.stderr?.resume();
  child.stdout.on("data", (chunk: Buffer) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      bytes += part.length;
      if (bytes > MAX_FRAME_BYTES) {
        notifyClose();
        child.kill();
        return;
      }
      chunks.push(part);
      if (end < 0) return;
      try {
        const message = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")) as Message;
        for (const listener of messages) listener(message);
      } catch {
        notifyClose();
        child.kill();
        return;
      }
      chunks = [];
      bytes = 0;
      start = end + 1;
    }
  });
  return {
    send(message) {
      if (closed) throw new Error("Core connection closed");
      const frame = JSON.stringify(message);
      if (Buffer.byteLength(frame) > MAX_FRAME_BYTES)
        throw new CoreError("PAYLOAD_TOO_LARGE", "Core request is too large");
      child.stdin.write(`${frame}\n`);
    },
    onMessage(listener) {
      messages.add(listener);
      return () => {
        messages.delete(listener);
      };
    },
    onClose(listener) {
      if (closed) listener();
      else closes.add(listener);
      return () => {
        closes.delete(listener);
      };
    },
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        await exit;
      } finally {
        clearTimeout(timer);
        notifyClose();
      }
    },
  };
}
