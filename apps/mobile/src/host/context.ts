import type { ChatEngineOptions } from "@jai/engine";
import { ContextManager, ModelCompactor } from "@jai/context-plugin/context";
import { contextSystems } from "@jai/context-plugin/slots";

/** The phone runs the Context plugin in its own worker alongside the engine. */
export function phoneContext(transport: ChatEngineOptions["transport"]) {
  return {
    contextSlots: contextSystems,
    contextManager: new ContextManager(),
    compactor: new ModelCompactor(transport),
  };
}
