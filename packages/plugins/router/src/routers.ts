/**
 * The router choices as the core sees them (`RouterSlot` in `@jai/plugin-api/router`): `keywords@1` plans nothing, and Automatic takes
 * the class of the message from its words and a fixed order of models; `cards@1` plans each turn once (model-catalog.ts `planTurn`): a
 * model of the right tier at a chosen effort, from the model cards. Chosen by `<id>@<version>` in Settings > Plugins (the `router`
 * setting, read when a turn starts) or for one launch by `--jai-router`. Both are the engine's own expressions for the questions it asks
 * on every pass, moved here unchanged; each answers by the plan it is given, so the two differ only in whether `plan` makes one. The
 * pick (`route`) is `selectRoute` (select.ts) in both: it branches on the plan it is given, and places a pinned model's account.
 */
import { availableEfforts, resolveEffort } from "@jai/plugin-api/effort";
import { matchesModelSelection } from "@jai/plugin-api/models";
import type { Route } from "@jai/plugin-api/contracts";
import type { RoutePlan, RouterSlot, TurnMessage } from "@jai/plugin-api/router";
import { automaticRouteAdmission, classifyTask, planEffort, planTurn } from "./model-catalog.ts";
import { selectRoute } from "./select.ts";

/**
 * A checkpoint continuation keeps the plan of the turn it continues (cards@1): the turn's newest input is JAI's note, which says
 * nothing about the work, and the reply before it ran at a checkpoint with its plan recorded.
 */
export function continuedPlan(messages: readonly TurnMessage[]): RoutePlan | null {
  const lastInput = messages.findLast((m) => m.role === "user");
  const previous = messages.findLast((m) => m.role === "assistant");
  if (lastInput?.sender !== "engine" || !previous?.metrics?.checkpoint) return null;
  const plan = previous.metrics.routePlan;
  if (!plan?.tier || !plan?.effort) return null;
  return {
    profile: plan.profile!,
    tier: plan.tier,
    effort: plan.effort,
    why: String(previous.metrics.routeWhy ?? `${plan.profile}: continues a checkpoint`).slice(
      0,
      120,
    ),
  };
}

type Questions = Omit<RouterSlot, "id" | "version" | "plan" | "route">;

const questions: Questions = {
  // Under cards@1 every current model is admitted, and each runs at the plan's effort through planEffort; the exact-level
  // filter of automaticRouteAdmission would drop a model that lacks the planned level but offers one below it.
  admit: (plan, current, saved, { chat, taskClass, defaults, useDefault, requested, keys }) => {
    if (plan) return { current, saved: [], effort: plan.effort as string | undefined };
    const kind = classifyTask(chat, taskClass);
    const activeDefault = kind === "reasoning" ? defaults.reasoning : defaults.quick;
    return automaticRouteAdmission(current, saved, useDefault ? activeDefault : null, requested, {
      keys,
    });
  },
  effortFor: (route, plan, requested) =>
    plan
      ? planEffort(availableEfforts([route]), plan.effort, route.defaultEffort)
      : resolveEffort(availableEfforts([route]), requested, route.defaultEffort),
  keepsModel: (route, plan, admitted) =>
    admitted === undefined ||
    (plan
      ? planEffort(availableEfforts([route]), plan.effort, route.defaultEffort) !== undefined
      : Boolean(route.efforts?.includes(admitted))),
  turnEffort: (plan, requested) => plan?.effort ?? requested,
  record: (plan) =>
    plan
      ? {
          plan: { profile: plan.profile, tier: plan.tier, effort: plan.effort },
          why: plan.why,
        }
      : null,
};

export const routers: Readonly<Record<"keywords@1" | "cards@1", RouterSlot>> = Object.freeze({
  "keywords@1": Object.freeze({
    id: "keywords",
    version: 1,
    plan: () => null,
    route: selectRoute,
    ...questions,
  }),
  "cards@1": Object.freeze({
    id: "cards",
    version: 1,
    plan: ({ messages, facts }) => continuedPlan(messages) ?? planTurn(messages, facts()),
    route: selectRoute,
    ...questions,
  }),
});
export type RouterTag = keyof typeof routers;
/** The engine's default, and the app's. */
export const APP_ROUTER: RouterTag = "cards@1";
/**
 * What a turn runs under when the engine was given no routers: `keywords@1`'s id, version, plan (none) and questions, so its metrics
 * read `keywords@1`, and the engine's own fallback for a pick: Automatic takes the first eligible route, a pinned model the first
 * route that matches it. It places no account and plans nothing. A route it cannot give (no routes, no match) is left undefined, and
 * the engine refuses the choice as it does any other.
 */
export const UNROUTED: RouterSlot = Object.freeze({
  ...routers["keywords@1"],
  route: ({ routes, preferred }) =>
    !preferred || preferred === "automatic"
      ? { route: routes[0], reason: "First eligible route" }
      : {
          route: routes.find((route) => matchesModelSelection(route, preferred)) as Route,
          reason: "User selected route",
        },
});
export const routerTag = (slot: RouterSlot) => `${slot.id}@${slot.version}`;
export const isRouterTag = (value: unknown): value is RouterTag =>
  typeof value === "string" && Object.hasOwn(routers, value);
