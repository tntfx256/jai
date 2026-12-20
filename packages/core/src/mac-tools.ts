import { isAbsolute, extname } from "node:path";
import { pathToFileURL } from "node:url";
import { ToolRegistry } from "@jai/engine/tools/registry";
import { registerCoreTools } from "@jai/engine/tools/core-tools";
import { createBashTool } from "@jai/bash-plugin/bash";
import { macBashPlugin } from "@jai/bash-plugin/plugin";
import { tavilyPlugin } from "@jai/web-plugin/plugin";
import { jaiBrowserPlugin } from "@jai/browser-plugin/plugin";
import { macImagesPlugin } from "@jai/images-plugin/plugin";
import { createFindPathsTool } from "@jai/files-plugin/find-paths";
import { macFilesPlugin } from "@jai/files-plugin/plugin";
import {
  createStreamingReadTool,
  createCompleteSearchTool,
  createBatchEditTool,
} from "@jai/files-plugin/files";
import type { ToolExecution, ToolImplementation } from "@jai/engine/tools/registry";
import type { TavilyKeyReader } from "@jai/web-plugin/tavily";
import type { ApproveShellCommand, ToolPlugin } from "@jai/plugin-api/tools";

export interface MacToolsOptions {
  workspaceRoot: string;
  /** Reads a secret a tool provider declared. */
  getSecret?: (id: string) => unknown;
  /** The secret `tavily`, by its older name. */
  getTavilyKey?: TavilyKeyReader;
  /** More providers, offered in Settings > Plugins after the built-in ones (a launch profile's). */
  plugins?: ToolPlugin<ToolExecution>[];
  /** Offers read_file, edit_file and search_files beside Bash. Off unless asked for: whether they beat Bash alone is a comparison still to run. */
  fileTools?: boolean;
  /** More implementations per slot, which a selection can choose by 'id@version'. */
  alternatives?: Record<string, ToolImplementation[]>;
  /** Wake a chat when a background job it started ends by itself (bash-jobs.ts); off by default. */
  wakeOnEnd?: boolean;
  /** A plain command goes on as a job after 30 seconds instead of being killed (bash-jobs.ts); off by default. */
  keepRunning?: boolean;
  approveShellCommand?: ApproveShellCommand;
  /** The implementation each slot uses, by 'id@version', in place of the first registered. skill_read is version 2 unless this selects another skill_read implementation. */
  selection?: Record<string, string>;
}
/** A trusted local tool profile: what to select, and what else to register. */
export interface ToolProfile {
  selection: Record<string, string>;
  alternatives?: Record<string, ToolImplementation[]>;
  plugins?: ToolPlugin<ToolExecution>[];
}

export function createMacTools({
  workspaceRoot,
  getSecret = async () => null,
  getTavilyKey,
  plugins = [],
  fileTools = false,
  alternatives = {},
  selection = {},
  wakeOnEnd = false,
  keepRunning = false,
  approveShellCommand,
}: MacToolsOptions) {
  const host = {
    workspaceRoot,
    wakeOnEnd,
    keepRunning,
    approveShellCommand,
    secret: (id: string) => (id === "tavily" && getTavilyKey ? getTavilyKey() : getSecret(id)),
  };
  // Registration order is the order of the definitions sent to the model, and each tool's first is its default: keep it.
  const registry = new ToolRegistry()
    .registerPlugin(macBashPlugin, host)
    .register("bash", createBashTool({ workspaceRoot, approveShellCommand }))
    .registerPlugin(tavilyPlugin, host);
  registerCoreTools(registry);
  // Offered only on a route that takes images (the contract's needsImages).
  registry.registerPlugin(macImagesPlugin, host);
  // Offered only on a turn whose engine was given a browser (ChatEngineOptions.browser).
  registry.registerPlugin(jaiBrowserPlugin, host);
  if (fileTools) {
    registry.registerPlugin(macFilesPlugin, host);
    registry.register("read_file", createStreamingReadTool({ workspaceRoot }));
    registry.register("edit_file", createBatchEditTool({ workspaceRoot }));
    registry.register("search_files", createCompleteSearchTool({ workspaceRoot }));
    if (selection.find_paths === "mac-files@1")
      registry.register("find_paths", createFindPathsTool({ workspaceRoot }));
  }
  for (const [slot, versions] of Object.entries(alternatives)) {
    for (const implementation of versions) registry.register(slot, implementation);
  }
  for (const plugin of plugins) registry.registerPlugin(plugin, host);
  // ask_user's second text is the default since the act eval's blocker task (10 December 2026): it asked on the card 4 of 4 times where the
  // first ended its reply on the question 4 of 4 times. 'jai-questions@1' selects the first.
  return registry.fix(selection).select({
    skill_read: "jai-workspace-skill@2",
    ask_user: "jai-questions@2",
    ...selection,
  });
}

// The profile is trusted local code loaded only by an explicit launch switch.
export async function loadToolProfile(file: string): Promise<ToolProfile> {
  if (!isAbsolute(file) || extname(file) !== ".mjs")
    throw Error("Choose an absolute local .mjs tool profile.");
  const { default: profile } = await import(pathToFileURL(file).href);
  if (
    !profile ||
    typeof profile !== "object" ||
    Array.isArray(profile) ||
    !profile.selection ||
    typeof profile.selection !== "object" ||
    Array.isArray(profile.selection) ||
    (profile.plugins !== undefined && !Array.isArray(profile.plugins)) ||
    Object.keys(profile).some((key) => !["selection", "alternatives", "plugins"].includes(key))
  ) {
    throw Error("The tool profile must export a selection and optional alternatives and plugins.");
  }
  return {
    alternatives: profile.alternatives,
    selection: profile.selection,
    plugins: profile.plugins,
  };
}
