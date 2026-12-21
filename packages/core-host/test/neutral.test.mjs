import assert from "node:assert/strict";
import test from "node:test";
import { createEngine, bindCore } from "../src/index.ts";

test("a host can create and bind Core without the bundled plugin composition", async (t) => {
  const engine = createEngine({ dbPath: ":memory:", transport: { run: async () => "fixture" } });
  t.after(async () => {
    await engine.whenIdle();
    engine.close();
  });
  const changes = [];
  const { chat, snapshot } = bindCore(engine, (event) => changes.push(event));
  for (const slot of [
    "contextStatus",
    "memoryStatus",
    "routerStatus",
    "skillsStatus",
    "loggerStatus",
    "instructionsStatus",
  ])
    assert.equal(engine[slot]().value, "none@1", slot);
  const created = await chat.createChat("Neutral Core");
  assert.equal((await chat.getChat(created.id)).title, "Neutral Core");
  assert.equal(snapshot([created.id]).chats[0].id, created.id);
  assert.ok(changes.length);
});
