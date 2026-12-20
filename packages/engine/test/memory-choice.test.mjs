import test from "node:test";
import assert from "node:assert/strict";
import { fixture, runAgent, call } from "./memory-fixture.mjs";
import { createLearnedMemoryV4 } from "../../plugins/memory/src/memory.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";

// Settings > Plugins > Memory: the saved `memory` choice applies from the next turn, a turn keeps the memory it started with, and
// the launch switch wins over the saved choice.

test("a saved memory applies from the next turn; None offers no memory_write and recalls nothing", async (t) => {
  const f = await fixture(t, { memory: createLearnedMemoryV4 });
  const seen = [];
  const look = async (tools) => {
    seen.push(tools.definitions.map((d) => d.name));
  };
  const turn = async (text) => {
    const { chat, request } = await f.turn(text, look);
    const metrics = f.engine.getChat(chat.id).messages.at(-1).metrics;
    return {
      memory: metrics.memory,
      write: seen.at(-1).includes("memory_write"),
      recalled: JSON.stringify(request).includes("Answer in plain sentences"),
    };
  };
  assert.deepEqual(f.engine.memoryStatus().value, "learned@4");
  const on = await turn("Write in plain sentences, please.");
  assert.equal(on.memory, "learned@4");
  assert.equal(on.write, true);
  // The shared memory about plain sentences is recalled under a Learned memory, so its absence under None means something.
  assert.equal(on.recalled, true);
  f.engine.setSetting("memory", "none@1");
  assert.deepEqual(await turn("Write in plain sentences, again."), {
    memory: "none@1",
    write: false,
    recalled: false,
  });
  f.engine.setSetting("memory", "learned@2");
  const back = await turn("Write in plain sentences, once more.");
  assert.equal(back.memory, "learned@2");
  assert.equal(back.write, true);
  assert.equal(back.recalled, on.recalled);
  // Choosing the default again is the same instance, not a second one.
  f.engine.setSetting("memory", "learned@4");
  assert.equal(f.engine.memory, f.engine.defaultMemory);
  assert.throws(() => f.engine.setSetting("memory", "learned@9"), /Unknown memory/);
});

test("a memory_write after a switch mid-turn is the turn's memory's, and so is its reflection", async (t) => {
  const f = await fixture(t);
  f.engine.setSetting("learnFromWork", true);
  // A chat turn: switching to None while it runs leaves its memory_write working.
  const { results, chat } = await f.turn(
    "Remember that the docs build needs Node 26.",
    async (tools, out) => {
      f.engine.setSetting("memory", "none@1");
      out.push(
        await call(tools, "memory_write", "w1", {
          op: "add",
          text: "The docs build needs Node 26.",
          reason: "The user said so.",
        }),
      );
    },
  );
  assert.equal(results[0].isError, false, results[0].content);
  assert.equal(f.engine.getChat(chat.id).messages.at(-1).metrics.memory, "learned@1");
  assert.equal(f.engine.memoryTag, "none@1");

  // An agent turn: its reflection is queued under the memory it started with.
  f.engine.setSetting("memory", "learned@1");
  const text = "Check the docs link list.";
  const original = f.engine.transport.run;
  f.engine.transport.run = async (input) => {
    const last = input.messages.findLast((m) => m.role === "user")?.content ?? "";
    if (input.purpose === "reflection") return JSON.stringify({ verdicts: [], ops: [] });
    if (!last.includes(text)) return original(input);
    await call(input.tools, "bash", "b1", { command: "echo ok" });
    f.engine.setSetting("memory", "learned@2");
    return "Checked.\nEvidence: ok\nOutcome: completed";
  };
  const agent = await runAgent(f.engine, text, { brief: "Check the links.", acceptance: "Done." });
  assert.equal(f.engine.getChat(agent.chat.id).messages.at(-1).metrics.memory, "learned@1");
  const row = f.engine.db
    .prepare("SELECT memory FROM reflections WHERE turn_id=?")
    .get(agent.turnId);
  assert.equal(row?.memory, "learned@1");
  // It waits while another memory is chosen, and runs when its own is chosen again.
  await f.engine.whenIdle();
  const pending = () =>
    f.engine.db
      .prepare("SELECT state, attempts FROM reflections WHERE turn_id=?")
      .get(agent.turnId);
  assert.deepEqual({ ...pending() }, { state: "pending", attempts: 0 });
  f.engine.setSetting("memory", "learned@1");
  await f.engine.whenIdle();
  assert.notEqual(pending().state, "pending");
  assert.equal(pending().attempts, 1);
});

test("the launch switch wins over the saved choice, which then can't be changed; an unknown saved one is reported", async (t) => {
  const f = await fixture(t, { memoryOverride: "none@1" });
  const status = f.engine.memoryStatus();
  assert.equal(status.value, "none@1");
  assert.equal(status.override, "none@1");
  assert.deepEqual(status.available, [
    "learned@1",
    "learned@2",
    "learned@3",
    "learned@4",
    "none@1",
  ]);
  assert.throws(() => f.engine.setSetting("memory", "learned@1"), /fixed for this launch/);
  f.engine.db.prepare("INSERT INTO settings(key,value) VALUES('memory','\"learned@9\"')").run();
  assert.equal(f.engine.memoryStatus().unknownSaved, "learned@9");
  assert.throws(
    () =>
      new FixtureChatEngine({
        dbPath: ":memory:",
        routes: [],
        transport: { run: async () => "" },
        memoryOverride: "other@1",
      }),
    /Unknown memory/,
  );
});
