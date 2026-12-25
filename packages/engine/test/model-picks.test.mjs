import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PICK_AGAIN } from "../../plugin-api/src/models.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";

// Saved model picks: a source name can be a plugin ID (`publisher/name`), and picks whose plugin was replaced are asked for again.
const source = "vendor.io/model-2";
const routes = [
  { id: `${source}:hash:large`, provider: source, model: "large" },
  { id: "other:large", provider: "other", model: "large" },
];

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "jai-model-picks-"));
  const toolRegistry = createMacTools({ workspaceRoot: dir });
  const options = {
    dbPath: join(dir, "db.sqlite"),
    routes,
    retriever: null,
    toolRegistry,
    transport: { run: async () => "Done." },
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
