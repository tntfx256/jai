/** Private, serializable wire DTOs shared by the host and native slot adapters. */
import type { RuntimeValue } from "./runtime.ts";
import type { Route, RouteQuota } from "./contracts.ts";
import type { AdmitFacts, RoutePlan, TurnFacts, TurnMessage } from "./router.ts";
import type { Discovered, InstructionFile, PlaceInput, ReadResult } from "./instructions.ts";
import type { Guide, Placed } from "./placement.ts";
import type { FoundSkill } from "./skills.ts";

export type WireObject = Record<string, RuntimeValue>;
type Input = RuntimeValue | undefined;
type Parser<T> = (value: Input) => T;

export function object(
  value: Input,
  required: readonly string[],
  optional: readonly string[] = [],
): WireObject {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw new Error("Invalid slot object");
  return value;
}
export function text(value: Input, max = 4096): string {
  if (typeof value !== "string" || value.length > max) throw new Error("Invalid slot text");
  return value;
}
export function bool(value: Input): boolean {
  if (typeof value !== "boolean") throw new Error("Invalid slot boolean");
  return value;
}
export function number(value: Input, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max)
    throw new Error("Invalid slot number");
  return value;
}
export function integer(value: Input, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const result = number(value, min, max);
  if (!Number.isSafeInteger(result)) throw new Error("Invalid slot integer");
  return result;
}
export function choice<T extends string>(value: Input, options: readonly T[]): T {
  for (const option of options) if (value === option) return option;
  throw new Error("Invalid slot choice");
}
export function array<T>(value: Input, parse: Parser<T>, max = 1024): T[] {
  if (!Array.isArray(value) || value.length > max) throw new Error("Invalid slot list");
  return value.map((item) => parse(item));
}
export function optional<T>(value: Input, parse: Parser<T>): T | undefined {
  return value === undefined ? undefined : parse(value);
}
export function nullable<T>(value: Input, parse: Parser<T>): T | null {
  return value === null ? null : parse(value);
}
export function dictionary<T>(value: Input, parse: Parser<T>, max = 1024): Record<string, T> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length > max
  )
    throw new Error("Invalid slot dictionary");
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [text(key, 4096), parse(entry)]),
  );
}
export function checked(parse: Parser<unknown>): (value: RuntimeValue) => boolean {
  return (value) => {
    try {
      parse(value);
      return true;
    } catch {
      return false;
    }
  };
}
/** Only trusted typed projections are encoded; unknown/native object fields are never copied. */
export function wireObject(entries: Record<string, RuntimeValue | undefined>): WireObject {
  return Object.fromEntries(
    Object.entries(entries).filter(
      (entry): entry is [string, RuntimeValue] => entry[1] !== undefined,
    ),
  );
}

const ROUTER_TAGS = ["cards@1", "keywords@1"] as const;
const SKILL_TAGS = ["workspace@1", "workspace@2"] as const;
const INSTRUCTION_TAGS = ["jai@1", "codex@1", "claude-code@1", "gemini-cli@1"] as const;
export const routerTag = (value: Input) => choice(value, ROUTER_TAGS);
export const skillTag = (value: Input) => choice(value, SKILL_TAGS);
export const instructionTag = (value: Input) => choice(value, INSTRUCTION_TAGS);
const effort = (value: Input) => text(value, 128);
const path = (value: Input) => text(value, 4096);
const longText = (value: Input) => text(value, 1024 * 1024);
const profile = (value: Input) =>
  choice(value, ["stuck", "hard", "work", "visual", "light", "general"] as const);
const tier = (value: Input) => choice(value, ["fast", "everyday", "frontier", "visual"] as const);
const planEffort = (value: Input) => choice(value, ["low", "medium", "high", "xhigh"] as const);

export function routePlan(value: Input): RoutePlan {
  const raw = object(value, ["profile", "tier", "effort", "why"]);
  return {
    profile: profile(raw.profile),
    tier: tier(raw.tier),
    effort: planEffort(raw.effort),
    why: text(raw.why, 512),
  };
}
export const optionalPlan = (value: Input) => nullable(value, routePlan);
export function encodePlan(plan: RoutePlan | null): RuntimeValue {
  return plan && { profile: plan.profile, tier: plan.tier, effort: plan.effort, why: plan.why };
}
function planMetrics(value: Input) {
  const raw = object(value, [], ["profile", "tier", "effort"]);
  return {
    profile: optional(raw.profile, profile),
    tier: optional(raw.tier, tier),
    effort: optional(raw.effort, planEffort),
  };
}
function turnMetrics(value: Input): NonNullable<TurnMessage["metrics"]> {
  const raw = object(
    value,
    [],
    ["modelRequests", "endCause", "checkpoint", "routePlan", "routeWhy"],
  );
  return {
    modelRequests: optional(raw.modelRequests, integer),
    endCause: optional(raw.endCause, text),
    checkpoint: optional(raw.checkpoint, bool),
    routePlan: optional(raw.routePlan, planMetrics),
    routeWhy: optional(raw.routeWhy, (value) => text(value, 512)),
  };
}
export function turnMessage(value: Input): TurnMessage {
  const raw = object(value, ["role", "content"], ["sender", "status", "metrics", "decisionAnswer"]);
  return {
    role: text(raw.role, 64),
    content: longText(raw.content),
    sender: optional(raw.sender, (v) => nullable(v, text)),
    status: optional(raw.status, text),
    metrics: optional(raw.metrics, (v) => nullable(v, turnMetrics)),
    decisionAnswer: optional(raw.decisionAnswer, (v) => {
      const answer = object(v, ["picked"]);
      return { picked: bool(answer.picked) };
    }),
  };
}
export function encodeTurnMessage(message: TurnMessage): WireObject {
  const metrics = message.metrics;
  const plan = metrics?.routePlan;
  const picked =
    message.decisionAnswer &&
    typeof message.decisionAnswer === "object" &&
    "picked" in message.decisionAnswer &&
    message.decisionAnswer.picked === true;
  return wireObject({
    role: message.role,
    content: message.content,
    sender: message.sender,
    status: message.status,
    metrics: metrics
      ? wireObject({
          modelRequests: metrics.modelRequests,
          endCause: metrics.endCause,
          checkpoint: metrics.checkpoint,
          routePlan:
            plan && wireObject({ profile: plan.profile, tier: plan.tier, effort: plan.effort }),
          routeWhy:
            typeof metrics.routeWhy === "string" ? metrics.routeWhy.slice(0, 512) : undefined,
        })
      : undefined,
    decisionAnswer: picked ? { picked: true } : undefined,
  });
}
export function turnFacts(value: Input): TurnFacts {
  const raw = object(value, [], ["folder", "image", "agent", "brief"]);
  return {
    folder: optional(raw.folder, bool),
    image: optional(raw.image, bool),
    agent: optional(raw.agent, bool),
    brief: optional(raw.brief, longText),
  };
}
export function encodeFacts(facts: TurnFacts): WireObject {
  return wireObject({
    folder: facts.folder,
    image: facts.image,
    agent: facts.agent,
    brief: facts.brief,
  });
}
function chatFacts(value: Input) {
  const raw = object(value, [], ["messages", "text", "role"]);
  return {
    messages: optional(raw.messages, (v) => array(v, turnMessage, 4096)),
    text: optional(raw.text, longText),
    role: optional(raw.role, text),
  };
}
export function encodeChat(chat: unknown): WireObject {
  if (!chat || typeof chat !== "object") return {};
  // Project only the fields the slot reads from the Core's typed chat.
  const messages = "messages" in chat && Array.isArray(chat.messages) ? chat.messages : undefined;
  return wireObject({
    messages: messages?.map(encodeTurnMessage),
    text: "text" in chat && typeof chat.text === "string" ? chat.text : undefined,
    role: "role" in chat && typeof chat.role === "string" ? chat.role : undefined,
  });
}
function defaults(value: Input) {
  const raw = object(value, [], ["quick", "reasoning"]);
  return {
    quick: optional(raw.quick, (v) => nullable(v, text)),
    reasoning: optional(raw.reasoning, (v) => nullable(v, text)),
  };
}
function admitFacts(value: Input): AdmitFacts {
  const raw = object(value, ["chat", "defaults", "useDefault", "keys"], ["taskClass", "requested"]);
  return {
    chat: chatFacts(raw.chat),
    defaults: defaults(raw.defaults),
    useDefault: bool(raw.useDefault),
    keys: bool(raw.keys),
    taskClass: optional(raw.taskClass, text),
    requested: optional(raw.requested, effort),
  };
}
export function encodeAdmitFacts(facts: AdmitFacts): WireObject {
  return wireObject({
    chat: encodeChat(facts.chat),
    defaults: wireObject({ quick: facts.defaults.quick, reasoning: facts.defaults.reasoning }),
    useDefault: facts.useDefault,
    keys: facts.keys,
    taskClass: facts.taskClass,
    requested: facts.requested ?? undefined,
  });
}

/** Routefacts are sufficient for the existing router; credentials, raw provider payloads and account labels stay in Core. */
export function routeFacts(value: Input): Route {
  const raw = object(
    value,
    ["id", "provider", "model"],
    [
      "displayName",
      "identity",
      "billing",
      "efforts",
      "defaultEffort",
      "exhausted",
      "managedSession",
      "userTurnOnly",
      "chatPickOnly",
      "legacyEfforts",
    ],
  );
  return {
    id: text(raw.id),
    // A source name can be a plugin ID, which is up to 129 characters.
    provider: text(raw.provider, 129),
    model: text(raw.model),
    displayName: optional(raw.displayName, text),
    identity: optional(raw.identity, text),
    billing: optional(raw.billing, text),
    efforts: optional(raw.efforts, (value) => array(value, effort, 64)),
    defaultEffort: optional(raw.defaultEffort, effort),
    exhausted: optional(raw.exhausted, bool),
    managedSession: optional(raw.managedSession, bool),
    userTurnOnly: optional(raw.userTurnOnly, bool),
    chatPickOnly: optional(raw.chatPickOnly, bool),
    legacyEfforts: optional(raw.legacyEfforts, (v) => dictionary(v, effort, 128)),
  };
}
export function encodeRoute(route: Route): WireObject {
  return wireObject({
    id: route.id,
    provider: route.provider,
    model: route.model,
    displayName: route.displayName,
    identity: route.identity,
    billing: route.billing,
    efforts: route.efforts,
    defaultEffort: route.defaultEffort,
    exhausted: route.exhausted,
    managedSession: route.managedSession,
    userTurnOnly: route.userTurnOnly,
    chatPickOnly: route.chatPickOnly,
    legacyEfforts: route.legacyEfforts,
  });
}
export function effortRoute(value: Input): Pick<Route, "efforts" | "defaultEffort"> {
  const raw = object(value, [], ["efforts", "defaultEffort"]);
  return {
    efforts: optional(raw.efforts, (v) => array(v, effort, 64)),
    defaultEffort: optional(raw.defaultEffort, effort),
  };
}
function routeQuota(value: Input): RouteQuota {
  const raw = object(value, [], ["usedPercent", "lastUsedAt", "scope", "resetSeconds"]);
  return {
    usedPercent: optional(raw.usedPercent, number),
    lastUsedAt: optional(raw.lastUsedAt, number),
    scope: optional(raw.scope, text),
    resetSeconds: optional(raw.resetSeconds, number),
  };
}
export function encodeQuota(quota: RouteQuota): WireObject {
  return wireObject({
    usedPercent: quota.usedPercent,
    lastUsedAt: quota.lastUsedAt,
    scope: quota.scope,
    resetSeconds: quota.resetSeconds,
  });
}
export function routerPlanArgs(value: Input) {
  const raw = object(value, ["tag", "messages", "facts"]);
  return {
    tag: routerTag(raw.tag),
    messages: array(raw.messages, turnMessage, 4096),
    facts: turnFacts(raw.facts),
  };
}
export function routerAdmitArgs(value: Input) {
  const raw = object(value, ["tag", "plan", "current", "saved", "facts"]);
  return {
    tag: routerTag(raw.tag),
    plan: optionalPlan(raw.plan),
    current: array(raw.current, routeFacts),
    saved: array(raw.saved, routeFacts),
    facts: admitFacts(raw.facts),
  };
}
export function routerAdmitResult(value: Input) {
  const raw = object(value, ["current", "saved", "effort"]);
  return {
    current: array(raw.current, text),
    saved: array(raw.saved, text),
    effort: nullable(raw.effort, effort),
  };
}
export function routerEffortArgs(value: Input) {
  const raw = object(value, ["tag", "route", "plan", "effort"]);
  return {
    tag: routerTag(raw.tag),
    route: effortRoute(raw.route),
    plan: optionalPlan(raw.plan),
    effort: nullable(raw.effort, effort),
  };
}
export function routerTurnArgs(value: Input) {
  const raw = object(value, ["tag", "plan", "effort"]);
  return {
    tag: routerTag(raw.tag),
    plan: optionalPlan(raw.plan),
    effort: nullable(raw.effort, effort),
  };
}
export function routerRecordArgs(value: Input) {
  const raw = object(value, ["tag", "plan"]);
  return { tag: routerTag(raw.tag), plan: optionalPlan(raw.plan) };
}
export function routerRecordResult(value: Input) {
  return nullable(value, (v) => {
    const raw = object(v, ["plan", "why"]);
    const plan = object(raw.plan, ["profile", "tier", "effort"]);
    return {
      plan: {
        profile: profile(plan.profile),
        tier: tier(plan.tier),
        effort: planEffort(plan.effort),
      },
      why: text(raw.why, 512),
    };
  });
}
export function routerRouteArgs(value: Input) {
  const raw = object(
    value,
    ["tag", "routes", "savedRoutes", "quotaMap", "inFlightMap"],
    ["preferred", "chat", "effort", "taskClass", "defaults", "maxRunsPerAccount", "plan", "keys"],
  );
  return {
    tag: routerTag(raw.tag),
    routes: array(raw.routes, routeFacts),
    savedRoutes: array(raw.savedRoutes, routeFacts),
    quotaMap: dictionary(raw.quotaMap, routeQuota),
    inFlightMap: dictionary(raw.inFlightMap, integer),
    preferred: optional(raw.preferred, text),
    chat: optional(raw.chat, chatFacts),
    effort: optional(raw.effort, effort),
    taskClass: optional(raw.taskClass, text),
    defaults: optional(raw.defaults, defaults),
    maxRunsPerAccount: optional(raw.maxRunsPerAccount, (v) => integer(v, 1)),
    plan: optional(raw.plan, routePlan),
    keys: optional(raw.keys, bool),
  };
}
export function routerRouteResult(value: Input) {
  const raw = object(value, ["id"], ["reason"]);
  return { id: text(raw.id), reason: optional(raw.reason, (v) => text(v, 4096)) };
}
export const effortResult = (value: Input) => nullable(value, effort);

export function foundSkill(value: Input): FoundSkill {
  const raw = object(value, ["name", "description", "source"], ["revision", "error"]);
  return {
    name: text(raw.name),
    description: longText(raw.description),
    source: path(raw.source),
    revision: optional(raw.revision, text),
    error: optional(raw.error, text),
  };
}
export function encodeSkill(skill: FoundSkill): WireObject {
  return wireObject({
    name: skill.name,
    description: skill.description,
    source: skill.source,
    revision: skill.revision,
    error: skill.error,
  });
}
export function skillArgs(value: Input) {
  const raw = object(value, ["tag", "found"]);
  return { tag: skillTag(raw.tag), found: array(raw.found, foundSkill, 4096) };
}
export function skillDescribeArgs(value: Input) {
  return skillTag(object(value, ["tag"]).tag);
}
export function skillDescription(value: Input) {
  const raw = object(value, [], ["listBudget", "search", "write"]);
  return {
    listBudget: optional(raw.listBudget, (v) => {
      const budget = object(v, ["skills", "chars"]);
      return {
        skills: integer(budget.skills, 1, 4096),
        chars: integer(budget.chars, 1, 1024 * 1024),
      };
    }),
    search: optional(raw.search, (v) => choice(v, ["all", "meta"] as const)),
    write: optional(raw.write, bool),
  };
}
export const skillResult = (value: Input) => array(value, path, 4096);

function guide(value: Input): Guide {
  const raw = object(value, ["source", "text"], ["under"]);
  return { source: path(raw.source), text: longText(raw.text), under: optional(raw.under, path) };
}
export function encodeGuide(value: Guide): WireObject {
  return wireObject({ source: value.source, text: value.text, under: value.under });
}
function instructionFile(value: Input): InstructionFile {
  const raw = object(value, ["source", "text", "tier", "kind"], ["under", "importedFrom", "paths"]);
  return {
    source: path(raw.source),
    text: longText(raw.text),
    tier: choice(raw.tier, ["user", "project", "local"] as const),
    kind: choice(raw.kind, ["guide", "import", "rule"] as const),
    ...(raw.under !== undefined ? { under: path(raw.under) } : {}),
    ...(raw.importedFrom !== undefined ? { importedFrom: path(raw.importedFrom) } : {}),
    ...(raw.paths !== undefined ? { paths: array(raw.paths, text, 128) } : {}),
  };
}
export function encodeInstructionFile(file: InstructionFile): WireObject {
  return wireObject({
    source: file.source,
    text: file.text,
    tier: file.tier,
    kind: file.kind,
    under: file.under,
    importedFrom: file.importedFrom,
    paths: file.paths,
  });
}
export function placeInput(value: Input): PlaceInput {
  const raw = object(value, ["role", "folder", "files", "guides", "sharedGuide"], ["meta"]);
  return {
    role: choice(raw.role, ["chat", "agent"] as const),
    folder: nullable(raw.folder, path),
    files: array(raw.files, instructionFile, 512),
    guides: array(raw.guides, guide, 512),
    sharedGuide: nullable(raw.sharedGuide, (v) => {
      const shared = object(v, ["source", "text"]);
      return { source: path(shared.source), text: longText(shared.text) };
    }),
    meta: optional(raw.meta, (v) => dictionary(v, text, 128)),
  };
}
export function encodePlace(input: PlaceInput): WireObject {
  return wireObject({
    role: input.role,
    folder: input.folder,
    files: input.files.map(encodeInstructionFile),
    guides: input.guides.map(encodeGuide),
    sharedGuide: input.sharedGuide && {
      source: input.sharedGuide.source,
      text: input.sharedGuide.text,
    },
    meta: input.meta,
  });
}
export function placeArgs(value: Input) {
  const raw = object(value, ["tag", "input"]);
  return { tag: instructionTag(raw.tag), input: placeInput(raw.input) };
}
export function placed(value: Input): Placed[] {
  return array(
    value,
    (v) => {
      const raw = object(v, ["where", "text", "sources"], ["choice"]);
      return {
        where: choice(raw.where, ["first", "system", "user"] as const),
        text: longText(raw.text),
        sources: array(raw.sources, path, 512),
        ...(raw.choice !== undefined ? { choice: bool(raw.choice) } : {}),
      };
    },
    512,
  );
}
export function encodePlaced(value: Placed): WireObject {
  return wireObject({
    where: value.where,
    text: value.text,
    sources: value.sources,
    choice: value.choice,
  });
}
export function discovered(value: Input): Discovered {
  const raw = object(value, ["files", "skipped"], ["meta"]);
  return {
    files: array(raw.files, instructionFile, 512),
    skipped: array(
      raw.skipped,
      (v) => {
        const skip = object(v, ["source", "reason"]);
        return { source: path(skip.source), reason: text(skip.reason) };
      },
      1024,
    ),
    ...(raw.meta !== undefined ? { meta: dictionary(raw.meta, text, 128) } : {}),
  };
}
export function encodeDiscovered(value: Discovered): WireObject {
  return wireObject({
    files: value.files.map(encodeInstructionFile),
    skipped: value.skipped.map(({ source, reason }) => ({ source, reason })),
    meta: value.meta,
  });
}
export function discoveryArgs(value: Input) {
  const raw = object(value, ["tag", "session", "home", "scope", "folder", "chain"]);
  return {
    tag: instructionTag(raw.tag),
    session: text(raw.session, 128),
    home: path(raw.home),
    scope: choice(raw.scope, ["global", "local"] as const),
    folder: nullable(raw.folder, path),
    chain: array(raw.chain, path, 128),
  };
}
export function readArgs(value: Input) {
  const raw = object(value, ["session", "file"], ["truncateAt", "within"]);
  return {
    session: text(raw.session, 128),
    file: path(raw.file),
    truncateAt: optional(raw.truncateAt, (v) => integer(v, 0, 1024 * 1024)),
    within: optional(raw.within, path),
  };
}
export function pathArgs(value: Input) {
  const raw = object(value, ["session", "file"]);
  return { session: text(raw.session, 128), file: path(raw.file) };
}
export function namesArgs(value: Input) {
  const raw = object(value, ["session", "names"]);
  return { session: text(raw.session, 128), names: array(raw.names, (v) => text(v, 256), 128) };
}
export function readResult(value: Input): ReadResult {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (Object.hasOwn(value, "missing")) {
      if (object(value, ["missing"]).missing !== true) throw new Error("Invalid missing result");
      return { missing: true };
    }
    if (Object.hasOwn(value, "error")) return { error: text(object(value, ["error"]).error) };
  }
  const raw = object(value, ["text", "real"], ["truncated"]);
  return {
    text: longText(raw.text),
    real: path(raw.real),
    ...(raw.truncated !== undefined
      ? { truncated: { size: integer(object(raw.truncated, ["size"]).size) } }
      : {}),
  };
}
export function encodeRead(value: ReadResult): WireObject {
  if ("missing" in value) return { missing: true };
  if ("error" in value) return { error: value.error };
  return wireObject({
    text: value.text,
    real: value.real,
    truncated: value.truncated && { size: value.truncated.size },
  });
}
export const sizeResult = (value: Input) => nullable(value, integer);
export const gitResult = (value: Input) => nullable(value, path);
export const pathsResult = (value: Input) => array(value, path, 4096);
