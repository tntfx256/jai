import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { planTurn, planEffort } from "@jai/router-plugin/model-catalog";
import { MODEL_CARDS, modelCard } from "@jai/router-plugin/model-cards";
import { routers } from "@jai/router-plugin/routers";
import { selectRoute } from "@jai/router-plugin/select";

/** The router plugin's slots with their pick replaced: the plan, admission and efforts stay the real ones. */
const pickWith = (route) =>
  Object.fromEntries(Object.entries(routers).map(([tag, slot]) => [tag, { ...slot, route }]));

// cards@1 (ADR 0001, Router): the model cards, the table that plans a turn, the effort helper, selectRoute's choice by tier, and the
// engine choosing model and effort once per turn under the `router` setting.

const LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"];
const gpt = (model, account = "A") => ({
  id: `codex:plan:${account}:${model}`,
  provider: "codex",
  model,
  account,
  identity: account,
  efforts: model === "gpt-6-luna" ? LEVELS.slice(0, 5) : LEVELS,
  defaultEffort: model === "gpt-6-luna" ? "medium" : "low",
});
const OPENAI = ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"].map((m) => gpt(m));
const typed = (content) => ({ role: "user", sender: "user", content });
const reply = (content = "ok", extra = {}) => ({
  role: "assistant",
  status: "complete",
  content,
  ...extra,
});

test("every model card has a family, a tier, a source and the date it was checked, and the routes find theirs", () => {
  for (const card of MODEL_CARDS) {
    assert.match(card.family, /^[a-z]+:[a-z]+$/);
    assert.ok(["fast", "everyday", "frontier", "visual"].includes(card.tier), card.family);
    assert.ok(
      card.sources.length && card.sources.every((url) => url.startsWith("https://")),
      card.family,
    );
    assert.equal(card.checked, "2026-12-10");
    assert.ok(card.vendorLine.length > 10);
  }
  assert.deepEqual(
    OPENAI.map((r) => [r.model, modelCard(r)?.tier]),
    [
      ["gpt-6.2-astra", "frontier"],
      ["gpt-6.2-sol", "everyday"],
      ["gpt-6.1-terra", "visual"],
      ["gpt-6-luna", "fast"],
    ],
  );
  assert.equal(
    modelCard({ id: "c", provider: "claude", model: "opus", displayName: "Opus 5.5" })?.name,
    "Claude Opus",
  );
  assert.equal(
    modelCard({ id: "k", provider: "openrouter", model: "nvidia/x:free", billing: "key" }),
    undefined,
  );
});

test("the table: each row, in its order", () => {
  const p = (messages, facts) => {
    const plan = planTurn(messages, facts);
    return `${plan.profile} ${plan.tier} ${plan.effort}`;
  };
  assert.equal(p([typed("what's the capital of Peru?")]), "light fast medium");
  assert.equal(
    p([typed("translate this paragraph into Turkish: " + "word ".repeat(100))]),
    "light fast medium",
  );
  assert.equal(
    p([typed("Tell me about " + "the history of maps ".repeat(30))]),
    "general everyday medium",
  );
  assert.equal(p([typed("fix the bug in src/store.ts")]), "work everyday medium");
  assert.equal(p([typed("hi")], { folder: true }), "work everyday medium");
  assert.equal(p([typed("hi")], { agent: true }), "work everyday medium");
  assert.equal(
    p([typed("ok"), reply("done", { metrics: { modelRequests: 3 } }), typed("and then?")]),
    "work everyday medium",
  );
  assert.equal(p([typed("what is this?")], { image: true }), "visual visual medium");
  assert.equal(
    p([typed("what is this?")], { image: true, folder: true }),
    "work everyday medium",
    "an image in a folder chat is work",
  );
  assert.equal(p([typed("analyze why the cache misses")]), "hard everyday high");
  assert.equal(
    p([typed("Please do the following.\n" + "Add one more section about the dates.\n".repeat(60))]),
    "hard everyday high",
  );
  assert.equal(
    p([typed("go"), reply("long", { metrics: { modelRequests: 9 } }), typed("next part")]),
    "hard everyday high",
  );
  assert.equal(
    p([typed("make the page"), reply("done"), typed("that's wrong, the header is missing")], {
      image: true,
    }),
    "hard everyday high",
    "a complaint with an image is hard",
  );
});

test("the request is the user's own words: reports and pasted logs don't decide it; a follow-up takes its request's profile", () => {
  const report = { role: "user", sender: "agent", content: "x".repeat(5000) };
  assert.equal(planTurn([typed("thanks"), reply(), report]).profile, "light");
  const pasted = "look at this\n```\n" + "log line\n".repeat(400) + "```";
  assert.equal(
    planTurn([typed(pasted)]).profile,
    "work",
    "code fences make it work, not a long request",
  );
  assert.equal(
    planTurn([typed("analyze the deadlock"), reply("plan"), typed("yes")]).profile,
    "hard",
  );
});

test("difficulty failures: two make it stuck (Astra, high), three xhigh; limits, sign-ins and Stops don't count", () => {
  const failed = (cause) => reply("", { status: "error", metrics: { endCause: cause } });
  assert.equal(planTurn([typed("build it"), failed("error")]).profile, "hard");
  const two = [typed("build it"), reply(), typed("that's wrong"), failed("error")];
  assert.deepEqual(
    [planTurn(two).profile, planTurn(two).tier, planTurn(two).effort],
    ["stuck", "frontier", "high"],
  );
  const three = [
    typed("build it"),
    reply(),
    typed("that's wrong"),
    reply(),
    typed("still wrong"),
    failed("timed_out"),
  ];
  assert.deepEqual([planTurn(three).tier, planTurn(three).effort], ["frontier", "xhigh"]);
  for (const cause of ["limit", "signin", "stopped", "shutdown", undefined])
    assert.equal(
      planTurn([
        typed("build it"),
        reply("", { status: "error", metrics: cause ? { endCause: cause } : {} }),
      ]).profile,
      "light",
      `${cause} is not a difficulty failure`,
    );
  // A new request starts the count again.
  assert.equal(planTurn([...two, typed("now write the readme")]).profile, "light");
});

test("the effort helper: the plan's level, else the nearest below, never above the plan", () => {
  assert.equal(planEffort(LEVELS, "medium"), "medium");
  assert.equal(planEffort(["low", "high"], "medium"), "low");
  assert.equal(
    planEffort(["high", "xhigh"], "medium", "high"),
    "high",
    "nothing below: the lowest",
  );
  assert.equal(planEffort(["low", "medium", "high"], "xhigh"), "high");
  assert.equal(planEffort([], "medium"), undefined);
});

test("selectRoute with a plan: a model of the tier, whatever defaults are saved, with the plan's reason; tiers fall back", () => {
  const choose = (tier, routes = OPENAI) =>
    selectRoute({
      routes,
      preferred: "automatic",
      defaults: { quick: "codex:gpt-6.1-terra", reasoning: "codex:gpt-6.2-astra" },
      plan: { profile: "work", tier, effort: "medium", why: "Sol, medium: a folder is attached" },
    });
  assert.equal(choose("everyday").route.model, "gpt-6.2-sol");
  assert.equal(choose("everyday").reason, "Sol, medium: a folder is attached");
  assert.equal(choose("fast").route.model, "gpt-6-luna");
  assert.equal(choose("frontier").route.model, "gpt-6.2-astra");
  assert.equal(choose("visual").route.model, "gpt-6.1-terra");
  const noTerra = OPENAI.filter((r) => r.model !== "gpt-6.1-terra");
  assert.equal(choose("visual", noTerra).route.model, "gpt-6.2-sol");
  assert.match(choose("visual", noTerra).reason, /no visual model available/);
  const onlyAstra = OPENAI.filter((r) => r.model === "gpt-6.2-astra");
  assert.equal(choose("fast", onlyAstra).route.model, "gpt-6.2-astra");
  // Accounts: the least used of the model's accounts.
  const two = [gpt("gpt-6.2-sol", "A"), gpt("gpt-6.2-sol", "B")];
  const used = { A: 80, B: 10 };
  assert.equal(
    selectRoute({
      routes: two,
      preferred: "automatic",
      quotaFor: (r) => ({ usedPercent: used[r.account] }),
      plan: { profile: "work", tier: "everyday", effort: "medium", why: "w" },
    }).route.account,
    "B",
  );
});

/** An engine over the four OpenAI models with the router plugin's slots; `run` answers each request. */
function engineFixture(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-router-cards-"));
  const sent = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: OPENAI,
    routers,
    transport: {
      async run(request) {
        sent.push(request.route);
        if (extra.fail?.(request.route, sent.length)) throw extra.fail(request.route, sent.length);
        return "ok";
      },
    },
    ...extra.options,
  });
  t.after(async () => {
    await engine.whenIdle();
    if (!engine.closed) engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, sent };
}

test("under cards@1 the engine runs the planned model at the planned effort, and says why", async (t) => {
  const { engine, sent } = engineFixture(t, { options: { routerChoice: "cards@1" } });
  const chat = engine.createChat();
  await engine.send(chat.id, "what's the capital of Peru?", "automatic");
  assert.deepEqual([sent[0].model, sent[0].effort], ["gpt-6-luna", "medium"]);
  await engine.send(chat.id, "now analyze why maps distort area", "automatic");
  assert.deepEqual([sent[1].model, sent[1].effort], ["gpt-6.2-sol", "high"]);
  const [first, second] = engine.getChat(chat.id).messages.filter((m) => m.role === "assistant");
  assert.equal(
    first.routeReason ??
      first.route_reason ??
      engine.db.prepare("SELECT route_reason AS r FROM messages WHERE id=?").get(first.id).r,
    "Luna, medium: a short question",
  );
  assert.equal(first.metrics.router, "cards@1");
  assert.ok(second);
});

test("cards@1 is the default; keywords@1, when saved, is unchanged: saved defaults still decide, and no plan reaches the router", async (t) => {
  let input;
  const { engine } = engineFixture(t, {
    options: {
      routers: pickWith((i) => {
        input = i;
        return selectRoute(i);
      }),
    },
  });
  assert.equal(engine.routerStatus().value, "cards@1");
  engine.setSetting("router", "keywords@1");
  engine.setSetting("automaticQuick", "codex:gpt-6.1-terra");
  const chat = engine.createChat();
  await engine.send(chat.id, "what's the capital of Peru?", "automatic");
  assert.equal(input.plan, undefined);
  assert.equal(engine.routerStatus().value, "keywords@1");
});

test("the router setting is saved, checked, and fixed by an override", async (t) => {
  const { engine } = engineFixture(t);
  engine.setSetting("router", "cards@1");
  assert.equal(engine.routerStatus().value, "cards@1");
  assert.throws(() => engine.setSetting("router", "magic@9"), /Unknown router/);
  const dir = mkdtempSync(join(tmpdir(), "jai-router-override-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const transport = { run: async () => "ok" };
  assert.throws(
    () =>
      new FixtureChatEngine({
        dbPath: join(dir, "db.sqlite"),
        routes: OPENAI,
        transport,
        routerOverride: "nope@1",
      }),
    /Unknown router/,
  );
  const fixed = new FixtureChatEngine({
    dbPath: join(dir, "db2.sqlite"),
    routes: OPENAI,
    transport,
    routerOverride: "cards@1",
  });
  t.after(() => fixed.close());
  assert.throws(() => fixed.setSetting("router", "keywords@1"), /fixed for this launch/);
  assert.equal(fixed.routerStatus().value, "cards@1");
});

test("under cards@1 a failover keeps the plan: the next account gets the same model and effort", async (t) => {
  const limited = Object.assign(new Error("Rate limited"), { code: "RATE_LIMITED" });
  const two = [gpt("gpt-6.2-sol", "A"), gpt("gpt-6.2-sol", "B"), gpt("gpt-6-luna", "A")];
  const dir = mkdtempSync(join(tmpdir(), "jai-router-failover-"));
  const sent = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: two,
    routers,
    routerChoice: "cards@1",
    transport: {
      async run(request) {
        sent.push(request.route);
        if (sent.length === 1) throw limited;
        return "ok";
      },
    },
  });
  t.after(async () => {
    await engine.whenIdle();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "fix src/app.ts", "automatic");
  assert.equal(sent.length, 2);
  assert.deepEqual(
    sent.map((r) => [r.model, r.effort]),
    [
      ["gpt-6.2-sol", "medium"],
      ["gpt-6.2-sol", "medium"],
    ],
  );
  assert.notEqual(sent[0].account, sent[1].account);
});

test("a reply that fails keeps why: a limit is not a difficulty failure, an error is", async (t) => {
  const { engine } = engineFixture(t, {
    options: { routerChoice: "cards@1" },
    fail: (_, n) => (n === 1 ? new Error("boom") : null),
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "build it", "automatic").catch(() => {});
  const failed = engine.getChat(chat.id).messages.find((m) => m.role === "assistant");
  assert.equal(failed.metrics.endCause, "error");
});

test("failures are counted per reply and only in a row: a reply and its complaint count once, a good reply ends the run", () => {
  const failed = reply("", { status: "error", metrics: { endCause: "error" } });
  assert.equal(
    planTurn([typed("build it"), failed, typed("that's wrong")]).profile,
    "hard",
    "one failed reply, complained about",
  );
  assert.equal(
    planTurn([typed("build it"), reply(), typed("that's wrong"), typed("still wrong")]).profile,
    "hard",
    "two complaints about one reply",
  );
  assert.equal(
    planTurn([typed("build it"), failed, reply("fine"), failed]).profile,
    "hard",
    "a good reply in between",
  );
  assert.equal(
    planTurn([typed("build it"), failed, typed("that's wrong"), failed]).profile,
    "stuck",
    "two failed replies in a row",
  );
});

test("an agent reads its brief as its request, and only failures since its last instruction count", () => {
  const kickoff = { role: "user", sender: "engine", content: "You are an agent: …" };
  const failed = reply("", { status: "error", metrics: { endCause: "timed_out" } });
  assert.equal(
    planTurn([kickoff], { agent: true, brief: "Debug the race condition in the queue" }).profile,
    "hard",
  );
  assert.equal(planTurn([kickoff], { agent: true, brief: "Rename the button" }).profile, "work");
  const parent = { role: "user", sender: "parent", content: "Now update the docs" };
  assert.equal(
    planTurn([kickoff, failed, failed, failed, parent], { agent: true, brief: "Rename the button" })
      .profile,
    "work",
    "old failures before the starter's new message do not count",
  );
});

test("a checkpoint continuation keeps the plan of the turn it continues", async (t) => {
  const { engine } = engineFixture(t, { options: { routerChoice: "cards@1" } });
  const plan = engine.continuedPlan([
    typed("what is this?"),
    reply("part one", {
      metrics: {
        checkpoint: true,
        routePlan: { profile: "visual", tier: "visual", effort: "medium" },
        routeWhy: "Terra, medium: an image is attached",
      },
    }),
    { role: "user", sender: "engine", content: "Your previous turn ended at its context budget." },
  ]);
  assert.deepEqual(
    [plan.tier, plan.effort, plan.why],
    ["visual", "medium", "Terra, medium: an image is attached"],
  );
  assert.equal(engine.continuedPlan([typed("hi"), reply("ok"), typed("again")]), null);
});

test("the route loop's own limit ending is stored as a limit, not a difficulty failure", async (t) => {
  const { engine } = engineFixture(t, {
    options: { routerChoice: "cards@1" },
    fail: () => new Error("Available subscription usage is temporarily limited. Resets at 3:00."),
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "build it", "automatic").catch(() => {});
  const failed = engine.getChat(chat.id).messages.find((m) => m.role === "assistant");
  assert.equal(failed.metrics.endCause, "limit");
});

test("a model that lacks the planned effort is still admitted and runs at the nearest level below", async (t) => {
  const astra = { ...gpt("gpt-6.2-astra"), efforts: ["low", "medium", "high"] };
  const routes = [astra, gpt("gpt-6.2-sol"), gpt("gpt-6-luna")];
  const dir = mkdtempSync(join(tmpdir(), "jai-router-effort-"));
  const sent = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes,
    routers,
    routerChoice: "cards@1",
    transport: {
      async run(request) {
        sent.push(request.route);
        return "ok";
      },
    },
  });
  t.after(async () => {
    await engine.whenIdle();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat();
  for (const text of ["build it", "that's wrong", "still wrong", "wrong again"])
    await engine.send(chat.id, text, "automatic");
  assert.deepEqual(
    [sent.at(-1).model, sent.at(-1).effort],
    ["gpt-6.2-astra", "high"],
    "stuck xhigh: Astra at high",
  );
});

test("an agent's acceptance check is read with its brief", () => {
  const kickoff = { role: "user", sender: "engine", content: "You are an agent: …" };
  assert.equal(
    planTurn([kickoff], {
      agent: true,
      brief: "Rename the button\nThe profiler shows the deadlock is gone",
    }).profile,
    "hard",
  );
});

test("with every subscription limited, selectRoute chooses among the API-key routes as it does among subscriptions", () => {
  // Nick, 11 December 2026: the key routers are chosen "the same way as models selected in automatic mode".
  const key = (model, extra = {}) => ({
    id: `openrouter:default:k:${model}`,
    provider: "openrouter",
    identity: "k",
    account: "OpenRouter",
    model,
    billing: "key",
    efforts: ["low", "medium", "high"],
    ...extra,
  });
  const routes = [
    ...OPENAI,
    key("openai/gpt-6.2-astra"),
    key("openai/gpt-6.2-sol"),
    key("openai/gpt-6-luna"),
    key("nvidia/nemotron-3.5-super:free", { free: true }),
  ];
  const plan = { profile: "general", tier: "everyday", effort: "medium", why: "Sol, medium: test" };
  // Without the key pass the key routes are never chosen.
  assert.equal(selectRoute({ routes, plan }).route.provider, "codex");
  assert.equal(
    selectRoute({ routes, plan, keys: true }).route.id,
    "openrouter:default:k:openai/gpt-6.2-sol",
  );
  assert.equal(
    selectRoute({ routes, plan: { ...plan, tier: "fast" }, keys: true }).route.id,
    "openrouter:default:k:openai/gpt-6-luna",
  );
  // keywords@1, with no plan: the same priorities, over the key routes only.
  const quick = selectRoute({ routes, keys: true, chat: { messages: [typed("hi")] } });
  assert.equal(quick.route.billing, "key");
  assert.match(quick.route.model, /luna/);
});
