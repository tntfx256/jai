import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PICK_AGAIN } from "../../plugin-api/src/models.ts";
import { validateSendArgs } from "../src/ipc-args.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";

// Saved model picks: a source name can be a plugin ID (`publisher/name`), and picks whose plugin was replaced are asked for again.
const source = "vendor.io/model-2";
const routes = [
  { id: `${source}:hash:large`, provider: source, model: "large" },
  { id: "other:large", provider: "other", model: "large" },
];

function setup(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-model-picks-"));
  const toolRegistry = createMacTools({ workspaceRoot: dir });
  const options = {
    dbPath: join(dir, "db.sqlite"),
    routes,
    retriever: null,
    toolRegistry,
    transport: { run: async () => "Done." },
    ...extra,
  };
  const engine = new FixtureChatEngine(options);
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    await toolRegistry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return engine;
}

test("a model setting takes a plugin ID as a source name, and nothing else looser", (t) => {
  const engine = setup(t);
  for (const key of ["compactionModel", "automaticQuick", "automaticReasoning"])
    for (const value of [`${source}:large`, "codex:gpt-5.5", "open-router:a/b:free"]) {
      engine.setSetting(key, value);
      assert.equal(engine.getSettings()[key], value);
    }
  for (const value of ["automatic", "a b:x", "a/b/c:x", "Codex:x", "codex:", ":x", "codex:a b"])
    assert.throws(() => engine.setSetting("compactionModel", value), /Invalid setting/, value);
});

test("the picks of a replaced source are asked for again everywhere, and only those", async (t) => {
  const engine = setup(t);
  const picked = engine.createChat().id;
  engine.setPreferredRoute(picked, `${source}:large`);
  const long = engine.createChat().id;
  engine.setPreferredRoute(long, `${source}:hash:large`);
  const kept = engine.createChat().id;
  engine.setPreferredRoute(kept, "other:large");
  const automatic = engine.createChat().id;
  const schedule = engine.schedules.create({
    name: "Brief",
    task: "Summarise.",
    route: `${source}:large`,
    trigger: { kind: "time", cron: "0 9 * * *" },
  });
  engine.db
    .prepare(
      "INSERT INTO schedule_proposals(id,chat_id,tool_call_id,decision_id,action,schedule_id,payload,state,created_at) VALUES('card',?,NULL,'question','create',NULL,?,'asking','now')",
    )
    .run(picked, JSON.stringify({ name: "Card", route: `${source}:large` }));
  engine.setSetting("compactionModel", `${source}:large`);
  engine.setSetting("automaticQuick", "other:large");
  const events = [];
  engine.on("change", (event) => events.push(event));
  engine.on("settings", () => events.push({ type: "settings" }));

  const read = () => ({
    chats: [picked, long, kept, automatic].map((id) => engine.getChat(id).preferredRoute),
    schedule: engine.schedules.get(schedule.id).schedule.route,
    card: JSON.parse(
      engine.db.prepare("SELECT payload FROM schedule_proposals WHERE id='card'").get().payload,
    ),
    compaction: engine.getSettings().compactionModel,
    quick: engine.getSettings().automaticQuick,
  });
  const announce = engine.markPicksAgain([source]);
  assert.deepEqual(events, [], "the window is told after the change is kept");
  announce();
  assert.deepEqual(read(), {
    chats: [PICK_AGAIN, PICK_AGAIN, "other:large", "automatic"],
    schedule: PICK_AGAIN,
    card: { name: "Card", route: PICK_AGAIN },
    compaction: PICK_AGAIN,
    quick: "other:large",
  });
  assert.deepEqual(
    events.filter((event) => event.type === "preferredRoute").map((event) => event.chatId),
    [picked, long],
  );
  assert.ok(events.some((event) => event.type === "settings"));

  events.length = 0;
  const before = read();
  engine.markPicksAgain([source])();
  assert.deepEqual(read(), before);
  assert.deepEqual(events, []);

  // A message on such a chat says why, and a new pick answers.
  const send = (id) => engine.send(id, "Hello", engine.getChat(id).preferredRoute);
  await assert.rejects(send(picked), /^Error: Choose a model again\./);
  engine.setPreferredRoute(picked, "other:large");
  assert.equal((await send(picked)).messages.at(-1).content, "Done.");
});

const PICK_TEXT = /Choose a model again\./;
const until = async (fn) => {
  const end = Date.now() + 3000;
  while (!fn()) {
    if (Date.now() > end) throw new Error("Timed out");
    await delay(5);
  }
};

test("a caller's older pick does not run: the new pick has to be saved first", async (t) => {
  let ran = 0;
  const engine = setup(t, { transport: { run: async () => ((ran += 1), "Done.") } });
  const chat = engine.createChat().id;
  engine.setPreferredRoute(chat, `${source}:large`);
  engine.markPicksAgain([source])();
  for (const older of [`${source}:large`, "automatic", "other:large", undefined])
    await assert.rejects(engine.send(chat, "Hello", older), PICK_TEXT, String(older));
  assert.equal(ran, 0);
  // The new plugin has the same source name, so picking it again must work too, in the same run of the app.
  for (const next of ["other:large", `${source}:large`]) {
    engine.setPreferredRoute(chat, next);
    assert.equal((await engine.send(chat, "Hello", next)).messages.at(-1).content, "Done.");
  }
});

// Two accounts of one model: a limit on the first would move the reply to the second.
const accounts = [
  { id: `${source}:one:large`, provider: source, model: "large", identity: "one" },
  { id: `${source}:two:large`, provider: source, model: "large", identity: "two" },
  { id: "other:large", provider: "other", model: "large" },
];
for (const pickedMeanwhile of [false, true])
  test(`a running reply does not retry on a replaced source${pickedMeanwhile ? ", also after another model was picked" : ""}`, async (t) => {
    const ran = [];
    let engine;
    let chat;
    engine = setup(t, {
      routes: accounts,
      transport: {
        isQuotaError: (error) => error.code === "QUOTA_EXHAUSTED",
        async run({ route }) {
          ran.push(route.id);
          if (ran.length > 1) return "Done.";
          engine.markPicksAgain([source])();
          if (pickedMeanwhile) engine.setPreferredRoute(chat, "other:large");
          throw Object.assign(new Error("limit"), { code: "QUOTA_EXHAUSTED" });
        },
      },
    });
    chat = engine.createChat().id;
    engine.setPreferredRoute(chat, `${source}:large`);
    await assert.rejects(engine.send(chat, "Hello", `${source}:large`), PICK_TEXT);
    assert.equal(ran.length, 1);
  });

test("a message that waited for a replaced model goes once another is picked", async (t) => {
  const ran = [];
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const engine = setup(t, {
    transport: {
      async run({ route }) {
        ran.push(route.provider);
        if (ran.length === 1) await held;
        return "Done.";
      },
    },
  });
  const chat = engine.createChat().id;
  engine.setPreferredRoute(chat, `${source}:large`);
  const first = engine.send(chat, "One", `${source}:large`);
  await until(() => ran.length === 1);
  assert.equal((await engine.send(chat, "Two", `${source}:large`)).queued, true);
  engine.markPicksAgain([source])();
  release();
  await first;
  await engine.whenIdle();
  assert.deepEqual(ran, [source]);
  assert.match(engine.getChat(chat).messages.at(-1).error, PICK_TEXT);
  engine.setPreferredRoute(chat, "other:large");
  engine.resumeQueue(chat);
  await until(() => ran.length === 2);
  await engine.whenIdle();
  assert.equal(ran[1], "other");
});

test("a schedule asks for a new pick also where background work may not use a plan", async (t) => {
  const engine = setup(t, { restrictBackgroundPlanUsage: true });
  const schedule = engine.schedules.create({
    name: "Brief",
    task: "Summarise.",
    route: `${source}:large`,
    trigger: { kind: "time", cron: "0 9 * * *" },
  });
  engine.markPicksAgain([source])();
  engine.schedules.runNow(schedule.id);
  const run = () => engine.schedules.get(schedule.id).runs[0];
  await until(() => run()?.state === "failed");
  assert.match(run().reason, PICK_TEXT);
});

test("the longest source name and model ID fit a send and a setting", (t) => {
  const engine = setup(t);
  const name = `${"p".repeat(64)}/${"n".repeat(64)}`;
  const model = "m".repeat(256);
  for (const address of [`${name}:${model}`, `${name}:${"a".repeat(64)}:${model}`])
    assert.equal(validateSendArgs("chat", "Hello", address).preferred, address);
  assert.throws(() => validateSendArgs("chat", "Hello", "x".repeat(513)), /Invalid preferred/);
  engine.setSetting("compactionModel", `${name}:${model}`);
  assert.equal(engine.getSettings().compactionModel, `${name}:${model}`);
  assert.throws(() => engine.setSetting("compactionModel", `${name}:${model}x`), /Invalid/);
});
