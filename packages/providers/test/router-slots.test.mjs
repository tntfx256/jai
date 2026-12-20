import test from "node:test";
import assert from "node:assert/strict";
import { automaticRouteAdmission } from "@jai/router-plugin/model-catalog";
import {
  APP_ROUTER,
  continuedPlan,
  isRouterTag,
  routers,
  routerTag,
} from "@jai/router-plugin/routers";
import { selectRoute } from "@jai/router-plugin/select";
import { UNROUTED } from "../../engine/test/fixtures/legacy-router.mjs";

// The two router choices as the engine uses them (RouterSlot in @jai/plugin-api/router), each question on its own, with fakes.

const LEVELS = ["low", "medium", "high", "xhigh"];
const route = (model, account = "A", extra = {}) => ({
  id: `codex:plan:${account}:${model}`,
  provider: "codex",
  model,
  account,
  identity: account,
  efforts: LEVELS,
  defaultEffort: "medium",
  ...extra,
});
const typed = (content) => ({ role: "user", sender: "user", content });
const reply = (content = "ok", extra = {}) => ({
  role: "assistant",
  status: "complete",
  content,
  ...extra,
});
const plan = { profile: "work", tier: "everyday", effort: "high", why: "Sol, high: test" };
const { "keywords@1": keywords, "cards@1": cards } = routers;
const facts = {
  chat: { messages: [typed("what's the capital of Peru?")] },
  defaults: { quick: "codex:gpt-6.1-sol", reasoning: null },
  useDefault: true,
  requested: undefined,
  keys: false,
};

test("the choices, their tags and the default", () => {
  assert.deepEqual(Object.keys(routers), ["keywords@1", "cards@1"]);
  assert.deepEqual(Object.values(routers).map(routerTag), ["keywords@1", "cards@1"]);
  assert.equal(APP_ROUTER, "cards@1");
  assert.ok(isRouterTag("cards@1") && !isRouterTag("magic@9") && !isRouterTag("toString"));
});

test("both choices take their pick from the plugin's select.ts, and the legacy fixture reports as keywords@1, plans nothing and answers its questions", () => {
  assert.equal(keywords.route, selectRoute);
  assert.equal(cards.route, selectRoute);
  assert.equal(routerTag(UNROUTED), "keywords@1");
  assert.equal(UNROUTED.plan({ messages: [typed("fix src/a.ts")], facts: () => ({}) }), null);
  for (const question of ["admit", "effortFor", "keepsModel", "turnEffort", "record"])
    assert.equal(UNROUTED[question], keywords[question], question);
  assert.notEqual(UNROUTED.route, selectRoute);
});

test("Legacy fixture route: Automatic takes the first route, a pin the first that matches it, and a pin that matches nothing gives none", () => {
  const luna = route("gpt-6-luna");
  const sol = route("gpt-6.2-sol", "A");
  const solB = route("gpt-6.2-sol", "B");
  const routes = [luna, sol, solB];
  assert.deepEqual(UNROUTED.route({ routes, preferred: "automatic" }), {
    route: luna,
    reason: "First eligible route",
  });
  // Routes as the engine does not filter them here: the match is found among all of them, in order.
  assert.deepEqual(UNROUTED.route({ routes, preferred: "codex:gpt-6.2-sol" }), {
    route: sol,
    reason: "User selected route",
  });
  assert.equal(UNROUTED.route({ routes: [solB, sol], preferred: "codex:gpt-6.2-sol" }).route, solB);
  assert.equal(UNROUTED.route({ routes, preferred: "codex:gpt-9" }).route, undefined);
  assert.equal(UNROUTED.route({ routes: [], preferred: "automatic" }).route, undefined);
});

test("keywords@1 plans nothing; cards@1 plans the turn from its messages and facts", () => {
  const turn = (messages, extra = {}) => ({ messages, facts: () => extra });
  assert.equal(keywords.plan(turn([typed("fix src/a.ts")])), null);
  const planned = cards.plan(turn([typed("analyze why the cache misses")]));
  assert.deepEqual([planned.profile, planned.tier, planned.effort], ["hard", "everyday", "high"]);
  assert.equal(cards.plan(turn([typed("hi")], { folder: true })).profile, "work");
});

test("a checkpoint continuation keeps the plan, and reads no facts", () => {
  const messages = [
    typed("what is this?"),
    reply("part one", {
      metrics: {
        checkpoint: true,
        routePlan: { profile: "visual", tier: "visual", effort: "medium" },
        routeWhy: "Terra, medium: an image is attached",
      },
    }),
    { role: "user", sender: "engine", content: "Your previous turn ended at its context budget." },
  ];
  const kept = cards.plan({
    messages,
    facts: () => assert.fail("a continuation reads no facts"),
  });
  assert.deepEqual(kept, {
    profile: "visual",
    tier: "visual",
    effort: "medium",
    why: "Terra, medium: an image is attached",
  });
  assert.equal(continuedPlan([typed("hi"), reply("ok"), typed("again")]), null);
  const noWhy = structuredClone(messages);
  delete noWhy[1].metrics.routeWhy;
  assert.equal(continuedPlan(noWhy).why, "visual: continues a checkpoint");
  const noPlan = structuredClone(messages);
  delete noPlan[1].metrics.routePlan;
  assert.equal(continuedPlan(noPlan), null);
});

test("admit: a plan admits every current model at the plan's effort; no plan keeps keywords@1's admission", () => {
  const current = [route("gpt-6.2-sol"), route("gpt-6-luna", "A", { efforts: ["low", "medium"] })];
  const older = [route("gpt-6.1-sol")];
  for (const slot of [keywords, cards])
    assert.deepEqual(slot.admit(plan, current, older, facts), {
      current,
      saved: [],
      effort: "high",
    });
  for (const slot of [keywords, cards]) {
    const asked = { ...facts, requested: "high" };
    assert.deepEqual(
      slot.admit(null, current, older, asked),
      automaticRouteAdmission(current, older, "codex:gpt-6.1-sol", "high", { keys: false }),
    );
    // Only the first pass of a turn gives the saved default a place.
    assert.deepEqual(
      slot.admit(null, current, older, { ...asked, useDefault: false }),
      automaticRouteAdmission(current, older, null, "high", { keys: false }),
    );
  }
  // The class of the message picks which default: a reasoning request takes the reasoning one.
  const reasoning = {
    ...facts,
    chat: { messages: [typed("analyze why the cache misses")] },
    defaults: { quick: null, reasoning: "codex:gpt-6.1-sol" },
  };
  assert.deepEqual(keywords.admit(null, current, older, reasoning).saved, older);
  assert.deepEqual(
    keywords.admit(null, current, older, { ...reasoning, taskClass: "quick" }).saved,
    [],
  );
  const keyRoute = route("nvidia/nemotron", "k", { billing: "key" });
  assert.deepEqual(
    keywords.admit(null, [...current, keyRoute], [], { ...facts, keys: true }).current,
    [keyRoute],
  );
});

test("effortFor: a plan gives its level or the nearest below; no plan gives the effort asked for", () => {
  const sol = route("gpt-6.2-sol");
  const short = route("gpt-6-luna", "A", { efforts: ["low", "medium"], defaultEffort: "low" });
  const none = route("custom", "A", { efforts: undefined, defaultEffort: undefined });
  assert.equal(cards.effortFor(sol, plan, "low"), "high");
  assert.equal(cards.effortFor(short, plan, "low"), "medium");
  assert.equal(cards.effortFor(none, plan, "low"), undefined);
  assert.equal(keywords.effortFor(sol, null, "low"), "low");
  assert.equal(
    keywords.effortFor(short, null, "xhigh"),
    "low",
    "a level the route lacks falls to its default",
  );
  assert.equal(keywords.effortFor(sol, null, undefined), "medium");
  assert.equal(keywords.effortFor(none, null, undefined), undefined);
});

test("keepsModel: the exact admitted level without a plan, any level the plan can use with one", () => {
  const sol = route("gpt-6.2-sol");
  const short = route("gpt-6-luna", "A", { efforts: ["low", "medium"] });
  const none = route("custom", "A", { efforts: undefined });
  assert.equal(keywords.keepsModel(sol, null, "xhigh"), true);
  assert.equal(keywords.keepsModel(short, null, "xhigh"), false, "it would run at another level");
  assert.equal(keywords.keepsModel(none, null, "xhigh"), false);
  assert.equal(keywords.keepsModel(none, null, undefined), true, "nothing was admitted at a level");
  assert.equal(cards.keepsModel(short, plan, "high"), true);
  assert.equal(cards.keepsModel(none, plan, "high"), false);
});

test("turnEffort and record", () => {
  assert.equal(cards.turnEffort(plan, "low"), "high");
  assert.equal(cards.turnEffort(null, "low"), "low");
  assert.equal(keywords.turnEffort(null, undefined), undefined);
  assert.deepEqual(cards.record(plan), {
    plan: { profile: "work", tier: "everyday", effort: "high" },
    why: "Sol, high: test",
  });
  assert.equal(keywords.record(null), null);
});
