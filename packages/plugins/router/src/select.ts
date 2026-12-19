/** keywords@1 and cards@1's pick of a route: what Automatic does. */

import { availableEfforts, resolveEffort } from "@jai/plugin-api/effort";
import {
  automaticRouteAdmission,
  explainTask,
  TASK_CAUSE_NOTES,
  planEffort,
} from "./model-catalog.ts";
import { modelKey, matchesModelKey, matchesModelSelection } from "@jai/plugin-api/models";
import type { RoutePlan } from "@jai/plugin-api/router";
import { modelCard } from "./model-cards.ts";
import type { ChatMessage, Route, RouteQuota } from "@jai/plugin-api/contracts";

export interface SelectRouteOptions {
  routes: Route[];
  /** Older releases, offered only because the user saved that model as a default. */
  savedRoutes?: Route[];
  preferred?: string;
  chat?: { messages?: ChatMessage[]; text?: string; role?: string };
  effort?: string;
  /** The user's default model for a quick and for a reasoning request. */
  defaults?: Partial<Record<"quick" | "reasoning", string>>;
  quotaFor?: (route: Route) => RouteQuota | undefined;
  taskClass?: string;
  inFlightFor?: (route: Route) => number;
  maxRunsPerAccount?: number;
  /**
   * cards@1's plan for the turn (model-catalog.ts `planTurn`): Automatic takes a model of its tier, whatever defaults are saved, and
   * the engine runs it at the plan's effort. Absent under keywords@1.
   */
  plan?: RoutePlan;
  /** Every subscription is limited: Automatic chooses among the API-key routers' routes, as it does among subscriptions. */
  keys?: boolean;
}

export interface RouteChoice {
  route: Route;
  reason: string;
}

/** A tier, then the tiers to try when no eligible model has it (cards@1). */
const TIER_FALLBACK: Record<RoutePlan["tier"], RoutePlan["tier"][]> = {
  visual: ["visual", "everyday", "frontier", "fast"],
  fast: ["fast", "everyday", "frontier", "visual"],
  everyday: ["everyday", "frontier", "fast", "visual"],
  frontier: ["frontier", "everyday", "fast", "visual"],
};

/**
 * cards@1: the newest eligible model of the plan's tier (by its model card), else of the next tier in TIER_FALLBACK, that offers an effort
 * the plan can use; among the accounts that offer it, the least busy, then the one with the most quota left, then the least recently
 * used, as Automatic picks accounts. The reason is the plan's line.
 */
function planRoute(
  eligible: Route[],
  plan: RoutePlan,
  {
    quotaFor,
    inFlightFor,
    maxRunsPerAccount,
  }: Pick<Required<SelectRouteOptions>, "quotaFor" | "inFlightFor" | "maxRunsPerAccount">,
): RouteChoice {
  if (!eligible.length) throw new Error("No signed-in subscription is available.");
  const free = (route: Route) => inFlightFor(route) < maxRunsPerAccount;
  const pool = eligible.some(free) ? eligible.filter(free) : eligible;
  const usable = (route: Route) =>
    !route.efforts?.length || planEffort(route.efforts, plan.effort) !== undefined;
  let tierRoutes: Route[] = [];
  let used = plan.tier;
  for (const tier of TIER_FALLBACK[plan.tier]) {
    tierRoutes = pool.filter((route) => modelCard(route)?.tier === tier && usable(route));
    if (tierRoutes.length) {
      used = tier;
      break;
    }
  }
  // No route has a card (a provider JAI does not know): any eligible one.
  if (!tierRoutes.length) tierRoutes = pool;
  const model = modelKey(tierRoutes[0]);
  const percent = (route: Route) => {
    const value = quotaFor(route)?.usedPercent;
    return Number.isFinite(value) ? value! : 0;
  };
  const last = (route: Route) => quotaFor(route)?.lastUsedAt ?? 0;
  const [route] = tierRoutes
    .filter((route) => modelKey(route) === model)
    .sort(
      (a, b) =>
        inFlightFor(a) - inFlightFor(b) ||
        percent(a) - percent(b) ||
        last(a) - last(b) ||
        a.id.localeCompare(b.id),
    );
  const name = modelCard(route)?.name ?? route.displayName ?? route.model;
  const reason =
    used === plan.tier
      ? plan.why
      : `${name} (no ${plan.tier} model available), ${plan.why.split(": ").slice(1).join(": ")}`;
  return { route, reason };
}

// Pinned routes stay pinned, even if unavailable. Automatic first decides which model to use: the user's default
// for a quick or a reasoning request when one is set and available, otherwise a built-in ranking. It then picks
// among the accounts that offer that model the one with the most quota left, and the least recently used on a tie.
export function selectRoute({
  routes,
  savedRoutes = [],
  preferred = "automatic",
  chat = {},
  effort,
  defaults = {},
  quotaFor = () => undefined,
  taskClass,
  inFlightFor = () => 0,
  maxRunsPerAccount = Infinity,
  plan,
  keys = false,
}: SelectRouteOptions): RouteChoice {
  if (preferred && preferred !== "automatic") {
    const matching = routes.filter(
      (item) => matchesModelSelection(item, preferred) && !item.exhausted,
    );
    if (!matching.length) throw new Error("Selected model is unavailable");
    const target = resolveEffort(availableEfforts(matching), effort);
    const compatible =
      target === undefined ? matching : matching.filter((route) => route.efforts?.includes(target));
    const used = (route: Route) => {
      const value = quotaFor(route)?.usedPercent;
      return Number.isFinite(value) ? value! : 0;
    };
    const last = (route: Route) => quotaFor(route)?.lastUsedAt ?? 0;
    // A route whose agent keeps the session (Antigravity) stays on one account: the first one the provider lists that
    // offers the model. Taking turns between accounts would start a new session, with only an excerpt, every turn.
    const managed = compatible.filter((route) => route.managedSession);
    const route = managed.length
      ? managed[0]
      : [...compatible].sort(
          (a, b) =>
            inFlightFor(a) - inFlightFor(b) ||
            used(a) - used(b) ||
            last(a) - last(b) ||
            a.id.localeCompare(b.id),
        )[0];
    // An agent's model is set when it is started, by its starting chat's model or from that chat's own pick.
    const reason =
      chat.role === "agent" ? "Set when the agent was started." : "You selected this model.";
    return { route, reason };
  }
  const eligible = routes.filter(
    (route) => !route.exhausted && (keys ? route.billing === "key" : route.billing !== "key"),
  );
  if (plan) return planRoute(eligible, plan, { quotaFor, inFlightFor, maxRunsPerAccount });
  const { kind, cause } = explainTask(chat, taskClass);
  const analysis = kind === "reasoning";
  const admission = automaticRouteAdmission(eligible, savedRoutes, defaults[kind], effort, {
    keys,
  });
  if (!admission.current.length && !admission.saved.length)
    throw new Error(
      routes.length
        ? "All signed-in routes reached a usage limit."
        : "No signed-in subscription is available.",
    );
  const compatible = admission.current;
  // The per-account cap is a preference: when every account is full, all stay candidates and the least loaded wins.
  const free = (route: Route) => inFlightFor(route) < maxRunsPerAccount;
  const candidates = compatible.some(free) ? compatible.filter(free) : compatible;
  const priorities = analysis
    ? [
        "astra",
        "argon",
        "carbon",
        "opus",
        "fable",
        "sol",
        "hydrogen",
        "sonnet",
        "terra",
        "neon",
        "flash",
        "luna",
      ]
    : [
        "luna",
        "flash",
        "haiku",
        "terra",
        "neon",
        "sonnet",
        "sol",
        "hydrogen",
        "fable",
        "opus",
        "argon",
        "carbon",
        "astra",
      ];
  const score = (route: Route) => {
    const index = priorities.findIndex((name) => route.model.toLowerCase().includes(name));
    return index < 0 ? priorities.length : index;
  };
  const ranked = [...candidates].sort((a, b) => score(a) - score(b) || a.id.localeCompare(b.id));
  // savedRoutes are older releases offered only because the user saved that model as a default. They never win the built-in ranking.
  const savedAll = admission.saved;
  const saved = compatible.some(free) ? savedAll.filter(free) : savedAll;
  const chosenRoute =
    defaults[kind] &&
    [...candidates, ...saved].find((route) => matchesModelKey(route, defaults[kind]!));
  const model = chosenRoute ? modelKey(chosenRoute) : ranked[0] && modelKey(ranked[0]);
  const accountsByIdentity = new Map<string, Route>();
  for (const route of [...candidates, ...(chosenRoute ? saved : [])]) {
    if (modelKey(route) !== model) continue;
    const identity = route.identity == null ? route.id : `${route.provider}:${route.identity}`;
    if (!accountsByIdentity.has(identity)) accountsByIdentity.set(identity, route);
  }
  const accounts = [...accountsByIdentity.values()];
  const used = (route: Route) => {
    const percent = quotaFor(route)?.usedPercent;
    return Number.isFinite(percent) ? percent! : 0;
  };
  const last = (route: Route) => quotaFor(route)?.lastUsedAt ?? 0;
  accounts.sort(
    (a, b) =>
      inFlightFor(a) - inFlightFor(b) ||
      used(a) - used(b) ||
      last(a) - last(b) ||
      a.id.localeCompare(b.id),
  );
  const why = chosenRoute
    ? `Your default ${kind} model.`
    : analysis
      ? "Selected a reasoning-oriented model for this task."
      : "Selected a faster model for this request.";
  // When the chat, not the latest message's words, decided the class, the reason says so first.
  return { route: accounts[0], reason: (TASK_CAUSE_NOTES[cause] ?? "") + why };
}
