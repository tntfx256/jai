import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { createTransport } from "../src/index.ts";
import { routers } from "@jai/router-plugin/routers";
import { selectRoute } from "@jai/router-plugin/select";
// This file tests keywords@1, the router before cards@1 (now the default): saved defaults, word classes and its fallbacks.

const route = (provider, model, identity, extra = {}) => ({
  id: `${provider}:fixture:${identity}:${model}`,
  provider,
  model,
  identity,
  account: identity,
  efforts: ["low", "high"],
  contextWindow: 100_000,
  ...extra,
});

async function fixture(t, routes, run, now = Date.now) {
  const directory = await mkdtemp(join(tmpdir(), "jai-routing-fix-"));
  const providers = [...new Set(routes.map((item) => item.provider))].map((provider) => ({
    ids: [provider],
    routes: async () => routes.filter((item) => item.provider === provider),
    run,
  }));
  const transport = createTransport({
    now,
    providers,
    antigravity: {
      routes: async () => [],
      run: async () => {
        throw Error("unexpected");
      },
    },
  });
  const engine = new FixtureChatEngine({
    routerChoice: "keywords@1",
    dbPath: join(directory, "chat.sqlite"),
    transport,
    routers,
  });
  t.after(async () => {
    await engine.shutdown();
    await engine.whenIdle();
    engine.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { engine, transport };
}

test("Automatic classifies the instruction independently of quoted words and long attachments", () => {
  const quick = route("codex", "gpt-6-luna", "a");
  const reasoning = route("codex", "gpt-6-astra", "a");
  const pick = (text) => selectRoute({ routes: [quick, reasoning], chat: { text } }).route.model;
  assert.equal(pick("Find the race condition in our checkout flow"), reasoning.model);
  assert.equal(pick("Bu dağıtık işlemin neden kilitlendiğini bul"), reasoning.model);
  assert.equal(pick('Translate "plan" into Turkish'), quick.model);
  assert.equal(pick("Please translate the plan into Turkish"), quick.model);
  assert.equal(pick("Could you summarize the research?"), quick.model);
  assert.equal(pick("Bu hata mesajını Türkçeye çevir"), quick.model);
  assert.equal(pick("Summarize this in one word:\n" + "a".repeat(1500)), quick.model);
  assert.equal(
    pick("Here is the code:\n\nFind the race condition in the checkout flow"),
    reasoning.model,
  );
  assert.equal(
    pick(
      "Here is the code:\n\n" +
        "x".repeat(25_000) +
        "\nFind the race condition in the checkout flow",
    ),
    reasoning.model,
  );
  assert.equal(pick("Analyze the queue"), reasoning.model);
  assert.equal(
    pick(
      "Analyze why the checkout queue deadlocks. " + "Requests wait for a response. ".repeat(20),
    ),
    reasoning.model,
  );
  const haiku = route("claude", "claude-haiku-5-5", "a");
  const sonnet = route("claude", "claude-sonnet-5-5", "a");
  assert.equal(
    selectRoute({ routes: [sonnet, haiku], chat: { text: "Hello" } }).route.model,
    haiku.model,
  );
});

test("Automatic honors a saved older model with requested effort", async (t) => {
  const old = route("codex", "gpt-5.6-luna", "a", { efforts: ["low"] });
  const latest = route("codex", "gpt-6-luna", "a", { efforts: ["high"] });
  const claude = route("claude", "claude-sonnet-5-5", "b");
  const { engine } = await fixture(t, [old, latest, claude], async () => "fixture answer");
  engine.setSetting("automaticQuick", "codex:gpt-5.6-luna");
  const chat = engine.createChat("ordinary");
  engine.setPreferredEffort(chat.id, "low");
  const answer = await engine.send(chat.id, "hello");
  assert.equal(answer.messages.at(-1).route.model, old.model);
  assert.equal(answer.messages.at(-1).route.effort, "low");
});

test("cooldown reports the true cause and reset and clears when the quota resets", async (t) => {
  let now = 1_700_000_000_000;
  const first = route("codex", "gpt-6-luna", "a");
  let limited = true;
  const { engine, transport } = await fixture(
    t,
    [first],
    async () => {
      if (limited)
        throw Object.assign(new Error("fixture limit"), {
          code: "QUOTA_EXHAUSTED",
          resetSeconds: now / 1000 + 120,
        });
      return "ok";
    },
    () => now,
  );
  const chat = engine.createChat("cooldown");
  await assert.rejects(engine.send(chat.id, "hello"), /usage limit/);
  assert.deepEqual(await transport.routes(), []);
  assert.deepEqual(transport.cooldowns(), [
    {
      routeId: first.id,
      provider: "codex",
      model: first.model,
      account: "a",
      identity: "a",
      contextWindow: 100_000,
      resetAt: now + 120_000,
      estimated: false,
    },
  ]);
  // The limit pauses the chat's waiting messages (docs/design/message-queue.md): these are sent now, as ⌘Return does.
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
  const now_ = { now: true };
  await assert.rejects(
    engine.send(chat.id, "again", undefined, now_),
    /temporarily limited.*Resets at/,
  );
  await assert.rejects(
    engine.send(chat.id, "again", first.id, now_),
    /temporarily limited.*Resets at/,
  );
  now += 121_000;
  limited = false;
  assert.equal(
    (await engine.send(chat.id, "again", undefined, now_)).messages.at(-1).route.model,
    first.model,
  );
  assert.deepEqual(transport.cooldowns(), []);
});

test("cooling one account leaves its healthy sibling selectable and distinguishes an estimated retry", async (t) => {
  let now = 1_700_000_000_000;
  const limited = route("codex", "gpt-6-luna", "a");
  const healthy = route("codex", "gpt-6-luna", "b");
  const { transport } = await fixture(
    t,
    [limited, healthy],
    async ({ route: selected }) => {
      if (selected.id === limited.id)
        throw Object.assign(new Error("fixture limit"), { code: "QUOTA_EXHAUSTED" });
      return "ok";
    },
    () => now,
  );
  await transport.routes();
  await assert.rejects(
    transport.run({ route: limited, messages: [{ role: "user", content: "hello" }] }),
    /fixture limit/,
  );
  assert.deepEqual(
    (await transport.routes()).map((item) => item.id),
    [healthy.id],
  );
  assert.deepEqual(transport.cooldowns(), [
    {
      routeId: limited.id,
      provider: "codex",
      model: limited.model,
      account: "a",
      identity: "a",
      contextWindow: 100_000,
      resetAt: now + 300_000,
      estimated: true,
    },
  ]);
  now += 300_001;
  assert.deepEqual(transport.cooldowns(), []);
  assert.equal((await transport.routes()).length, 2);
});

test("Automatic defaults to a saved older model that supports the resolved effort", async (t) => {
  // The resolved effort is Medium, the default since 10 December 2026: only the saved older model offers it.
  const old = route("codex", "gpt-5.6-luna", "a", { efforts: ["medium"] });
  const latest = route("codex", "gpt-6-luna", "a", { efforts: ["high"] });
  const { engine } = await fixture(t, [old, latest], async () => "ok");
  engine.setSetting("automaticQuick", "codex:gpt-5.6-luna");
  const chat = engine.createChat("saved default");
  const answer = await engine.send(chat.id, "hello");
  assert.equal(answer.messages.at(-1).route.model, old.model);
  assert.equal(answer.messages.at(-1).route.effort, "medium");
});

test("Automatic retries an effort-compatible model before an incompatible account", async (t) => {
  const first = route("codex", "gpt-6-luna", "a", { efforts: ["low"] });
  const incompatible = route("codex", "gpt-6-luna", "b", { efforts: ["high"] });
  const alternative = route("codex", "gpt-6-astra", "c", { efforts: ["low"] });
  const attempts = [];
  const { engine } = await fixture(
    t,
    [first, incompatible, alternative],
    async ({ route: selected }) => {
      attempts.push([selected.id, selected.effort]);
      if (selected.id === first.id)
        throw Object.assign(new Error("limited"), { code: "QUOTA_EXHAUSTED" });
      return "ok";
    },
  );
  const chat = engine.createChat("retry effort");
  engine.setPreferredEffort(chat.id, "low");
  await engine.send(chat.id, "hello");
  assert.deepEqual(attempts, [
    [first.id, "low"],
    [alternative.id, "low"],
  ]);
});

test("a partial pinned discovery retains other cooled routes in the snapshot", async () => {
  const a = route("fixture-pin", "gemini-a", "a");
  const b = route("fixture-pin", "gemini-b", "b");
  const transport = createTransport({
    providers: [
      {
        ids: ["fixture-pin"],
        routesDependOnPin: true,
        routes: async ({ matchesPin }) => [a, b].filter((item) => !matchesPin || matchesPin(item)),
        run: async () => {
          throw Object.assign(new Error("limited"), { code: "QUOTA_EXHAUSTED" });
        },
      },
    ],
  });
  await transport.routes();
  await assert.rejects(
    transport.run({ route: a, messages: [{ role: "user", content: "hello" }] }),
    /limited/,
  );
  await transport.routes({ preferred: b.id });
  assert.equal(transport.cooldowns()[0]?.routeId, a.id);
});

test("a saved model alias retains its cooldown and reset time", async (t) => {
  const fable = route("claude", "fable", "a", { displayName: "Fable 5.2" });
  const { engine, transport } = await fixture(
    t,
    [fable],
    async () => {
      throw Object.assign(new Error("limited"), {
        code: "QUOTA_EXHAUSTED",
        resetSeconds: 1_700_000_120,
      });
    },
    () => 1_700_000_000_000,
  );
  const chat = engine.createChat("saved alias");
  const pin = "claude:claude-fable-5-2";
  await assert.rejects(engine.send(chat.id, "hello", pin), /limited/);
  // Sent now: the limit pauses what is typed (docs/design/message-queue.md).
  await assert.rejects(
    engine.send(chat.id, "again", pin, { now: true }),
    /temporarily limited.*Resets at/,
  );
  assert.equal(transport.cooldowns()[0]?.displayName, "Fable 5.2");
});

test("middle instructions and the active default agree between the router and engine", async (t) => {
  const old = route("codex", "gpt-5.6-luna", "a", { efforts: ["high"] });
  const quick = route("codex", "gpt-6-luna", "a", { efforts: ["medium"] });
  const reasoning = route("codex", "gpt-6-astra", "b", { efforts: ["medium"] });
  const text =
    "Review this change.\nAnalyze why the queue deadlocks when work is cancelled.\nReturn only findings.";
  const defaults = { quick: `codex:${old.model}`, reasoning: `codex:${reasoning.model}` };
  assert.equal(
    selectRoute({ routes: [quick, reasoning], savedRoutes: [old], defaults, chat: { text } }).route
      .model,
    reasoning.model,
  );
  assert.equal(
    selectRoute({
      routes: [quick],
      savedRoutes: [old],
      defaults: { reasoning: `codex:${old.model}` },
      chat: { text: "hello" },
    }).route.model,
    quick.model,
  );
  const { engine } = await fixture(t, [old, quick, reasoning], async () => "ok");
  engine.setSetting("automaticQuick", defaults.quick);
  engine.setSetting("automaticReasoning", defaults.reasoning);
  const chat = engine.createChat("classification");
  const answer = await engine.send(chat.id, text);
  assert.equal(answer.messages.at(-1).route.model, reasoning.model);
  assert.equal(answer.messages.at(-1).route.effort, "medium");
});

test("cooldowns survive failed and empty discovery and clear for the removed account only", async () => {
  let now = 1_700_000_000_000,
    discovery = "ok";
  const a = route("fixture", "gpt-6-luna", "a", {
    profileId: "profile-a",
    displayName: "Luna",
    legacyEfforts: { old: "low" },
  });
  const b = route("fixture", "gpt-6-luna", "b", { profileId: "profile-b" });
  const transport = createTransport({
    now: () => now,
    providers: [
      {
        ids: ["fixture"],
        routes: async () => {
          if (discovery === "fail") throw Error("temporary");
          return discovery === "empty" ? [] : [a, b];
        },
        run: async () => {
          throw Object.assign(Error("limited"), {
            code: "QUOTA_EXHAUSTED",
            resetSeconds: now / 1000 + 120,
          });
        },
      },
    ],
  });
  await transport.routes();
  await assert.rejects(transport.run({ route: a, messages: [] }), /limited/);
  await assert.rejects(transport.run({ route: b, messages: [] }), /limited/);
  for (const next of ["fail", "empty"]) {
    discovery = next;
    await transport.routes({ refresh: true });
    assert.deepEqual(
      transport
        .cooldowns()
        .map((item) => item.routeId)
        .sort(),
      [a.id, b.id].sort(),
    );
    assert.equal(transport.cooldowns().find((item) => item.routeId === a.id).displayName, "Luna");
  }
  transport.forgetAccount("fixture", "profile-a");
  assert.deepEqual(
    transport.cooldowns().map((item) => item.routeId),
    [b.id],
  );
  now += 120_001;
  assert.deepEqual(transport.cooldowns(), []);
});

test("implausible reset timestamps use a bounded estimated cooldown", async () => {
  const now = 1_700_000_000_000;
  const a = route("fixture", "gpt-6-luna", "a");
  const transport = createTransport({
    now: () => now,
    providers: [
      {
        ids: ["fixture"],
        routes: async () => [a],
        run: async () => {
          throw Object.assign(Error("limited"), {
            code: "QUOTA_EXHAUSTED",
            resetSeconds: 99999999999999,
          });
        },
      },
    ],
  });
  await transport.routes();
  await assert.rejects(transport.run({ route: a, messages: [] }), /limited/);
  assert.equal(transport.cooldowns()[0].resetAt, now + 300_000);
  assert.equal(transport.cooldowns()[0].estimated, true);
});

test("a saved older default retries its other account before switching models", async (t) => {
  const oldA = route("codex", "gpt-5.6-luna", "a", { efforts: ["medium"] });
  const oldB = route("codex", "gpt-5.6-luna", "b", { efforts: ["medium"] });
  const current = route("codex", "gpt-6-luna", "a", { efforts: ["high"] });
  const attempts = [];
  const { engine } = await fixture(t, [oldA, oldB, current], async ({ route: selected }) => {
    attempts.push(selected.id);
    if (selected.id === oldA.id)
      throw Object.assign(Error("limited"), { code: "QUOTA_EXHAUSTED", scope: oldA.model });
    return "ok";
  });
  engine.setSetting("automaticQuick", `codex:${oldA.model}`);
  const chat = engine.createChat("saved retry");
  await engine.send(chat.id, "hello");
  assert.deepEqual(attempts, [oldA.id, oldB.id]);
});

test("a late quota response cannot restore a removed account’s cooldown or quota history", async () => {
  const a = route("fixture", "gpt-6-luna", "a", { profileId: "profile-a" });
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  const transport = createTransport({
    providers: [
      {
        ids: ["fixture"],
        reportsQuota: true,
        routes: async () => [a],
        run: async ({ onQuota }) => {
          entered.resolve();
          await response.promise;
          onQuota({ usedPercent: 100 });
          throw Object.assign(Error("limited"), { code: "QUOTA_EXHAUSTED" });
        },
      },
    ],
  });
  await transport.routes();
  const turn = transport.run({ route: a, messages: [] });
  await entered.promise;
  transport.forgetAccount("fixture", "profile-a");
  response.resolve();
  await assert.rejects(turn, /limited/);
  assert.deepEqual(transport.cooldowns(), []);
  assert.equal(transport.quotaFor(a), undefined);
});

test("repeated route invalidation never advertises an account signed out during discovery", async () => {
  const a = route("fixture", "gpt-6-luna", "a", { profileId: "profile-a" });
  const b = route("fixture", "gpt-6-luna", "b", { profileId: "profile-b" });
  const waits = Array.from({ length: 3 }, () => ({
    start: Promise.withResolvers(),
    finish: Promise.withResolvers(),
  }));
  let calls = 0;
  const transport = createTransport({
    providers: [
      {
        ids: ["fixture"],
        async routes() {
          const gate = waits[calls++];
          gate.start.resolve();
          await gate.finish.promise;
          return [a, b];
        },
        run: async () => "ok",
      },
    ],
  });
  const discovery = transport.routes({ preferred: "fixture:gpt-6-luna" });
  for (const gate of waits.slice(0, 2)) {
    await gate.start.promise;
    transport.invalidateRoutes();
    gate.finish.resolve();
  }
  await waits[2].start.promise;
  transport.forgetAccount("fixture", "profile-a");
  waits[2].finish.resolve();
  assert.deepEqual(await discovery, [b]);
});

test("Automatic can use the available older release while a newer one is cooling down", async (t) => {
  const latest = route("codex", "gpt-6-luna", "a", { efforts: ["medium"] });
  const older = route("codex", "gpt-5.6-luna", "a", { efforts: ["medium"] });
  const attempts = [];
  const { engine } = await fixture(t, [older, latest], async ({ route: selected }) => {
    attempts.push(selected.id);
    if (selected.id === latest.id)
      throw Object.assign(new Error("fixture limit"), {
        code: "QUOTA_EXHAUSTED",
        scope: latest.model,
      });
    return "ok";
  });
  const chat = engine.createChat("older available release");
  for (const text of ["hello", "hello again"]) {
    assert.equal((await engine.send(chat.id, text)).messages.at(-1).route.model, older.model);
  }
  assert.deepEqual(attempts, [latest.id, older.id, older.id]);
});

// Automatic reads the chat, not only the latest message (model-catalog.ts, explainTask).
const quickRoute = route("codex", "gpt-6-luna", "a");
const reasoningRoute = route("codex", "gpt-6.2-astra", "a");
const user = (content, extra = {}) => ({ role: "user", content, status: "complete", ...extra });
const reply = (modelRequests = 1, status = "complete") => ({
  role: "assistant",
  content: "Done.",
  status,
  metrics: { modelRequests },
});
const pickFor = (messages) =>
  selectRoute({ routes: [quickRoute, reasoningRoute], chat: { messages } });

test("Automatic keeps multi-step work and its follow-ups on the reasoning class", () => {
  // A go-ahead after a reply that took many model requests carries that work on.
  // Eight model requests make a multi-step task; seven do not.
  assert.equal(
    pickFor([user("set up the site"), reply(7), user("rename the header file now")]).route.model,
    quickRoute.model,
  );
  assert.equal(
    pickFor([user("set up the site"), reply(8), user("rename the header file now")]).route.model,
    reasoningRoute.model,
  );
  let pick = pickFor([user("set up the site"), reply(12), user("yes, of course")]);
  assert.equal(pick.route.model, reasoningRoute.model);
  assert.match(pick.reason, /^Continues a multi-step task; /);
  // A follow-up takes the class of the request it continues, through a few go-aheads.
  pick = pickFor([
    user("Plan the database migration"),
    reply(2),
    user("ok"),
    reply(1),
    user("do it"),
  ]);
  assert.equal(pick.route.model, reasoningRoute.model);
  assert.match(pick.reason, /^Continues the earlier request; /);
  // A follow-up inherits the request's class, not the step-up its reply got.
  assert.equal(
    pickFor([
      user("set up the site"),
      reply(12),
      user("rename the header file now"),
      reply(1),
      user("ok"),
    ]).route.model,
    quickRoute.model,
  );
  // Only a go-ahead or three words or fewer carry on; a longer new request has its own class.
  assert.equal(
    pickFor([user("Plan the migration"), reply(2), user("what time is it")]).route.model,
    quickRoute.model,
  );
  // A follow-up of a quick request stays quick, and so does a new request after short work.
  assert.equal(pickFor([user("hello"), reply(1), user("do it")]).route.model, quickRoute.model);
  assert.equal(
    pickFor([user("Plan the migration"), reply(2), user("what is the capital of France today?")])
      .route.model,
    quickRoute.model,
  );
  // Translate and summarize still ask for a quick model, even inside multi-step work.
  assert.equal(
    pickFor([user("set up the site"), reply(12), user("translate the header into Turkish")]).route
      .model,
    quickRoute.model,
  );
  // A chat with no history reads as before.
  assert.equal(pickFor([user("hello")]).route.model, quickRoute.model);
  assert.equal(pickFor([user("hello")]).reason, "Selected a faster model for this request.");
});

test("Automatic steps up after frustration for three messages, and after a failed reply", () => {
  let pick = pickFor([user("make the header blue"), reply(), user("I still see the old layout")]);
  assert.equal(pick.route.model, reasoningRoute.model);
  assert.match(pick.reason, /^Stepped up after your correction; /);
  assert.equal(
    pickFor([user("hello"), reply(), user("just fucking do it")]).route.model,
    reasoningRoute.model,
  );
  assert.equal(
    pickFor([user("hello"), reply(), user("yanlış, tekrar")]).route.model,
    reasoningRoute.model,
  );
  assert.equal(
    pickFor([user("hello"), reply(), user("اشتباه است")]).route.model,
    reasoningRoute.model,
  );
  // Contractions are the commonest corrections, and quotes around them are not quotes.
  assert.equal(
    pickFor([user("hello"), reply(), user("it doesn't work and I don't like it")]).route.model,
    reasoningRoute.model,
  );
  // A first message has no reply to correct.
  assert.equal(pickFor([user("What's wrong with this function?")]).route.model, quickRoute.model);
  assert.equal(pickFor([user("Are you sure 0.1+0.2 isn't 0.3?")]).route.model, quickRoute.model);
  // It stays while the user only carries on, through agents' reports, and a new request ends it.
  const after = [
    user("hello"),
    reply(),
    user("that's wrong"),
    reply(),
    user("ok"),
    reply(),
    user("thanks"),
  ];
  assert.equal(pickFor(after).route.model, reasoningRoute.model);
  const report = user("Agent finished the build.", { sender: "agent" });
  assert.equal(
    pickFor([...after, reply(), report, reply(), report]).route.model,
    reasoningRoute.model,
  );
  assert.equal(
    pickFor([...after, reply(), user("now write the release notes for version two")]).route.model,
    quickRoute.model,
  );
  // Single-quoted words are quotes; a typed answer on a question card is the user's.
  assert.equal(
    pickFor([user("hello"), reply(), user("Rename 'wrong' to 'invalid'")]).route.model,
    quickRoute.model,
  );
  assert.equal(
    pickFor([user("hello"), reply(), user("Rename ‘wrong’ to ‘invalid’")]).route.model,
    quickRoute.model,
  );
  assert.equal(
    pickFor([
      user("hello"),
      reply(),
      user("no, that is wrong, I said blue", { decisionAnswer: {} }),
    ]).route.model,
    reasoningRoute.model,
  );
  // An option clicked on a question card is the model's words, not the user's.
  assert.equal(
    pickFor([
      user("hello"),
      reply(),
      user("Fix the wrong one", { decisionAnswer: { picked: true } }),
    ]).route.model,
    quickRoute.model,
  );
  // Quoted words and an agent's report are not the user's frustration.
  assert.equal(
    pickFor([user("hello"), reply(), user('Rename "wrong" to "invalid"')]).route.model,
    quickRoute.model,
  );
  assert.equal(
    pickFor([user("hello"), reply(), user("The build is fucking broken", { sender: "agent" })])
      .route.model,
    quickRoute.model,
  );
  // After a failed reply, the next one goes to the reasoning class.
  pick = pickFor([user("hello"), reply(1, "error"), user("try again")]);
  assert.equal(pick.route.model, reasoningRoute.model);
  assert.match(pick.reason, /^Stepped up after the last reply failed; /);
  // A class the chat was given still decides.
  assert.equal(
    selectRoute({
      routes: [quickRoute, reasoningRoute],
      chat: { messages: [user("that's wrong")] },
      taskClass: "quick",
    }).route.model,
    quickRoute.model,
  );
});

test("an Automatic turn after a failed reply and after a correction runs on the reasoning model", async (t) => {
  let calls = 0;
  const { engine } = await fixture(t, [quickRoute, reasoningRoute], async () => {
    if (++calls === 1) throw new Error("fixture failure");
    return "fixture answer";
  });
  const chat = engine.createChat("steps up");
  await assert.rejects(engine.send(chat.id, "hello"), /fixture failure/);
  let last = (await engine.send(chat.id, "try again", undefined, { now: true })).messages.at(-1);
  assert.equal(last.route.model, reasoningRoute.model);
  assert.match(last.routeReason, /^Stepped up after the last reply failed; /);
  // The failed reply is behind it now; a plain message after a good one is quick again.
  last = (await engine.send(chat.id, "thanks")).messages.at(-1);
  assert.equal(last.route.model, quickRoute.model);
  last = (await engine.send(chat.id, "that's not what I asked")).messages.at(-1);
  assert.equal(last.route.model, reasoningRoute.model);
  assert.match(last.routeReason, /^Stepped up after your correction; /);
});
