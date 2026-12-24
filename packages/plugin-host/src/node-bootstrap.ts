import { nodeChildTransport } from "./node-transport.ts";
import { bufferBootstrap } from "./bootstrap-transport.ts";
import { loadPluginRuntime } from "./runtime.ts";
import { isAbsolute } from "node:path";

// The parent selected the verified entry, working directory and process generation.
// No plugin is loaded into the parent. A load error is printed for the plugin's developer. The parent throws the text away unless it keeps a developer log.
// A lost parent must not leave an installed Node plugin or migration process running.
process.once("disconnect", () => process.exit(0));
try {
  const { entry, identity } = JSON.parse(process.argv[2]);
  if (typeof entry !== "string" || !isAbsolute(entry)) throw new Error("Invalid entry");
  await loadPluginRuntime(entry, identity, bufferBootstrap(nodeChildTransport()), () =>
    process.exit(1),
  );
} catch {
  process.exit(1);
}
