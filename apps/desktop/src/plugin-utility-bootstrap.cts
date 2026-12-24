import { isAbsolute } from "node:path";
import type { Transport } from "@jai/plugin-host/rpc";

/** Entry point of the signed utility process. What a plugin prints, its errors included, never reaches the app's logs: the app throws it away, or keeps it in memory for the developer of a local plugin. */
void (async () => {
  const parent = process.parentPort;
  if (!parent) throw new Error("Plugin requires utility process IPC");
  const { entry, identity } = JSON.parse(process.argv.at(-1)!);
  if (typeof entry !== "string" || !isAbsolute(entry)) throw new Error("Invalid plugin entry");
  const transport: Transport = {
    send: (frame) => parent.postMessage(frame),
    onMessage(listener) {
      const receive = ({ data }: { data: unknown }) => listener(data);
      parent.on("message", receive);
      return () => parent.off("message", receive);
    },
    onClose: () => () => {},
    close: () => process.exit(0),
  };
  const { bufferBootstrap } = await import("@jai/plugin-host/bootstrap-transport");
  const buffered = bufferBootstrap(transport);
  const { loadPluginRuntime } = await import("@jai/plugin-host/runtime");
  await loadPluginRuntime(entry, identity, buffered, () => process.exit(1));
})().catch(() => process.exit(1));
