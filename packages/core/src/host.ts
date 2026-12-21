import type { ChatEngine, ChatEngineOptions } from "@jai/engine";
import { createEngine as createNeutralEngine } from "@jai/core-host";
import { engineDefaults } from "./engine-defaults.ts";

export { bindCore, accountSettings } from "@jai/core-host";

/** Compatibility composition used by the existing preview, mobile and independent SDK. */
export function createEngine(options: ChatEngineOptions): ChatEngine {
  return createNeutralEngine({ ...engineDefaults(options.transport, options), ...options });
}
