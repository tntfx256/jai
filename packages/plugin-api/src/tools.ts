// What a tool implementation is built against. The contract each one fills (its name, schema, roles, approvals and result limit)
// is the engine's (engine/src/tools/registry.ts); an implementation supplies identity and execution.
import type { BrowserCapability } from "./browser.ts";
import type { JobEnd, JobInfo, JobOutput, ToolResult } from "./contracts.ts";

/** A chat, or an agent (a non-interactive chat that another one started). */
export type ToolRole = "chat" | "agent";
/**
 * The arguments a contract's parse() returned. Each slot's contract fixes their shape, so the registry sees them as untyped;
 * an implementation annotates the arguments it takes.
 */
export type ToolInput = Record<string, any>;
/** What any tool may be told of its call. The engine's ToolExecution adds the capabilities only the core's own slots use. */
export interface ToolCallContext {
  chatId: string;
  /** The actual chat owning work, even when its workspace and job list are shared with a parent. */
  ownerChatId?: string;
  workspaceFolder?: string;
  /** Engine-owned spill directory root, isolated from the chat's scratch working directory. */
  spillRoot?: string;
  role: ToolRole;
  turnId: string;
  toolCallId: string;
  signal: AbortSignal;
  /** The longest result this turn keeps whole: a tool that makes its own preview (bash) holds to it. */
  resultChars?: number;
  /** Ends with the turn being stopped, not with its end: for work a call leaves running. */
  turnSignal?: AbortSignal;
  /** Present only when the host gave the engine a browser. */
  browser?: BrowserCapability;
  /** The host supplies this only for managed calls in an equipped invocation. */
  tools?: ToolDiscoveryService;
}
export type ToolOperation = "search" | "read";
export interface ToolIdentity {
  name: string;
  id: string;
  version: string;
}
export interface ToolScope {
  account?: string;
  workspace?: string;
}
export type ToolCapabilityContext = Pick<
  ToolCallContext,
  "chatId" | "ownerChatId" | "role" | "workspaceFolder"
>;
export interface ToolCapabilityAccess {
  /** Change on every access change, including loss and restoration. Never reuse a revision. */
  revision: string;
  /** An authoritative membership check within the exact approved scope (sync or async). */
  contains?(itemKey: string): boolean | Promise<boolean>;
  /** Batched membership check for out-of-process plugins, avoiding N+1 IPC round trips. */
  checkAccess?(
    itemKeys: readonly string[],
  ): Readonly<Record<string, boolean>> | Promise<Readonly<Record<string, boolean>>>;
}
export interface ToolSearchRequest {
  query: string;
  limit?: number;
}
export interface ToolSearchHit {
  itemKey: string;
  excerpt: string;
  attribution: string;
  reader?: { name: string; itemKey: string };
}
export interface ToolSearchEvidence {
  hits: ToolSearchHit[];
  hasMore: boolean;
}
export interface ToolReadEvidence {
  itemKey: string;
  text: string;
  attribution: string;
  truncated: boolean;
}
export interface ToolReadRef {
  readerHandle: string;
  itemRef: string;
}
export interface ToolDescriptor extends ToolIdentity {
  description: string;
  operation: ToolOperation;
  apiVersion: 1;
  handle: string;
}
export interface ToolFailure {
  status: "invalid_request" | "denied" | "capacity" | "unavailable" | "cancelled" | "timed_out";
}
export type ToolDiscoveryReply = { status: "ok"; tools: ToolDescriptor[] } | ToolFailure;
export type ToolSearchReply =
  | {
      status: "ok";
      hits: { excerpt: string; attribution: string; readRef?: ToolReadRef }[];
      truncated: boolean;
    }
  | ToolFailure;
export type ToolReadReply =
  | { status: "ok"; text: string; attribution: string; truncated: boolean }
  | ToolFailure;
export interface ToolDiscoveryService {
  discoverTools(operation: ToolOperation): Promise<ToolDiscoveryReply>;
  search(handle: string, request: ToolSearchRequest): Promise<ToolSearchReply>;
  read(readerHandle: string, itemRef: string): Promise<ToolReadReply>;
}
export interface ToolProvides<E extends ToolCallContext> {
  search?: {
    apiVersion: 1;
    /** Return null when this handler cannot restrict the native operation to the approved scope. */
    access(
      scope: Readonly<ToolScope>,
      context: ToolCapabilityContext,
    ): ToolCapabilityAccess | null | Promise<ToolCapabilityAccess | null>;
    run(
      request: ToolSearchRequest & { limit: number },
      scope: Readonly<ToolScope>,
      execution: E,
    ): ToolSearchEvidence | Promise<ToolSearchEvidence>;
  };
  read?: {
    apiVersion: 1;
    /** Return null when this handler cannot restrict the native operation to the approved scope. */
    access(
      scope: Readonly<ToolScope>,
      context: ToolCapabilityContext,
    ): ToolCapabilityAccess | null | Promise<ToolCapabilityAccess | null>;
    run(
      itemKey: string,
      scope: Readonly<ToolScope>,
      execution: E,
    ): ToolReadEvidence | Promise<ToolReadEvidence>;
  };
}
/** One implementation of a slot. The contract it fills is the registry's; this supplies identity and execution. */
export interface ToolImplementation<E extends ToolCallContext = ToolCallContext> {
  id: string;
  version: string;
  provides?: ToolProvides<E>;
  execute(input: ToolInput, execution: E): ToolResult | Promise<ToolResult>;
  /** True for a bash that also runs background jobs, which swaps in the job-aware contract. */
  supportsJobs?: boolean;
  /** A job bash whose plain commands go on as jobs after 30 seconds, and which can wait for a job (bash-jobs.ts `keepRunning`). */
  keepsRunning?: boolean;
  /** Registry-owned contract version, independent of implementation identity. */
  contractVersion?: string;
  shutdown?(): unknown;
  stopChats?(ids: readonly string[]): unknown;
  stopOwners?(ids: readonly string[]): unknown;
  /** The app's side of background jobs (bash-jobs.ts). Methods accept sync or Promise returns for out-of-process tool plugins. */
  listJobs?(chatId: string): JobInfo[] | Promise<JobInfo[]>;
  jobOutput?(chatId: string, jobId: string): JobOutput | null | Promise<JobOutput | null>;
  stopJob?(chatId: string, jobId: string): boolean | Promise<boolean>;
  archiveJob?(chatId: string, jobId: string): boolean | Promise<boolean>;
  onJobs?(listener: (chatId: string) => void): () => void;
  /** A job bash that reports jobs ending by themselves (bash-jobs.ts `wakeOnEnd`); its definition says the chat is woken. */
  wakeOnEnd?: boolean;
  onJobEnded?(listener: (end: JobEnd) => void): () => void;
  jobEndSeen?(chatId: string, jobId: string): boolean | Promise<boolean>;
}

/**
 * Where a tool can run: on the Mac only (it needs a shell, a folder on disk, the Mac's browser or another program of the Mac), or on
 * both the Mac and a phone.
 */
export type ToolPlace = "both" | "mac";
/** A kind of tools one provider supplies together. The core owns which tools make up each (engine/src/tools/registry.ts). */
export type ToolFamily = "web" | "bash" | "files" | "images" | "browser";
/** A setting a provider declares, drawn under its row in Settings > Plugins. A secret is kept encrypted by the app. */
export interface ToolSetting {
  /** The provider's id, or starts with `<id>-`: no provider can name another's secret. */
  id: string;
  kind: "secret";
  label: string;
}
/** Approval is for one exact resolved command and folder. The host can revoke it while the command runs. */
export type ApproveShellCommand = (request: {
  command: string;
  cwd: string;
  chatId?: string;
  signal?: AbortSignal;
}) => Promise<AbortSignal>;

/** What the host gives a provider to make its tools with. */
export interface ToolPluginHost {
  workspaceRoot: string;
  /** Reads a secret this provider declared; any other id throws. It may be sync or async, so it is read at each call. */
  secret(id: string): unknown;
  /**
   * The `fetch` a provider that calls a network API makes its requests with (the web tools'). The Mac passes none and the global one
   * is used, read at each call; a phone passes one that is not bound by the web view's cross-origin rules.
   */
  fetch?: typeof globalThis.fetch;
  /** Bash: wake a chat when a background job ends by itself, and let a slow command go on as one (bash-jobs.ts). */
  wakeOnEnd?: boolean;
  keepRunning?: boolean;
  /** Host-owned approval at the shell execution boundary. */
  approveShellCommand?: ApproveShellCommand;
}
/** A provider of one family's tools, chosen as a whole in Settings > Plugins. */
export interface ToolPlugin<E extends ToolCallContext = ToolCallContext> {
  family: ToolFamily;
  /** The choice is saved as `<id>@<version>`. Its own namespace: not the ids of the implementations it makes. */
  id: string;
  version: string;
  label: string;
  line: string;
  settings?: readonly ToolSetting[];
  /** Where this provider's tools can run. Absent means the Mac only, so a provider written before this, or a launch profile's, stays on the Mac. */
  where?: ToolPlace;
  /** One implementation for each tool of the family, by tool name. */
  create(host: ToolPluginHost): Record<string, ToolImplementation<E>>;
}

/** Progress event emitted by an organizer plugin (e.g. `jai/planner`) during sync or refresh. */
export interface OrganizerProgressEvent {
  phase: string;
  message?: string;
  done?: number;
  total?: number;
}

/** Generic contract for an organizer plugin (such as `jai/planner`) that provides tools, views, and proposal actions. */
export interface OrganizerPlugin<E extends ToolCallContext = ToolCallContext> {
  id: string;
  version: string;
  label: string;
  tools(
    host: ToolPluginHost,
  ): Record<string, ToolImplementation<E>> | Promise<Record<string, ToolImplementation<E>>>;
  applyProposal?(
    proposalId: string,
  ): Promise<{ ok: boolean; error?: string; detail?: Record<string, unknown> }>;
  dismissProposal?(proposalId: string): Promise<{ ok: boolean }>;
  refresh?(options?: { force?: boolean }): Promise<void>;
  onProgress?(listener: (event: OrganizerProgressEvent) => void): () => void;
  dispose?(): void | Promise<void>;
}

/** Settings list contains grants a person may edit; invocation handles never leave the broker. */
export interface DiscoverySettings {
  active: boolean;
  sources: {
    id: string;
    pluginId: string;
    name: string;
    operation: ToolOperation;
    enabled: boolean;
  }[];
}
export interface DiscoveryChange {
  lineage: string;
  hash: string;
  source: string;
  enabled: boolean;
}
