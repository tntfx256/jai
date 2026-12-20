import { tavilyPlugin } from "@jai/web-plugin/plugin";
import { ToolRegistry } from "@jai/engine/tools/registry";
import { registerCoreTools } from "@jai/engine/tools/core-tools";
import { corePlaces, placeOfPlugin } from "@jai/engine/tools/tool-places";
import type { TavilyKeyReader } from "@jai/web-plugin/tavily";

export interface PhoneToolsOptions {
  /** Reads a secret a tool provider declared. */
  getSecret?: (id: string) => unknown;
  /** The secret `tavily`, by its older name. */
  getTavilyKey?: TavilyKeyReader;
  /** The `fetch` the web tools make their requests with: a phone's, which a web view's cross-origin rules do not bind. */
  fetch?: typeof globalThis.fetch;
}

/**
 * The tools a phone has: the engine's own tools whose place is `both` (engine/tools/tool-places.ts) and the providers of plugin families whose
 * `where` is `both`, in the Mac's order. It imports none of the Mac-only providers, so no shell, file, image or browser code, and
 * none of what those use, is in a phone's bundle. A chat on a phone is offered these; the Mac's tools are offered over the link
 * (docs/adr/0002-mobile-app.md, step 4).
 */
export function createPhoneTools({
  getSecret = async () => null,
  getTavilyKey,
  fetch,
}: PhoneToolsOptions = {}) {
  // No workspace folder: every tool that works in one is `mac`.
  const host = {
    workspaceRoot: "",
    fetch,
    secret: (id: string) => (id === "tavily" && getTavilyKey ? getTavilyKey() : getSecret(id)),
  };
  const registry = new ToolRegistry();
  if (placeOfPlugin(tavilyPlugin) === "both") registry.registerPlugin(tavilyPlugin, host);
  registerCoreTools(registry, (slot) => corePlaces[slot] === "both");
  // Only ask_user has a default to choose here; skill_read, which the Mac selects too, is not on a phone.
  return registry.select({ ask_user: "jai-questions@2" });
}
