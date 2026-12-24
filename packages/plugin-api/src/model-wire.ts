/**
 * Every model call and event between JAI and a model plugin, with its check. Only plain data crosses; JAI keeps the tool loop.
 *
 * Needed: `provider.routes` (list models), `provider.open`, `provider.send`, `provider.results` and `provider.close`.
 * Optional: `provider.beforeCall`, `mask`, `maskable`, `steer`, `commit`, `status`, `saveKey`, `removeKey`, `managed`,
 * `listAccounts`, `useAccount`, `signIn` and `signOut`.
 */
import type { ChatMessage, Route, ToolDefinition, Usage } from "./contracts.ts";
import type { RoundOutcome, RoundCall, RoundResult, MaskOptions } from "./model-session.ts";
import type { RuntimeMethod } from "./runtime.ts";
import { validateValue, PluginRpcError, type Value } from "./wire-value.ts";

/** What JAI checks of one call: its arguments, its reply, its events and how long it may take. */
export type Method = Omit<RuntimeMethod, "run">;

export type JSONObject = Record<string, Value>;
export function object(v: unknown): v is JSONObject {
  return (
    !!v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
  );
}
const text = (v: unknown): v is string => typeof v === "string";
const nonempty = (v: unknown): v is string => text(v) && v.length > 0;
const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const integer = (v: unknown): v is number => number(v) && Number.isSafeInteger(v);
const bool = (v: unknown): v is boolean => typeof v === "boolean";
const optional = (v: unknown, check: (v: unknown) => boolean) => v === undefined || check(v);
const keys = (v: JSONObject, required: string[], allowed: string[]) =>
  required.every((k) => Object.hasOwn(v, k)) && Object.keys(v).every((k) => allowed.includes(k));
const list = (v: unknown, check: (v: unknown) => boolean, max = 10_000): boolean =>
  Array.isArray(v) && v.length <= max && v.every(check);

/** Clone JSON data with optional undefined object properties omitted; reject functions, classes, accessors, and nonfinite numbers. */
export function dto(value: unknown): Value {
  const active = new Set<object>();
  const copy = (input: unknown, depth: number): Value => {
    if (depth > 32) throw new PluginRpcError("INVALID_ARGUMENT");
    if (
      input === null ||
      typeof input === "string" ||
      typeof input === "boolean" ||
      (typeof input === "number" && Number.isFinite(input))
    )
      return input;
    if (!input || typeof input !== "object" || active.has(input))
      throw new PluginRpcError("INVALID_ARGUMENT");
    active.add(input);
    let result: Value;
    if (Array.isArray(input) && Object.getPrototypeOf(input) === Array.prototype) {
      if (Object.keys(input).length !== input.length) throw new PluginRpcError("INVALID_ARGUMENT");
      result = input.map((item) => copy(item, depth + 1));
    } else if (object(input)) {
      const entries: [string, Value][] = [];
      for (const key of Reflect.ownKeys(input)) {
        const desc = Object.getOwnPropertyDescriptor(input, key)!;
        if (typeof key !== "string" || !desc.enumerable || !("value" in desc))
          throw new PluginRpcError("INVALID_ARGUMENT");
        if (desc.value !== undefined) entries.push([key, copy(desc.value, depth + 1)]);
      }
      result = Object.fromEntries(entries);
    } else throw new PluginRpcError("INVALID_ARGUMENT");
    active.delete(input);
    return result;
  };
  const result = copy(value, 0);
  if (!validateValue(result)) throw new PluginRpcError("INVALID_ARGUMENT");
  return result;
}

const ROUTE_STRINGS = [
  "id",
  "provider",
  "model",
  "displayName",
  "description",
  "account",
  "identity",
  "profileId",
  "tier",
  "billing",
  "defaultEffort",
  "effort",
  "wireModel",
  "providerLabel",
];
const ROUTE_BOOLS = [
  "free",
  "supportsTools",
  "managedSession",
  "userTurnOnly",
  "chatPickOnly",
  "supportsImages",
  "supportsPdf",
  "exhausted",
  "pickerVisible",
];
const ROUTE_OTHER = [
  "pricing",
  "efforts",
  "contextWindow",
  "supportedImageFormats",
  "effortCapabilities",
  "legacyEfforts",
  "effortModels",
];
const stringsMap = (v: unknown) => object(v) && Object.values(v).every(text);
const mediaCapability = (v: unknown) =>
  object(v) &&
  keys(
    v,
    [],
    ["images", "pdf", "imageFormats", "supportsImages", "supportsPdf", "supportedImageFormats"],
  ) &&
  Object.values(v).every((x) => bool(x) || list(x, text, 32));
export function isRoute(v: unknown): v is Route & JSONObject {
  return (
    object(v) &&
    keys(v, ["id", "provider", "model"], [...ROUTE_STRINGS, ...ROUTE_BOOLS, ...ROUTE_OTHER]) &&
    nonempty(v.id) &&
    nonempty(v.provider) &&
    nonempty(v.model) &&
    ROUTE_STRINGS.every((k) => optional(v[k], text)) &&
    ROUTE_BOOLS.every((k) => optional(v[k], bool)) &&
    optional(v.contextWindow, integer) &&
    optional(v.efforts, (x) => list(x, text, 32)) &&
    optional(v.supportedImageFormats, (x) => list(x, text, 32)) &&
    optional(
      v.pricing,
      (x) =>
        object(x) &&
        keys(x, [], ["prompt", "completion", "request"]) &&
        Object.values(x).every(number),
    ) &&
    optional(v.legacyEfforts, stringsMap) &&
    optional(v.effortModels, stringsMap) &&
    optional(v.effortCapabilities, (x) => object(x) && Object.values(x).every(mediaCapability))
  );
}
const usage = (v: unknown): v is Usage & JSONObject =>
  object(v) &&
  keys(v, ["inputTokens"], ["inputTokens", "outputTokens", "cachedTokens"]) &&
  integer(v.inputTokens) &&
  optional(v.outputTokens, integer) &&
  optional(v.cachedTokens, integer);
const image = (v: unknown): boolean =>
  object(v) &&
  v.type === "image" &&
  nonempty(v.mimeType) &&
  text(v.data) &&
  keys(
    v,
    ["type", "mimeType", "data"],
    [
      "type",
      "mimeType",
      "data",
      "attachmentId",
      "filename",
      "byteSize",
      "width",
      "height",
      "estimatedTokens",
    ],
  ) &&
  [v.attachmentId, v.filename].every((x) => optional(x, text)) &&
  [v.byteSize, v.width, v.height, v.estimatedTokens].every((x) => optional(x, integer));
const part = (v: unknown): boolean =>
  image(v) ||
  (object(v) &&
    (v.type === "pdf" || v.type === "text_file") &&
    nonempty(v.mimeType) &&
    optional(v.attachmentId, text) &&
    optional(v.filename, text) &&
    optional(v.byteSize, integer) &&
    (v.type === "pdf"
      ? v.mimeType === "application/pdf" &&
        text(v.data) &&
        optional(v.pageCount, integer) &&
        keys(
          v,
          ["type", "mimeType", "data"],
          ["type", "mimeType", "data", "attachmentId", "filename", "byteSize", "pageCount"],
        )
      : text(v.text) &&
        keys(
          v,
          ["type", "mimeType", "text"],
          ["type", "mimeType", "text", "attachmentId", "filename", "byteSize"],
        )));
const exchange = (v: unknown) =>
  object(v) &&
  keys(
    v,
    ["id", "name", "arguments", "result"],
    ["id", "name", "arguments", "result", "isError", "label"],
  ) &&
  [v.id, v.name, v.arguments, v.result].every(text) &&
  optional(v.label, text) &&
  optional(v.isError, (x) => x === true);
const message = (v: unknown): v is ChatMessage & JSONObject =>
  object(v) &&
  keys(
    v,
    ["role", "content"],
    [
      "role",
      "content",
      "instructions",
      "operating",
      "choice",
      "userInstructions",
      "parts",
      "exchange",
    ],
  ) &&
  ["system", "user", "assistant"].includes(String(v.role)) &&
  text(v.content) &&
  [v.instructions, v.operating, v.choice, v.userInstructions].every((x) => optional(x, bool)) &&
  optional(v.parts, (x) => list(x, part, 256)) &&
  optional(v.exchange, (x) => list(x, exchange));
const tool = (v: unknown): v is ToolDefinition & JSONObject =>
  object(v) &&
  keys(
    v,
    ["name", "description", "inputSchema"],
    ["name", "description", "inputSchema", "parallel", "retain", "needsImages"],
  ) &&
  nonempty(v.name) &&
  text(v.description) &&
  object(v.inputSchema) &&
  [v.parallel, v.retain, v.needsImages].every((x) => optional(x, bool));
const roundCall = (v: unknown): v is RoundCall & JSONObject =>
  object(v) &&
  keys(v, ["id", "name", "arguments"], ["id", "name", "arguments", "invalid"]) &&
  nonempty(v.id) &&
  nonempty(v.name) &&
  optional(v.invalid, text);
const spill = (v: unknown) =>
  object(v) &&
  keys(v, ["path", "bytes", "lines"], ["path", "bytes", "lines", "capped"]) &&
  text(v.path) &&
  integer(v.bytes) &&
  integer(v.lines) &&
  optional(v.capped, bool);
const roundResult = (v: unknown): v is RoundResult & JSONObject =>
  object(v) &&
  keys(
    v,
    ["call", "content", "isError"],
    ["call", "content", "isError", "spill", "retain", "images"],
  ) &&
  roundCall(v.call) &&
  text(v.content) &&
  bool(v.isError) &&
  optional(v.spill, spill) &&
  optional(v.retain, (x) => x === true) &&
  optional(v.images, (x) => list(x, image, 256));
const roundOutcome = (v: unknown): v is RoundOutcome & JSONObject =>
  object(v) &&
  keys(
    v,
    ["calls", "chars"],
    ["calls", "chars", "usage", "requestBytes", "clearedTokens", "contextCleared"],
  ) &&
  list(v.calls, roundCall, 256) &&
  integer(v.chars) &&
  optional(v.usage, usage) &&
  optional(v.requestBytes, integer) &&
  optional(v.clearedTokens, integer) &&
  optional(v.contextCleared, bool);

export interface OpenDTO {
  route: Route;
  messages: ChatMessage[];
  definitions: ToolDefinition[];
  systemChannel?: boolean;
  userTurn?: boolean;
  chatPick?: boolean;
  cacheKey?: string;
  retryRateLimits?: boolean;
  trace?: boolean;
}
export const isOpen = (v: unknown): v is OpenDTO & JSONObject =>
  object(v) &&
  keys(
    v,
    ["route", "messages", "definitions"],
    [
      "route",
      "messages",
      "definitions",
      "systemChannel",
      "userTurn",
      "chatPick",
      "cacheKey",
      "retryRateLimits",
      "trace",
    ],
  ) &&
  isRoute(v.route) &&
  list(v.messages, message) &&
  list(v.definitions, tool, 256) &&
  [v.systemChannel, v.userTurn, v.chatPick, v.retryRateLimits, v.trace].every((x) =>
    optional(x, bool),
  ) &&
  optional(v.cacheKey, text);
export interface OpenedDTO {
  id: string;
  size: number;
  contextWindow?: number;
  methods: string[];
  media?: { bytes: number; units: number };
}
const sessionMethods = [
  "beforeCall",
  "maskObservations",
  "maskableChars",
  "steer",
  "commitContinuation",
];
export const isOpened = (v: unknown): v is OpenedDTO & JSONObject =>
  object(v) &&
  keys(v, ["id", "size", "methods"], ["id", "size", "contextWindow", "methods", "media"]) &&
  nonempty(v.id) &&
  integer(v.size) &&
  optional(v.contextWindow, integer) &&
  list(v.methods, (x) => sessionMethods.includes(String(x)), 5) &&
  optional(
    v.media,
    (x) =>
      object(x) &&
      keys(x, ["bytes", "units"], ["bytes", "units"]) &&
      integer(x.bytes) &&
      integer(x.units),
  );
export interface ErrorDTO {
  kind: "provider" | "outputLimit" | "context";
  code?: string;
  transient?: boolean;
  status?: number;
  resetSeconds?: number;
  scope?: string;
  retryAt?: number;
  quotaInfo?: boolean;
  usage?: Usage;
  continuation?: { chars: number; includesText?: boolean };
  requestTokens?: number;
  beforeAnyWork?: boolean;
  emptyReply?: boolean;
}
export const ERROR_CODES = new Set([
  "RATE_LIMITED",
  "QUOTA_EXHAUSTED",
  "ACCOUNT_REAUTH_REQUIRED",
  "KEY_REJECTED",
  "KEY_CREDITS",
  "ACCESS_DENIED",
  "OUTPUT_LIMIT",
  "CONTEXT_EXHAUSTED",
  "CANCELLED",
  "CAPABILITY_UNAVAILABLE",
  "PERMISSION_DENIED",
]);
export const isProviderError = (v: unknown): v is ErrorDTO & JSONObject =>
  object(v) &&
  keys(
    v,
    ["kind"],
    [
      "kind",
      "code",
      "transient",
      "status",
      "resetSeconds",
      "scope",
      "retryAt",
      "quotaInfo",
      "usage",
      "continuation",
      "requestTokens",
      "beforeAnyWork",
      "emptyReply",
    ],
  ) &&
  ["provider", "outputLimit", "context"].includes(String(v.kind)) &&
  optional(v.code, (x) => text(x) && ERROR_CODES.has(x)) &&
  [v.transient, v.quotaInfo, v.beforeAnyWork, v.emptyReply].every((x) => optional(x, bool)) &&
  [v.status, v.resetSeconds, v.retryAt, v.requestTokens].every((x) => optional(x, number)) &&
  optional(v.scope, (x) => text(x) && x.length <= 512) &&
  optional(v.usage, usage) &&
  optional(
    v.continuation,
    (x) =>
      object(x) &&
      keys(x, ["chars"], ["chars", "includesText"]) &&
      integer(x.chars) &&
      optional(x.includesText, bool),
  );
export type Reply = { ok: true; value: Value } | { ok: false; error: ErrorDTO };
const reply = (v: unknown, check: (v: unknown) => boolean): boolean =>
  object(v) &&
  (v.ok === true
    ? keys(v, ["ok", "value"], ["ok", "value"]) && check(v.value)
    : v.ok === false && keys(v, ["ok", "error"], ["ok", "error"]) && isProviderError(v.error));
const isEvent = (v: unknown): boolean =>
  object(v) &&
  typeof v.type === "string" &&
  ((v.type === "text" && keys(v, ["type", "text"], ["type", "text"]) && text(v.text)) ||
    (v.type === "request" &&
      keys(v, ["type", "chars"], ["type", "chars", "bytes"]) &&
      integer(v.chars) &&
      optional(v.bytes, integer)) ||
    (v.type === "quota" &&
      keys(v, ["type", "value"], ["type", "value"]) &&
      object(v.value) &&
      keys(v.value, [], ["usedPercent", "lastUsedAt", "scope", "resetSeconds"]) &&
      [v.value.usedPercent, v.value.lastUsedAt, v.value.resetSeconds].every((x) =>
        optional(x, number),
      ) &&
      optional(v.value.scope, text)) ||
    (v.type === "trace" &&
      keys(v, ["type", "value"], ["type", "value"]) &&
      object(v.value) &&
      ["in", "out"].includes(String(v.value.dir)) &&
      text(v.value.kind)));
const idArgs = (v: unknown, more: string[] = [], opts: string[] = []): v is JSONObject =>
  object(v) && nonempty(v.id) && keys(v, ["id", ...more], ["id", ...more, ...opts]);
const maskArgs = (v: unknown) =>
  idArgs(v, ["keep"], ["options"]) &&
  integer(v.keep) &&
  optional(
    v.options,
    (x) => object(x) && keys(x, [], ["keepRetained"]) && optional(x.keepRetained, bool),
  );
const maskResult = (v: unknown) =>
  integer(v) ||
  (object(v) &&
    keys(v, ["reclaimed"], ["reclaimed", "mediaUnits", "mediaBytes"]) &&
    integer(v.reclaimed) &&
    optional(v.mediaUnits, integer) &&
    optional(v.mediaBytes, integer));
const accountSummary = (v: unknown): boolean =>
  object(v) &&
  keys(
    v,
    ["id"],
    [
      "id",
      "label",
      "email",
      "connected",
      "needsConsent",
      "canSignOut",
      "signInAvailable",
      "subscriptionType",
      "keepsCliSignIn",
      "inUse",
      "detail",
    ],
  ) &&
  nonempty(v.id) &&
  [v.label, v.subscriptionType, v.detail].every((x) => optional(x, text)) &&
  (v.email === null || optional(v.email, text)) &&
  [v.connected, v.needsConsent, v.canSignOut, v.signInAvailable, v.keepsCliSignIn, v.inUse].every(
    (x) => optional(x, bool),
  );
const accountArgs = (v: unknown) =>
  object(v) && keys(v, ["accountId"], ["accountId"]) && nonempty(v.accountId);
const managedArgs = (v: unknown): boolean =>
  object(v) &&
  keys(
    v,
    ["route", "messages", "agentSession"],
    ["route", "messages", "agentSession", "systemChannel", "userTurn", "chatPick", "trace"],
  ) &&
  isRoute(v.route) &&
  list(v.messages, message) &&
  object(v.agentSession) &&
  keys(v.agentSession, ["chatId", "interactive"], ["chatId", "interactive"]) &&
  text(v.agentSession.chatId) &&
  bool(v.agentSession.interactive) &&
  [v.systemChannel, v.userTurn, v.chatPick, v.trace].every((x) => optional(x, bool));
const managedResult = (v: unknown): boolean =>
  object(v) && keys(v, ["content"], ["content"]) && text(v.content);
const nil = (v: unknown) => v === null;
const method = (
  args: (v: unknown) => boolean,
  result: (v: unknown) => boolean,
  mutates = false,
  stream = false,
  timeoutMs = 30_000,
): Method => ({
  args,
  result: (v) => reply(v, result),
  mutates,
  ...(stream ? { event: isEvent } : {}),
  timeoutMs,
});
export const providerMethods: ReadonlyMap<string, Method> = new Map([
  [
    "provider.routes",
    method(
      (v) =>
        object(v) &&
        keys(v, [], ["pinned", "timeoutMs"]) &&
        optional(v.pinned, text) &&
        optional(v.timeoutMs, integer),
      (v) => list(v, isRoute),
      false,
      false,
      60_000,
    ),
  ],
  ["provider.open", method(isOpen, isOpened, true, true, 180_000)],
  [
    "provider.send",
    method(
      (v) => idArgs(v, ["final"], ["trace"]) && bool(v.final) && optional(v.trace, bool),
      roundOutcome,
      true,
      true,
      20 * 60_000,
    ),
  ],
  [
    "provider.results",
    method(
      (v) =>
        idArgs(v, ["results", "checkpoint"]) &&
        list(v.results, roundResult, 256) &&
        bool(v.checkpoint),
      nil,
      true,
    ),
  ],
  ["provider.beforeCall", method((v) => idArgs(v, ["call"]) && roundCall(v.call), nil, true)],
  ["provider.mask", method(maskArgs, maskResult, true)],
  ["provider.maskable", method(maskArgs, integer)],
  [
    "provider.steer",
    method(
      (v) => idArgs(v, ["messages"]) && list(v.messages, text, 256),
      (v) => v === null || integer(v),
      true,
    ),
  ],
  ["provider.commit", method((v) => idArgs(v), nil, true)],
  ["provider.close", method((v) => idArgs(v), nil, true)],
  [
    "provider.status",
    method(nil, (v) =>
      list(
        v,
        (x) =>
          object(x) &&
          keys(x, ["id", "status"], ["id", "status"]) &&
          nonempty(x.id) &&
          ["connected", "signed-out", "unavailable"].includes(String(x.status)),
        100,
      ),
    ),
  ],
  [
    "provider.saveKey",
    method(
      (v) =>
        object(v) && keys(v, ["key"], ["key"]) && text(v.key) && Buffer.byteLength(v.key) <= 16_384,
      nil,
      true,
      false,
      60_000,
    ),
  ],
  ["provider.removeKey", method(nil, nil, true)],
  ["provider.managed", method(managedArgs, managedResult, true, true, 20 * 60_000)],
  ["provider.listAccounts", method(nil, (v) => list(v, accountSummary, 100))],
  ["provider.useAccount", method(accountArgs, nil, true, false, 60_000)],
  [
    "provider.signIn",
    method(
      (v) => object(v) && (Object.keys(v).length === 0 || accountArgs(v)),
      nil,
      true,
      false,
      10 * 60_000,
    ),
  ],
  ["provider.signOut", method(accountArgs, nil, true, false, 60_000)],
]);
export type ProviderMaskArgs = { id: string; keep: number; options?: MaskOptions };
