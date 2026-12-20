import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import {
  createLearnedMemory,
  createNoMemory,
  memorySystems,
} from "../../plugins/memory/src/memory.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";
import { runAgent, scriptFor } from "./memory-fixture.mjs";

// The memory system is swappable (ChatEngineOptions.memory): another implementation, or a new version of the default,
// is used for everything memory does, and each reply records which one ran.
const route = {
  id: "one",
  provider: "test",
  account: "A",
  model: "model",
  efforts: ["high", "low"],
};
const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });

async function fixture(t, memory) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-memory-plug-")));
  const home = path.join(dir, "home");
  await fs.mkdir(path.join(home, ".agents", "memories"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".agents", "memories", "style.md"),
    "Answer in plain sentences, not bullet fragments.\n",
  );
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  const scripts = new Map(),
    requests = [];
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    ...(memory ? { memory } : {}),
    transport: {
      run: async (input) => {
        requests.push(input);
        if (input.purpose === "reflection") return JSON.stringify({ verdicts: [], ops: [] });
        return (await scriptFor(scripts, input.messages)?.(input.tools)) ?? "ok";
      },
    },
  });
  t.after(async () => {
    await engine.shutdown();
    await engine.whenIdle();
    engine.close();
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  engine.setSetting("learnFromWork", true);
  engine.setSetting("useLessons", true);
  return { engine, scripts, requests };
}

test("a swapped-in memory supplies recall, lessons and memory_write, and its version is recorded", async (t) => {
  const calls = [];
  const spy = (env) => {
    const base = createLearnedMemory(env);
    return {
      ...base,
      id: "spy",
      version: 3,
      recall: (memories) => {
        calls.push("recall");
        return memories.filter((m) => m.name === "style").map((m) => ({ ...m, score: 1 }));
      },
      selectLessons: () => {
        calls.push("lessons");
        return [
          {
            id: "l1",
            name: "spy-lesson",
            rev: 2,
            text: "Spy lesson: check links.",
            helpful: 0,
            harmful: 0,
            explore: true,
          },
        ];
      },
      write: (request, ctx) => {
        calls.push(`write:${request.op}`);
        return { content: ctx.receipt("Spy saved it.") };
      },
    };
  };
  const f = await fixture(t, spy);
  const chat = f.engine.createChat("Chat");
  let written;
  f.scripts.set("Deploy the docs site.", async (tools) => {
    written = await call(tools, "memory_write", "w1", {
      op: "add",
      text: "Something.",
      reason: "Asked.",
    });
    return "done";
  });
  await f.engine.send(chat.id, "Deploy the docs site.", route.id);
  const sent = JSON.stringify(f.requests[0].messages);
  assert.match(sent, /Spy lesson: check links\./);
  assert.match(sent, /Answer in plain sentences/);
  assert.equal(written.content, "Spy saved it.");
  assert.deepEqual(new Set(calls), new Set(["recall", "lessons", "write:add"]));
  assert.equal(f.engine.getChat(chat.id).messages.at(-1).metrics.memory, "spy@3");
});

test("with no memory, nothing is recalled, written or learned", async (t) => {
  const f = await fixture(t, () => createNoMemory());
  const results = [];
  const save = async (tools) => {
    results.push(
      await call(tools, "memory_write", "w1", {
        op: "add",
        text: "The docs build needs Node 26.",
        reason: "Asked.",
      }),
    );
    return "Done.\nEvidence: deployed\nOutcome: completed";
  };
  f.scripts.set("Deploy now.", save);
  const chat = f.engine.createChat("Chat");
  await f.engine.send(chat.id, "Deploy now.", route.id);
  f.scripts.set("Go.", save);
  const agent = await runAgent(f.engine, "Go.", { brief: "Deploy the docs site." });
  await f.engine.whenIdle();
  assert.equal(results.length, 2);
  for (const written of results) {
    assert.equal(written.isError, true);
    // memory_write is not offered at all; a call anyway is refused without reaching the memory.
    assert.match(written.content, /unavailable/);
  }
  for (const id of [chat.id, agent.chat.id])
    assert.equal(
      f.engine.getChat(id).messages.findLast((m) => m.role === "assistant").metrics.memory,
      "none@1",
    );
  assert.equal(f.engine.db.prepare("SELECT count(*) AS n FROM learned_items").get().n, 0);
  assert.equal(f.engine.db.prepare("SELECT count(*) AS n FROM reflections").get().n, 0);
});

test("memory implementations are available by name", () => {
  assert.deepEqual(Object.keys(memorySystems).sort(), [
    "learned",
    "learned-v2",
    "learned-v3",
    "learned-v4",
    "none",
  ]);
  assert.equal(memorySystems.none().id, "none");
});
