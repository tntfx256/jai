import type { Route } from "@jai/plugin-api/contracts";
import type { Admission, AdmitFacts, RoutePlan, RouterSlot } from "@jai/plugin-api/router";

/**
 * What a router admits for a pass, cut to the routes it was given: a router may narrow the list, never add to it. `current` is held
 * against the `current` it was given and `saved` against the `saved`, by route id. The built-in routers always pass.
 */
export function admitted(
  slot: RouterSlot,
  plan: RoutePlan | null,
  current: Route[],
  saved: Route[],
  facts: AdmitFacts,
): Admission {
  const answer = slot.admit(plan, current, saved, facts);
  const given = new Set(current.map((route) => route.id));
  const older = new Set(saved.map((route) => route.id));
  return {
    current: answer.current.filter((route) => given.has(route.id)),
    saved: answer.saved.filter((route) => older.has(route.id)),
    effort: answer.effort,
  };
}
