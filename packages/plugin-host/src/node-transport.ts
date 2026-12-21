import type { Transport } from "./rpc.ts";

/** Child-side adapter. Only ordinary JSON IPC messages can enter the shared protocol. */
export function nodeChildTransport(): Transport {
  if (!process.send || !process.connected)
    throw new Error("Plugin requires a parent IPC connection");
  return {
    send(frame) {
      return new Promise<void>((resolve, reject) => {
        if (!process.connected) {
          reject(new Error("Plugin parent disconnected"));
          return;
        }
        process.send!(frame, (error) => (error ? reject(error) : resolve()));
      });
    },
    onMessage(listener) {
      process.on("message", listener);
      return () => process.off("message", listener);
    },
    onClose(listener) {
      process.on("disconnect", listener);
      return () => process.off("disconnect", listener);
    },
    close() {
      if (process.connected) process.disconnect?.();
    },
  };
}
