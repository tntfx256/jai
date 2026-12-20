import type { Route } from "@jai/plugin-api/contracts";
import type { RouterSlot } from "@jai/plugin-api/router";
import { continuedPlan } from "@jai/plugin-api/router";
import { matchesModelSelection } from "@jai/plugin-api/models";
import type { SkillSystem } from "@jai/plugin-api/skills";
import type { Instructions, PlaceInput } from "@jai/plugin-api/instructions";
import {
  bool,
  checked,
  discoveryArgs,
  discovered,
  effortResult,
  encodeAdmitFacts,
  encodeChat,
  encodeFacts,
  encodePlace,
  encodePlan,
  encodeQuota,
  encodeRoute,
  encodeSkill,
  encodeTurnMessage,
  optionalPlan,
  placeArgs,
  placed,
  routerAdmitArgs,
  routerAdmitResult,
  routerEffortArgs,
  routerPlanArgs,
  routerRecordArgs,
  routerRecordResult,
  routerRouteArgs,
  routerRouteResult,
  routerTag,
  routerTurnArgs,
  skillArgs,
  skillDescribeArgs,
  skillDescription,
  skillResult,
  skillTag,
  instructionTag,
  wireObject,
} from "@jai/plugin-api/slot-wire";
import type { Method } from "./rpc.ts";
import type { Authority, InstalledBinding, PluginLease, PluginSupervisor } from "./supervisor.ts";
import { PluginRpcError, type Value } from "./wire.ts";
import type { DiscoveryScopes } from "./instruction-scopes.ts";

export const ROUTER_METHODS: ReadonlyMap<string, Method> = new Map([
  ["router.plan", { args: checked(routerPlanArgs), result: checked(optionalPlan) }],
  ["router.admit", { args: checked(routerAdmitArgs), result: checked(routerAdmitResult) }],
  ["router.effortFor", { args: checked(routerEffortArgs), result: checked(effortResult) }],
  ["router.keepsModel", { args: checked(routerEffortArgs), result: checked(bool) }],
  ["router.turnEffort", { args: checked(routerTurnArgs), result: checked(effortResult) }],
  ["router.route", { args: checked(routerRouteArgs), result: checked(routerRouteResult) }],
  ["router.record", { args: checked(routerRecordArgs), result: checked(routerRecordResult) }],
]);
export const SKILLS_METHODS: ReadonlyMap<string, Method> = new Map([
  ["skills.select", { args: checked(skillArgs), result: checked(skillResult) }],
  ["skills.describe", { args: checked(skillDescribeArgs), result: checked(skillDescription) }],
]);
export const INSTRUCTIONS_METHODS: ReadonlyMap<string, Method> = new Map([
  ["instructions.discover", { args: checked(discoveryArgs), result: checked(discovered) }],
  ["instructions.place", { args: checked(placeArgs), result: checked(placed) }],
]);

export interface SlotInvocation {
  lease: PluginLease;
  authority: Authority;
  signal?: AbortSignal;
  /** The router, skills and instruction calls may share a turn-owned lease. */
  releaseAfterCall?: boolean;
  qualify?(method: string, result: Value, authority?: Authority): void;
}
export type SlotInvocationSource = SlotInvocation | ((method: string) => SlotInvocation);

/** The host pins each slot invocation to the verified principal/hash and owns releasing its lease. */
export function acquireSlotInvocation(
  supervisor: PluginSupervisor,
  binding: Pick<InstalledBinding, "id" | "principal" | "sha256">,
  authority: Authority,
  signal?: AbortSignal,
): SlotInvocation {
  return {
    lease: supervisor.acquire(binding.id, binding),
    authority,
    signal,
    qualify: (method, result, scope) =>
      supervisor.recordUse(binding, scope ?? authority, method, result),
  };
}

async function call(
  source: SlotInvocationSource,
  method: string,
  args: Value,
  authority?: Authority,
) {
  const invocation = typeof source === "function" ? source(method) : source;
  try {
    return await invocation.lease.call(method, args, authority ?? invocation.authority, {
      signal: invocation.signal,
    });
  } finally {
    if (typeof source === "function" && invocation.releaseAfterCall !== false)
      invocation.lease.release();
  }
}

async function checkedUse<T>(
  source: SlotInvocationSource,
  method: string,
  args: Value,
  verify: (result: Value) => T,
): Promise<T> {
  const invocation = typeof source === "function" ? source(method) : source;
  try {
    const raw = await call(invocation, method, args);
    const result = verify(raw);
    invocation.qualify?.(method, raw);
    return result;
  } finally {
    if (typeof source === "function" && invocation.releaseAfterCall !== false)
      invocation.lease.release();
  }
}

function routesById(routes: readonly Route[]): ReadonlyMap<string, Route> {
  const entries = new Map(routes.map((route) => [route.id, route]));
  if (entries.size !== routes.length) throw new PluginRpcError("INVALID_ARGUMENT");
  return entries;
}
function selectedRoutes(ids: readonly string[], routes: ReadonlyMap<string, Route>): Route[] {
  if (new Set(ids).size !== ids.length) throw new PluginRpcError("INVALID_ARGUMENT");
  return ids.map((id) => {
    const route = routes.get(id);
    if (!route) throw new PluginRpcError("PERMISSION_DENIED");
    return route;
  });
}

/** The remote slot returns identities only. The host always returns the exact original Route objects. */
export function createRouterProxy(selected: string, invocation: SlotInvocationSource): RouterSlot {
  const tag = routerTag(selected);
  const id = tag.split("@")[0];
  return {
    id,
    version: 1,
    async plan(turn) {
      const facts =
        turn.factsData ??
        (tag === "cards@1" && !continuedPlan(turn.messages) ? (turn.facts?.() ?? {}) : {});
      return optionalPlan(
        await call(invocation, "router.plan", {
          tag,
          messages: turn.messages.map(encodeTurnMessage),
          facts: encodeFacts(facts),
        }),
      );
    },
    async admit(plan, current, saved, facts) {
      const currentById = routesById(current);
      const savedById = routesById(saved);
      const answer = routerAdmitResult(
        await call(invocation, "router.admit", {
          tag,
          plan: encodePlan(plan),
          current: current.map(encodeRoute),
          saved: saved.map(encodeRoute),
          facts: encodeAdmitFacts(facts),
        }),
      );
      const admittedCurrent = selectedRoutes(answer.current, currentById);
      const admittedSaved = selectedRoutes(answer.saved, savedById);
      if (
        new Set([...answer.current, ...answer.saved]).size !==
        answer.current.length + answer.saved.length
      )
        throw new PluginRpcError("PERMISSION_DENIED");
      if (
        answer.effort !== null &&
        answer.effort !== plan?.effort &&
        ![...admittedCurrent, ...admittedSaved].some((route) =>
          route.efforts?.includes(answer.effort!),
        )
      )
        throw new PluginRpcError("PERMISSION_DENIED");
      return { current: admittedCurrent, saved: admittedSaved, effort: answer.effort ?? undefined };
    },
    async effortFor(route, plan, requested) {
      const result = effortResult(
        await call(invocation, "router.effortFor", {
          tag,
          route: wireObject({ efforts: route.efforts, defaultEffort: route.defaultEffort }),
          plan: encodePlan(plan),
          effort: requested ?? null,
        }),
      );
      if (result !== null && !route.efforts?.includes(result))
        throw new PluginRpcError("PERMISSION_DENIED");
      return result ?? undefined;
    },
    async keepsModel(route, plan, admitted) {
      return bool(
        await call(invocation, "router.keepsModel", {
          tag,
          route: wireObject({ efforts: route.efforts, defaultEffort: route.defaultEffort }),
          plan: encodePlan(plan),
          effort: admitted ?? null,
        }),
      );
    },
    async turnEffort(plan, requested) {
      const result = effortResult(
        await call(invocation, "router.turnEffort", {
          tag,
          plan: encodePlan(plan),
          effort: requested ?? null,
        }),
      );
      if (result !== null && result !== requested && result !== plan?.effort)
        throw new PluginRpcError("PERMISSION_DENIED");
      return result ?? undefined;
    },
    async route(input) {
      const routes = [...input.routes, ...(input.savedRoutes ?? [])];
      const byId = routesById(routes);
      const quotaMap = Object.fromEntries(
        routes.flatMap((route) => {
          const quota = input.quotaMap ? input.quotaMap[route.id] : input.quotaFor?.(route);
          return quota ? [[route.id, encodeQuota(quota)]] : [];
        }),
      );
      const inFlightMap = Object.fromEntries(
        routes.map((route) => [
          route.id,
          (input.inFlightMap ? input.inFlightMap[route.id] : input.inFlightFor?.(route)) ?? 0,
        ]),
      );
      const requested = wireObject({
        tag,
        routes: input.routes.map(encodeRoute),
        savedRoutes: (input.savedRoutes ?? []).map(encodeRoute),
        quotaMap,
        inFlightMap,
        preferred: input.preferred,
        chat: input.chat && encodeChat(input.chat),
        effort: input.effort,
        taskClass: input.taskClass,
        defaults:
          input.defaults &&
          wireObject({ quick: input.defaults.quick, reasoning: input.defaults.reasoning }),
        maxRunsPerAccount: Number.isFinite(input.maxRunsPerAccount)
          ? input.maxRunsPerAccount
          : undefined,
        plan: input.plan ? encodePlan(input.plan) : undefined,
        keys: input.keys,
      });
      return checkedUse(invocation, "router.route", requested, (raw) => {
        const choice = routerRouteResult(raw);
        const route = byId.get(choice.id);
        if (!route || route.exhausted) throw new PluginRpcError("PERMISSION_DENIED");
        if (input.preferred && input.preferred !== "automatic") {
          if (!input.routes.includes(route) || !matchesModelSelection(route, input.preferred))
            throw new PluginRpcError("PERMISSION_DENIED");
        } else if (
          (input.keys ? route.billing !== "key" : route.billing === "key") ||
          route.managedSession ||
          route.userTurnOnly ||
          route.chatPickOnly
        ) {
          throw new PluginRpcError("PERMISSION_DENIED");
        }
        return { route, reason: choice.reason };
      });
    },
    async record(plan) {
      const result = routerRecordResult(
        await call(invocation, "router.record", { tag, plan: encodePlan(plan) }),
      );
      if (
        (result === null) !== (plan === null) ||
        (result &&
          plan &&
          (result.plan.profile !== plan.profile ||
            result.plan.tier !== plan.tier ||
            result.plan.effort !== plan.effort ||
            result.why !== plan.why))
      )
        throw new PluginRpcError("PERMISSION_DENIED");
      return result;
    },
  };
}

/** The plugin cannot invent or alter a skill. Its source keys select the host's own discovery entries. */
export async function createSkillsProxy(
  selected: string,
  invocation: SlotInvocationSource,
  capabilities: { search: boolean; write: boolean },
): Promise<SkillSystem> {
  const tag = skillTag(selected);
  const [id, version] = tag.split("@");
  const description = skillDescription(await call(invocation, "skills.describe", { tag }));
  if ((description.search && !capabilities.search) || (description.write && !capabilities.write))
    throw new PluginRpcError("PERMISSION_DENIED");
  return {
    id,
    version: Number(version),
    ...description,
    async select(found) {
      const bySource = new Map(found.map((entry) => [entry.source, entry]));
      if (bySource.size !== found.length) throw new PluginRpcError("INVALID_ARGUMENT");
      return checkedUse(
        invocation,
        "skills.select",
        { tag, found: found.map(encodeSkill) },
        (raw) => {
          const sources = skillResult(raw);
          if (new Set(sources).size !== sources.length)
            throw new PluginRpcError("PERMISSION_DENIED");
          return sources.map((source) => {
            const entry = bySource.get(source);
            if (!entry) throw new PluginRpcError("PERMISSION_DENIED");
            return entry;
          });
        },
      );
    },
  };
}

function placementSources(input: PlaceInput) {
  return new Set(
    [...input.files, ...input.guides, ...(input.sharedGuide ? [input.sharedGuide] : [])].map(
      (source) => source.source,
    ),
  );
}

export function createInstructionsProxy(
  selected: string,
  invocation: SlotInvocationSource,
  scopes: DiscoveryScopes,
): Instructions {
  const tag = instructionTag(selected);
  const id = tag.split("@")[0];
  const place: Instructions["place"] = async (input) => {
    return checkedUse(
      invocation,
      "instructions.place",
      { tag, input: encodePlace(input) },
      (raw) => {
        const result = placed(raw);
        const sources = placementSources(input);
        if (result.some((item) => item.sources.some((source) => !sources.has(source))))
          throw new PluginRpcError("PERMISSION_DENIED");
        return result;
      },
    );
  };
  return {
    id,
    version: 1,
    place,
    ...(tag === "jai@1"
      ? {}
      : {
          discover: async (io) => {
            const active =
              typeof invocation === "function" ? invocation("instructions.discover") : invocation;
            let scope: ReturnType<DiscoveryScopes["open"]> | undefined;
            try {
              scope = scopes.open(tag, io, active.authority);
              const result = discovered(
                await call(
                  active,
                  "instructions.discover",
                  {
                    tag,
                    session: scope.id,
                    home: io.home,
                    scope: io.scope,
                    folder: io.folder,
                    chain: [...io.chain],
                  },
                  scope.authority,
                ),
              );
              scope.checkResult(result);
              return result;
            } finally {
              scope?.close();
              if (typeof invocation === "function" && active.releaseAfterCall !== false)
                active.lease.release();
            }
          },
        }),
  };
}
