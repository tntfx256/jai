import type {
  ToolImplementation,
  ToolPlugin,
  ToolFamily,
  ToolCallContext,
  ToolInput,
  ToolScope,
  ToolOperation,
} from "@jai/plugin-api/tools";
import {
  NATIVE_TOOL_FAMILIES,
  encodeExecution,
  toolExecuteArgs,
  toolResult,
  webSearchDiscoveryArgs,
  webReadDiscoveryArgs,
  webSearchEvidence,
  webReadEvidence,
  type NativeToolName,
} from "@jai/plugin-api/tool-wire";
import { checked } from "@jai/plugin-api/slot-wire";
import type { Method } from "./rpc.ts";
import type { Authority, InstalledBinding, PluginSupervisor } from "./supervisor.ts";
import { NativeToolScopes } from "./native-tool-services.ts";
import { PluginRpcError, validateValue, type Value } from "./wire.ts";

export const TOOL_METHODS: ReadonlyMap<string, Method> = new Map([
  // A file edit, browser action or Bash request may have completed before a lost response.
  // Treat interruptions conservatively, never replay mutations.
  [
    "tool.execute",
    {
      args: checked(toolExecuteArgs),
      result: checked(toolResult),
      mutates: true,
      timeoutMs: 360_000,
    },
  ],
  [
    "tool.search",
    {
      args: checked(webSearchDiscoveryArgs),
      result: checked(webSearchEvidence),
      timeoutMs: 60_000,
    },
  ],
  [
    "tool.read",
    { args: checked(webReadDiscoveryArgs), result: checked(webReadEvidence), timeoutMs: 60_000 },
  ],
]);

const IDENTITIES: Record<NativeToolName, { id: string; version: string }> = {
  web_search: { id: "tavily-search", version: "1" },
  web_fetch: { id: "tavily-extract", version: "1" },
  read_file: { id: "mac-files", version: "1" },
  edit_file: { id: "mac-files", version: "1" },
  search_files: { id: "mac-files", version: "1" },
  view_image: { id: "mac-images", version: "1" },
  browser: { id: "jai-browser", version: "1" },
  browser_screenshot: { id: "jai-browser", version: "1" },
  bash: { id: "mac-bash", version: "2" },
};
const PROVIDERS = {
  web: { id: "tavily", version: "1", label: "Tavily", line: "Searches and reads pages" },
  files: {
    id: "mac-files",
    version: "1",
    label: "This Mac",
    line: "Reads, edits and searches files",
  },
  images: { id: "mac-images", version: "1", label: "This Mac", line: "Looks at pictures" },
  browser: {
    id: "jai-browser",
    version: "1",
    label: "Browser pane",
    line: "Opens and uses pages in the Browser pane",
  },
  bash: { id: "mac-bash", version: "2", label: "This Mac", line: "Runs commands on this Mac" },
};

export type QualifiedToolUse = (
  binding: InstalledBinding,
  authority: Authority,
  method: "tool.execute" | "tool.search" | "tool.read",
) => void;

export interface InstalledToolOptions {
  supervisor: PluginSupervisor;
  binding: InstalledBinding;
  family: ToolFamily;
  scopes: NativeToolScopes;
  /** Names from the actually verified and approved manifest, never an activation result. */
  allowedServices: ReadonlySet<string>;
  /** Host reads current installed/trust state before returning a remote result. */
  current(binding: InstalledBinding): boolean;
  /** Observe a successful result only after host semantic verification and the current generation/grant check. */
  onQualifiedUse?: QualifiedToolUse;
}

export function createInstalledToolPlugin(options: InstalledToolOptions): ToolPlugin {
  const { family, binding, supervisor, scopes } = options;
  if (binding.id !== "jai/" + family) throw new PluginRpcError("PERMISSION_DENIED");
  function qualify(authority: Authority, method: Parameters<QualifiedToolUse>[2]) {
    if (supervisor.status(binding.id) !== "ready") return;
    try {
      options.onQualifiedUse?.(binding, authority, method);
    } catch {
      // Lifecycle accounting must not change the result of an already verified tool invocation.
    }
  }
  function create(name: NativeToolName): ToolImplementation {
    const execute = async (input: ToolInput, execution: ToolCallContext) => {
      if (!options.current(binding)) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
      if (!validateValue(input)) throw new PluginRpcError("INVALID_ARGUMENT");
      const lease = supervisor.acquire(binding.id, binding);
      let close: (() => void) | undefined;
      try {
        const scope = await scopes.open(binding, name, input, execution, options.allowedServices);
        close = scope.close;
        const value = await lease.call(
          "tool.execute",
          {
            session: scope.id,
            name,
            input: scope.input,
            execution: encodeExecution(execution, scopes.workspaceRoot),
          },
          scope.authority,
          { signal: scope.signal },
        );
        const result = toolResult(value);
        await scope.verifyResult(result);
        scope.signal.throwIfAborted();
        if (!options.current(binding)) throw new PluginRpcError("OUTCOME_UNKNOWN");
        if (result.isError !== true) qualify(scope.authority, "tool.execute");
        return result;
      } finally {
        close?.();
        lease.release();
      }
    };
    const implementation: ToolImplementation = { ...IDENTITIES[name], execute };
    const discoveryRun = async (
      operation: ToolOperation,
      input: Value,
      selected: Readonly<ToolScope>,
      execution: ToolCallContext,
      limit?: number,
    ) => {
      if (!options.current(binding)) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
      const access = await scopes.webAccess(binding, operation, selected, execution);
      if (!access) throw new PluginRpcError("PERMISSION_DENIED");
      const lease = supervisor.acquire(binding.id, binding);
      let close: (() => void) | undefined;
      try {
        const scope = await scopes.open(binding, name, input, execution, options.allowedServices, {
          operation,
          scope: selected,
          revision: access.revision,
          limit,
        });
        close = scope.close;
        const args = {
          session: scope.id,
          name,
          input: scope.input,
          execution: encodeExecution(execution, scopes.workspaceRoot),
        };
        if (operation === "search") {
          const value = await lease.call(
            "tool.search",
            { ...args, limit: limit! },
            scope.authority,
            { signal: scope.signal },
          );
          const result = webSearchEvidence(value);
          await scope.verifySearch(result);
          scope.signal.throwIfAborted();
          if (!options.current(binding)) throw new PluginRpcError("PERMISSION_DENIED");
          qualify(scope.authority, "tool.search");
          return { operation: "search" as const, result };
        }
        const value = await lease.call("tool.read", args, scope.authority, {
          signal: scope.signal,
        });
        const result = webReadEvidence(value);
        await scope.verifyRead(result);
        scope.signal.throwIfAborted();
        if (!options.current(binding)) throw new PluginRpcError("PERMISSION_DENIED");
        qualify(scope.authority, "tool.read");
        return { operation: "read" as const, result };
      } finally {
        close?.();
        lease.release();
      }
    };
    if (name === "web_search" && options.allowedServices.has("search"))
      implementation.provides = {
        search: {
          apiVersion: 1,
          access: (scope, context) =>
            options.current(binding) ? scopes.webAccess(binding, "search", scope, context) : null,
          async run(request, scope, execution) {
            const evidence = await discoveryRun(
              "search",
              { query: request.query },
              scope,
              execution,
              request.limit,
            );
            if (evidence.operation !== "search") throw new PluginRpcError("INVALID_ARGUMENT");
            return evidence.result;
          },
        },
      };
    if (name === "web_fetch" && options.allowedServices.has("read"))
      implementation.provides = {
        read: {
          apiVersion: 1,
          access: (scope, context) =>
            options.current(binding) ? scopes.webAccess(binding, "read", scope, context) : null,
          async run(itemKey, scope, execution) {
            const evidence = await discoveryRun("read", { url: itemKey }, scope, execution);
            if (evidence.operation !== "read") throw new PluginRpcError("INVALID_ARGUMENT");
            return evidence.result;
          },
        },
      };
    if (name === "bash") {
      const native = scopes.shell;
      if (!native || !native.supportsJobs) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
      // The host owns jobs and lifecycle callbacks directly, including on process faults and removal.
      // No plugin-returned PID, listener or closure is accepted by the engine.
      Object.assign(implementation, {
        id: native.id,
        version: native.version,
        supportsJobs: native.supportsJobs,
        keepsRunning: native.keepsRunning,
        wakeOnEnd: native.wakeOnEnd,
        listJobs: native.listJobs?.bind(native),
        jobOutput: native.jobOutput?.bind(native),
        stopJob: native.stopJob?.bind(native),
        archiveJob: native.archiveJob?.bind(native),
        onJobs: native.onJobs?.bind(native),
        onJobEnded: native.onJobEnded?.bind(native),
        jobEndSeen: native.jobEndSeen?.bind(native),
        stopChats: native.stopChats?.bind(native),
        stopOwners: native.stopOwners?.bind(native),
        shutdown: () => scopes.retire(binding),
      });
    }
    return implementation;
  }
  return {
    family,
    where: "mac",
    ...PROVIDERS[family],
    ...(family === "web"
      ? { settings: [{ id: "tavily", kind: "secret", label: "Tavily key" }] }
      : {}),
    create: () =>
      Object.fromEntries(NATIVE_TOOL_FAMILIES[family].map((name) => [name, create(name)])),
  };
}
