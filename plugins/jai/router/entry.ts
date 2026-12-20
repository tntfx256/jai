import { definePlugin } from "@jai/plugin-api/runtime";
import {
  bool,
  checked,
  effortResult,
  encodePlan,
  optionalPlan,
  routerAdmitArgs,
  routerAdmitResult,
  routerEffortArgs,
  routerPlanArgs,
  routerRecordArgs,
  routerRecordResult,
  routerRouteArgs,
  routerRouteResult,
  routerTurnArgs,
  wireObject,
} from "@jai/plugin-api/slot-wire";
import { routers } from "../../../packages/plugins/router/src/routers.ts";

export const activate = definePlugin({
  version: 1,
  hostMethods: [],
  methods: {
    "router.plan": {
      args: checked(routerPlanArgs),
      result: checked(optionalPlan),
      async run(value) {
        const { tag, messages, facts } = routerPlanArgs(value);
        return encodePlan(
          await routers[tag].plan({ messages, facts: () => facts, factsData: facts }),
        );
      },
    },
    "router.admit": {
      args: checked(routerAdmitArgs),
      result: checked(routerAdmitResult),
      async run(value) {
        const { tag, plan, current, saved, facts } = routerAdmitArgs(value);
        const result = await routers[tag].admit(plan, current, saved, facts);
        return {
          current: result.current.map((route) => route.id),
          saved: result.saved.map((route) => route.id),
          effort: result.effort ?? null,
        };
      },
    },
    "router.effortFor": {
      args: checked(routerEffortArgs),
      result: checked(effortResult),
      async run(value) {
        const { tag, route, plan, effort } = routerEffortArgs(value);
        return (await routers[tag].effortFor(route, plan, effort ?? undefined)) ?? null;
      },
    },
    "router.keepsModel": {
      args: checked(routerEffortArgs),
      result: checked(bool),
      async run(value) {
        const { tag, route, plan, effort } = routerEffortArgs(value);
        return routers[tag].keepsModel(route, plan, effort ?? undefined);
      },
    },
    "router.turnEffort": {
      args: checked(routerTurnArgs),
      result: checked(effortResult),
      async run(value) {
        const { tag, plan, effort } = routerTurnArgs(value);
        return (await routers[tag].turnEffort(plan, effort ?? undefined)) ?? null;
      },
    },
    "router.route": {
      args: checked(routerRouteArgs),
      result: checked(routerRouteResult),
      async run(value) {
        const { tag, quotaMap, inFlightMap, defaults, ...input } = routerRouteArgs(value);
        const result = await routers[tag].route({
          ...input,
          defaults: {
            quick: defaults?.quick ?? undefined,
            reasoning: defaults?.reasoning ?? undefined,
          },
          quotaMap,
          inFlightMap,
          quotaFor: (route) => quotaMap[route.id],
          inFlightFor: (route) => inFlightMap[route.id] ?? 0,
        });
        return wireObject({ id: result.route.id, reason: result.reason });
      },
    },
    "router.record": {
      args: checked(routerRecordArgs),
      result: checked(routerRecordResult),
      async run(value) {
        const { tag, plan } = routerRecordArgs(value);
        const result = await routers[tag].record(plan);
        return (
          result && {
            plan: {
              profile: result.plan.profile,
              tier: result.plan.tier,
              effort: result.plan.effort,
            },
            why: result.why,
          }
        );
      },
    },
  },
});
