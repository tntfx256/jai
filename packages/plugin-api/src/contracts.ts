/**
 * The types the engine and the providers share: a route, the messages of one request, the tools offered with it, and the
 * transport that runs it. Both packages import them from here, so the seam between them is checked by the compiler.
 */
import type { ContextReplyBudget } from "./context.ts";

export type {
  MediaCapabilitySpec,
  Route,
  RouteCooldown,
  AttachmentKind,
  AttachmentStatus,
  AttachmentSummary,
} from "@tntfx/jai-core-client/types";
import type { Route, RouteCooldown } from "@tntfx/jai-core-client/types";
export type {
  ToolActivityEntry,
  ToolDetail,
  ScheduleCard,
  PlannerEventFields,
  PlannerTodoFields,
  PlannerAnswer,
  PlannerOp,
  PlannerDraftFields,
  PlannerEmailFields,
  PlannerChangeState,
  PlannerChange,
} from "@tntfx/jai-core-client/types";

/** Multimodal payload part carried on a user ChatMessage. */
export type MessagePart =
  | {
      type: "image";
      attachmentId?: string;
      mimeType: string;
      filename?: string;
      byteSize?: number;
      width?: number;
      height?: number;
      estimatedTokens?: number;
      data: string;
    }
  | {
      type: "pdf";
      attachmentId?: string;
      mimeType: "application/pdf";
      filename: string;
      byteSize?: number;
      pageCount?: number;
      estimatedTokens?: number;
      data: string;
    }
  | {
      type: "text_file";
      attachmentId?: string;
      filename: string;
      mimeType: string;
      byteSize?: number;
      text: string;
    };

/** A picture as a part of a message or of a tool's result. */
export type ImagePart = Extract<MessagePart, { type: "image" }>;

/**
 * One message of a request. A system message with `instructions` goes through the provider's instruction channel; one with `operating`
 * too is the Instructions choice's operating text, first in the request (instructions.ts), which an adapter may place its own lines after.
 * `choice` marks the other text an Instructions choice sends in its own format (a loader's files). With `operating` or `choice` anywhere in
 * the request the choice leads, and an adapter sends no fixed line of JAI's own before it. `userInstructions` marks a system message sent
 * as a trusted message in the user's role before the conversation, as Codex, Claude Code and Gemini CLI send their files; without the
 * instruction channel it is untrusted, like any other system message.
 */
export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  instructions?: boolean;
  operating?: boolean;
  choice?: boolean;
  userInstructions?: boolean;
  parts?: readonly MessagePart[];
  /** On an assistant message: the tool calls that reply made, before its text. */
  exchange?: readonly ToolExchange[];
}

/** One tool call of an earlier reply and what it returned, as the model was given it. */
export interface ToolExchange {
  /** The stored call's own id, which no provider gave. */
  id: string;
  name: string;
  /** The arguments, as JSON text. */
  arguments: string;
  result: string;
  isError?: true;
  /**
   * What the database keeps for a call whose result is workspace text the engine still holds (a skill or memory read): its label. Set
   * only under Claude Code's or Codex's context choice, whose summary takes the label, as tool history does, and not the text.
   */
  label?: string;
}

/** Tokens the provider counted for one request. cachedTokens is the part of inputTokens it read from its prompt cache. */
export interface Usage {
  inputTokens: number;
  outputTokens?: number;
  cachedTokens?: number;
}

/** One request to the model within a reply: what the provider counted, how large the request was and how long it took. */
export interface RoundReport {
  /** 0 for the first request of the reply. */
  n: number;
  usage?: Usage;
  /** Characters of the request as the adapter serialized it for the wire. */
  requestChars: number;
  /** UTF-8 bytes of the serialized JSON wire payload sent in the HTTP request. */
  requestBytes?: number;
  /** Tool calls the model asked for in its answer. */
  toolCalls: number;
  /** Times the request was sent again after a transient failure. Each of them sent requestChars too. */
  retries: number;
  /** True when the request failed without recovery. An output cap may still report usage. User cancellation leaves this unset. */
  failed?: boolean;
  /** Explicit provider output cap: recovery was attempted, or the reply stopped. */
  outputLimit?: "retry" | "stop";
  ms: number;
}

/** The subset of JSON Schema the tool contracts use: objects, strings, arrays and integers. */
export interface JsonSchema {
  type?: string;
  description?: string;
  enum?: readonly unknown[];
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
}

/** What a model sees of a tool. */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** True for a tool that only reads: calls to it in one answer may run at the same time. */
  parallel?: boolean;
  /**
   * True for a tool whose successful results the model reads in sequence and needs to keep whole while it reads (the pages of a long skill).
   * Proactive observation masking leaves them alone; masking for an exhausted context goes to them last.
   */
  retain?: boolean;
  /** True for a tool that answers with a picture: offered only on a route that takes PNG and JPEG images. */
  needsImages?: boolean;
}

/** A tool call a model asked for: its ID for the call, the tool's name and the parsed arguments. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface SpillMeta {
  path: string;
  bytes: number;
  lines: number;
  capped?: boolean;
}

/**
 * A generic confirmation/proposal card requested by an organizer or tool plugin (Apply / Don't Apply),
 * replacing hardcoded planner-specific write-tool lists in Core.
 */
export interface ToolProposalCard {
  id?: string;
  kind: string;
  title: string;
  summary?: string;
  detail?: Record<string, unknown>;
  applyLabel?: string;
  dismissLabel?: string;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  spill?: SpillMeta;
  /**
   * Pictures the model looks at beside `content`, always PNG or JPEG. They live in the turn that asked for them: never in tool
   * history, the log or a later turn. A failed call carries none.
   */
  images?: readonly ImagePart[];
  /** What tool history keeps instead of `content`, when the content holds workspace text or other people's data the history must not. Never sent to the model. */
  record?: string;
  /** Optional confirmation/proposal card emitted by an organizer or write-proposing tool plugin. */
  proposalCard?: ToolProposalCard;
}

/** The engine's side of tool use for one turn: what it offers and how it runs a call. */
export interface ToolHost {
  readonly definitions: readonly ToolDefinition[];
  /** Never rejects for a bad or refused call: the model reads the refusal as an error result. */
  call(call: ToolCall): Promise<ToolResult>;
  /** True once a call was refused because the turn's cap was spent. */
  readonly exhausted?: boolean;
  /** Optional synchronous spill callback for oversized outputs cut during context bounding. */
  spill?(name: string, text: string, callId?: string): SpillMeta | null;
}

/** What an account last reported about its quota, and when JAI last used it. */
export interface RouteQuota {
  usedPercent?: number;
  lastUsedAt?: number;
  scope?: string;
  resetSeconds?: number;
}

/** An error that carries a machine-readable code; a usage limit adds when it resets and which model it covers. */
export interface CodedError extends Error {
  /** 'ACCOUNT_REAUTH_REQUIRED': the provider definitively rejected this account's sign-in, so Automatic may use another account and the message says how to reconnect. */
  code?: string;
  status?: number;
  scope?: string;
  resetSeconds?: number;
  providerCode?: string;
  source?: "http" | "stream";
  retryAt?: number;
  /** The service's own id for the failed request, when it sent one. */
  requestId?: string;
  /** False when a rate limit came with none of the headers that describe the plan's quota. */
  quotaInfo?: boolean;
}

/** A turn's reply: the text, or the text with a flag that the turn stopped for a checkpoint. */
export type RunResult =
  | string
  | { content: string; checkpoint?: boolean; checkpointAt?: number; agentSessionId?: string }
  | null
  | undefined;

/** One request to a model. onDelta receives streamed text; tools is set when the turn offers tools. */
export interface RunRequest {
  route: Route;
  /** Host-selected purpose and exact primary route for a scoped compaction request. */
  purpose?: "compaction" | "reflection" | "curation" | "work-check" | "loop-check";
  compactionFor?: string;
  messages: ChatMessage[];
  /** Disable initial-round rate-limit retries when another route is available. */
  retryRateLimits?: boolean;
  signal?: AbortSignal;
  /** A scoped background request must cancel provider catalog work when its own signal is revoked. */
  cancelProviderDiscovery?: boolean;
  /** Send `instructions` messages through the provider's instruction channel. */
  systemChannel?: boolean;
  /** The user initiated this turn and explicitly selected the route. */
  userTurn?: boolean;
  /** The context choice's limits for this reply (context.ts `ContextSlot.budget`). Absent when rounds.ts sets its own. */
  contextBudget?: ContextReplyBudget;
  /** The request belongs to a turn of an ordinary chat whose user picked this route. */
  chatPick?: boolean;
  /** Opaque per-conversation prompt-cache routing key. */
  cacheKey?: string;
  agentSession?: {
    chatId: string;
    cwd: string | null;
    sessionId?: string;
    interactive: boolean;
  };
  onDelta?: (text: string) => void;
  onUsage?: (usage: Usage) => void;
  /** Called after each request to the model within the reply. onUsage reports only the first, which measures the context as built. */
  onRound?: (round: RoundReport) => void;
  /** Subscription providers report what the response headers said about the quota. */
  onQuota?: (patch: RouteQuota) => void;
  tools?: ToolHost;
  /** Recent tool rounds kept verbatim during client-side observation masking. */
  keepRecentRounds?: number;
  /** Recent tool rounds kept verbatim during Tier-1 proactive batch observation masking (default 4). */
  proactiveKeepRecentRounds?: number;
  /** Minimum stale unmasked tool output characters required to trigger a Tier-1 batch mask (default 64,000; 0 disables). */
  proactiveMaskMinChars?: number;
  /** Minimum fraction of the soft context budget (`context.soft`) before Tier-1 proactive batch masking activates (default 0.5). */
  proactiveMinBudgetShare?: number;
  /** Optional callback checked between tool rounds to inject queued user steering messages mid-turn within `maxChars`. */
  pollSteering?: (maxChars: number) => string[] | Promise<string[]>;
  /** The playbook lessons this request carries, by ID, name and revision, for a caller that records exposure per request. */
  lessons?: { id: string; name: string; rev: number }[];
  /**
   * The turn's log (logging.ts), given only while a logger records: an adapter calls it with each request it puts on the wire and
   * each event it reads back, where the wire already is, and builds nothing when it is absent. The engine redacts what it writes.
   */
  trace?: (event: WireEvent) => void;
}

/** One thing on the wire, as an adapter reports it to the turn's log. */
export interface WireEvent {
  /** "out" for what JAI sent, "in" for what came back. */
  dir: "out" | "in";
  /** What it is, in the adapter's terms: "request", "event", "block", "argv", "system", "stdin", "jsonrpc". */
  kind: string;
  /** The round of the reply, from 0 as turn_rounds counts; absent for what is sent before the first round. */
  round?: number;
  [field: string]: unknown;
}

/**
 * Why a provider offered no routes in a discovery: it was asked and did not answer. A provider that answered with no routes (nothing
 * signed in) is no problem. `message` is a fixed sentence for the person, never the provider's own text.
 */
export interface DiscoveryProblem {
  /** The `route.provider` values the provider serves. */
  providers: string[];
  /** Billed to an API key. */
  keyed: boolean;
  kind: "unreachable" | "timeout" | "signin" | "http" | "failed";
  /** What the person is told: "ChatGPT could not be reached." */
  message: string;
  /** How long the provider was waited for. */
  ms: number;
  /** The HTTP status, when it answered with one. */
  status?: number;
}

/** ADR 0001 D15: core routing-authority metadata declared per provider plugin. */
export interface ProviderAuthority {
  /** Subscription plan vs user-billed API key. */
  billing: "subscription" | "api-key";
  /** Whether tool results from this provider may be shared across turns with other providers that also set `sharesResults: true`. */
  sharesResults?: boolean;
  /** Only one connected account is active at a time (e.g. ChatGPT). */
  singleActiveAccount?: boolean;
  /** 'account' (default): usage limits belong to the account; 'route': to one model of it. */
  quotaScope?: "account" | "route";
  /** Provider reports quota patches from response headers during a turn. */
  reportsQuota?: boolean;
  /** Routes depend on the pinned selection, so discoveries for different pins are cached apart. */
  routesDependOnPin?: boolean;
  /** Available only through an explicit user selection, excluded from Automatic discovery. */
  explicitOnly?: boolean;
  /** Picker/Automatic discovery timeout in ms; a pin waits for its model. */
  discoveryTimeoutMs?: number;
  /** Provider manages its own agentic tool loop and session state (Route C / ACP). */
  managedSession?: boolean;
}

/** Serializable image-admission state for a cross-process ModelSession (no sync token callbacks). */
export interface SessionMediaPolicy {
  /** Route fields passed to Core's local `estimateMediaTokens(image, route)`. */
  route: Pick<Route, "provider" | "model" | "wireModel">;
  /** Base64/wire bytes already held by the opening request (including user attachments). */
  bytes: number;
  /** Estimated media token units (`tokens * 4`) held by tool pictures so far. */
  units: number;
}

/** Serializable continuation descriptor carried by an OutputLimitError. */
export interface OutputLimitContinuation {
  chars: number;
  /** Asserts that the staged continuation contains all text emitted by the capped response, exactly as emitted. */
  includesText?: boolean;
  /** Optional in-process commit callback; cross-process sessions omit this and implement `session.commitContinuation()`. */
  commit?: () => void | Promise<void>;
}

/** Result of `ModelSession.maskObservations`: reclaimed text chars, or chars plus updated media totals for cross-process sessions. */
export type MaskObservationsResult =
  | number
  | { reclaimed: number; mediaUnits?: number; mediaBytes?: number };

/** Serializable permission prompt forwarded by a managed ACP session (Route C). */
export interface ManagedSessionPermissionRequest {
  title: string;
  detail?: string;
  cwd?: string;
}

/** Result returned by a managed ACP session (Route C). */
export interface ManagedSessionResult {
  content: string;
  agentSessionId?: string;
}

/** Serializable account summary reported by a provider plugin. */
export interface ProviderAccountSummary {
  id: string;
  label?: string;
  email?: string | null;
  needsConsent?: boolean;
  connected?: boolean;
  canSignOut?: boolean;
  signInAvailable?: boolean;
  subscriptionType?: string;
  keepsCliSignIn?: boolean;
  inUse?: boolean;
  detail?: string;
}

/** Serializable connection status reported by a provider plugin. */
export interface ProviderStatusSummary {
  id: string;
  status: "connected" | "signed-out" | "unavailable";
  detail?: string;
}

/** Serializable host callbacks for a managed ACP session (Route C). */
export interface ManagedSessionHost {
  askPermission?: (
    request: ManagedSessionPermissionRequest,
    signal?: AbortSignal,
  ) => Promise<boolean>;
}

/**
 * Uniform async contract for a model provider plugin (Routes A/B HTTP & CLI via `openSession`,
 * or Route C managed ACP via `runManagedSession`), usable both in-process and over a plugin-host RPC bridge.
 */
export interface ProviderPlugin<Session = unknown, Retry = unknown> {
  readonly id: string;
  readonly label: string;
  readonly providerIds: readonly string[];
  readonly authority: ProviderAuthority;
  routes(options?: {
    pinned?: string;
    timeoutMs?: number;
    matchesPin?: (route: Route) => boolean;
    signal?: AbortSignal;
  }): Promise<Route[]>;
  /** Routes A & B (HTTP & CLI): opens a session for Core's `runRounds` loop. */
  openSession?(request: RunRequest): Promise<{ session: Session; retry?: Retry }>;
  /** Route C (managed ACP): runs a provider-managed agent turn using host `askPermission` RPC. */
  runManagedSession?(request: RunRequest, host?: ManagedSessionHost): Promise<ManagedSessionResult>;
  listAccounts?(): Promise<ProviderAccountSummary[]>;
  useAccount?(accountId: string): Promise<void>;
  signIn?(accountId?: string): Promise<void>;
  cancelSignIn?(): Promise<void>;
  signOut?(accountId: string): Promise<void>;
  saveKey?(key: string): Promise<void>;
  removeKey?(): Promise<void>;
  status?(): Promise<ProviderStatusSummary[]>;
  /** ADR 0001 D17: drains in-flight sign-in or token refresh work (up to 20s) before Off/Remove. */
  settle?(): Promise<void>;
}

/** What the engine needs from the providers: models to offer and a way to run one. */
export interface Transport {
  run(request: RunRequest): Promise<RunResult>;
  /** Optional session opener allowing Core (`ChatEngine`) to execute `runRounds` directly instead of inside a provider. */
  openSession?(
    request: RunRequest,
  ): Promise<{ session: unknown; retry?: unknown; finalize?: (error?: unknown) => void } | null>;
  /** ADR 0001 D15 core routing-authority metadata for a provider ID. */
  authorityFor?(provider: string | undefined): ProviderAuthority | undefined;
  /** False when no Models provider plugin is registered. */
  hasProviders?(): boolean;
  routes?(options?: {
    preferred?: string;
    includeKeys?: boolean;
    excludeProviders?: readonly string[];
    signal?: AbortSignal;
  }): Promise<Route[]>;
  /** `routes`, with the providers that did not answer: the same discovery, cached with it. */
  routesDetailed?(options?: {
    preferred?: string;
    includeKeys?: boolean;
    excludeProviders?: readonly string[];
    signal?: AbortSignal;
  }): Promise<{ routes: Route[]; problems: DiscoveryProblem[] }>;
  quotaFor?(route: Route): RouteQuota | undefined;
  cooldowns?(): RouteCooldown[];
  isQuotaError?(error: unknown): boolean;
}

/** A background job whose command ended by itself (not stopped, killed or cut off by a shutdown), as `onJobEnded` reports it. */
export interface JobEnd {
  /** The workspace the job ran in: the chat, or for an agent's job its starter. */
  chatId: string;
  /** The chat or agent that started it. */
  ownerChatId: string;
  job: JobInfo;
  /** The end of its output as a person reads it: at most the last 20 lines and 2,000 characters. */
  output: string;
}

/** A background job as the app shows it. Jobs live in memory: none of this outlasts the app. */
export interface JobInfo {
  id: string;
  command: string;
  state: "running" | "done" | "failed" | "stopped";
  startedAt: string;
  endedAt: string | null;
  exitCode?: number;
  /** The chat or agent that started it. */
  ownerChatId: string;
  /** The last line it printed, cleaned of terminal codes. */
  lastLine: string;
  /** A stop was asked for and the process has not ended yet. */
  stopping?: boolean;
  /** The user took it out of the list. The model can still read it. */
  archived?: boolean;
}

/** The end of a job's output, cleaned of terminal codes. */
export interface JobOutput {
  output: string;
  /** Older output is not included. */
  truncated: boolean;
}

export type {
  InboxItem,
  CoordinationInbox,
  OpenDecision,
  SkillLine,
  SkillCard,
} from "@tntfx/jai-core-client/types";

export type { ChatListRow } from "@tntfx/jai-core-client/types";

/** Where a chat's commands run: its own folder, or the nearest folder's above it (`from`), or its private folder (`folder` is null). */
export interface ChatWorkspace {
  folder: string | null;
  own: boolean;
  from: { id: string; name: string } | null;
  /** The folder is not there, or is not what was chosen: commands are refused until another one is. */
  missing: boolean;
  /** Set when the chat moved itself to a worktree of the attached folder's repository. */
  worktree?: { project: string; branch: string };
}

export type { ChatSummary } from "@tntfx/jai-core-client/types";

/** The colours a calendar or an account can take in the Planner (docs/design/planner.md, "Colours"). */
export const PLANNER_TONES = ["red", "orange", "green", "teal", "accent", "purple"] as const;
export type PlannerTone = (typeof PLANNER_TONES)[number];
/**
 * The Planner's calendars menu, kept in JAI's settings and never written to Outlook or Google: the calendars not shown, and the colours
 * picked. A calendar is "account address|the provider's calendar id"; an account is its address.
 */
export interface PlannerPrefs {
  hidden: string[];
  calendarTones: Record<string, PlannerTone>;
  accountTones: Record<string, PlannerTone>;
}
/**
 * Which account takes a new event, todo or draft that names none (docs/design/account-colors.md). Account ids only: `order` is the
 * order they were added in, `google` and `microsoft` each provider's default, `provider` the one that takes what names neither.
 */
export interface AccountDefaults {
  order: string[];
  google?: string;
  microsoft?: string;
  provider?: "google" | "microsoft";
}

/** Apple Reminders (docs/reminders-plan.md): whether JAI reads them, and the ids of the lists switched off. */
export interface RemindersPrefs {
  on: boolean;
  off: string[];
}
