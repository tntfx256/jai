import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createLearnedMemory, createNoMemory } from "../../plugins/memory/src/memory.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";
import { PERSONAL_STORE } from "../../plugins/memory/src/learned-store.ts";
import { runAgent, scriptFor } from "./memory-fixture.mjs";

// Review of #917: a swapped memory is exercised end to end, keeps its own work and data, and is recorded faithfully.
const route = {
  id: "one",
  provider: "test",
  account: "A",
  model: "model",
  efforts: ["high", "low"],
};
const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });
const completed = "Done.\nEvidence: #1 ran\nOutcome: completed";

async function fixture(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-memory-review-")));
  const home = path.join(dir, "home");
  await fs.mkdir(path.join(home, ".agents", "memories"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".agents", "memories", "style.md"),
    "Answer in plain sentences, not bullet fragments.\n",
  );
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  const f = { dir, scripts: new Map(), requests: [], reflections: [], engines: [] };
  f.open = (memory) => {
    const engine = new FixtureChatEngine({
      dbPath: path.join(dir, "chats.sqlite"),
      routes: [route],
      retriever: null,
      toolRegistry: registry,
      workspaceKnowledge: createWorkspaceKnowledge({ home }),
      ...(memory ? { memory } : {}),
      transport: {
        run: async (input) => {
          f.requests.push(input);
          if (input.purpose === "reflection") {
            const next = f.reflections.shift() ?? JSON.stringify({ verdicts: [], ops: [] });
            return typeof next === "function" ? next(input) : next;
          }
          const script = scriptFor(f.scripts, input.messages);
          if (script === "throw") throw new Error("provider failed");
          return (await script?.(input.tools)) ?? "ok";
        },
      },
    });
    engine.setSetting("learnFromWork", true);
    engine.setSetting("useLessons", true);
    f.engines.push(engine);
    return engine;
  };
  f.close = async (engine) => {
    await engine.shutdown();
    await engine.whenIdle();
    engine.close();
  };
  t.after(async () => {
    for (const e of f.engines) if (!e.closed) await f.close(e);
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  f.engine = f.open();
  f.storeId = PERSONAL_STORE;
  f.agent = async (engine, text, reply = completed, { afterCall } = {}) => {
    f.scripts.set(text, async (tools) => {
      await call(tools, "bash", "b", { command: "true" });
      afterCall?.();
      return reply;
    });
    return runAgent(engine, text, { brief: "Deploy the docs site." });
  };
  return f;
}
const offered = (request) =>
  (request.tools?.definitions ?? []).map((d) => d.name ?? d.function?.name);

test("with no memory: no reflection call, no memory_write, and no hand-written memory reaches the model", async (t) => {
  const f = await fixture(t);
  const engine = f.open(() => createNoMemory());
  await f.agent(engine, "Deploy now.");
  await engine.whenIdle();
  const replies = f.requests.filter((r) => r.purpose !== "reflection");
  assert.equal(f.requests.filter((r) => r.purpose === "reflection").length, 0);
  assert.ok(!offered(replies[0]).includes("memory_write"), String(offered(replies[0])));
  assert.ok(!offered(replies[0]).includes("memory_read"));
  assert.doesNotMatch(JSON.stringify(replies[0].messages), /plain sentences/);
  assert.equal(engine.db.prepare("SELECT count(*) AS n FROM reflections").get().n, 0);
});

test("a pending reflection waits for the memory that owns it, and verifyTurn refuses another memory", async (t) => {
  const f = await fixture(t);
  f.reflections.push(() => {
    throw new Error("429");
  });
  const { turnId } = await f.agent(f.engine, "Deploy now.");
  await f.engine.whenIdle();
  await f.close(f.engine);
  const none = f.open(() => createNoMemory());
  await new Promise((r) => setTimeout(r, 30));
  await none.whenIdle();
  assert.equal(f.requests.filter((r) => r.purpose === "reflection").length, 1);
  assert.deepEqual(
    { ...none.db.prepare("SELECT state, memory FROM reflections WHERE turn_id=?").get(turnId) },
    { state: "pending", memory: "learned@1" },
  );
  assert.throws(() => none.verifyTurn(turnId, "failed"), /learned@1/);
  await f.close(none);
  const back = f.open();
  await new Promise((r) => setTimeout(r, 30));
  await back.whenIdle();
  assert.equal(
    back.db.prepare("SELECT state FROM reflections WHERE turn_id=?").get(turnId).state,
    "applied",
  );
});

test("memory_write runs in one transaction with its receipt: a failing second step leaves nothing behind", async (t) => {
  const f = await fixture(t);
  const engine = f.open((env) => {
    const base = createLearnedMemory(env);
    return {
      ...base,
      id: "half",
      write: () => {
        env.db.prepare("INSERT INTO learned_meta(key,value) VALUES('half','written')").run();
        throw new Error("second step failed");
      },
    };
  });
  const chat = engine.createChat("Chat");
  let result;
  f.scripts.set("Save it.", async (tools) => {
    result = await call(tools, "memory_write", "w", {
      op: "add",
      text: "A fact.",
      reason: "Asked.",
    });
    return "ok";
  });
  await engine.send(chat.id, "Save it.", route.id);
  assert.equal(result.isError, true);
  assert.equal(
    engine.db.prepare("SELECT count(*) AS n FROM learned_meta WHERE key='half'").get().n,
    0,
  );
});

test("an async Memory receipt stays uncommitted while its write is pending and is discarded on failure", async (t) => {
  const f = await fixture(t);
  let receiptCalled, releaseWrite;
  const called = new Promise((resolve) => (receiptCalled = resolve));
  const gate = new Promise((resolve) => (releaseWrite = resolve));
  const engine = f.open((env) => ({
    ...createLearnedMemory(env),
    id: "async-receipt",
    async write(_request, ctx) {
      await Promise.resolve();
      ctx.receipt("premature receipt");
      receiptCalled();
      await gate;
      throw Error("write failed");
    },
  }));
  const chat = engine.createChat("Chat");
  let result;
  f.scripts.set("Save it.", async (tools) => {
    result = await call(tools, "memory_write", "w", {
      op: "add",
      text: "A fact.",
      reason: "Asked.",
    });
    return "ok";
  });
  const sent = engine.send(chat.id, "Save it.", route.id);
  await called;
  try {
    const row = engine.db.prepare("SELECT status,result FROM tool_calls WHERE call_id='w'").get();
    assert.notEqual(row.status, "complete");
    assert.notEqual(row.result, "premature receipt");
  } finally {
    releaseWrite();
  }
  await sent;
  assert.equal(result.isError, true);
  assert.notEqual(
    engine.db.prepare("SELECT result FROM tool_calls WHERE call_id='w'").get().result,
    "premature receipt",
  );
});

test("only the lessons the block actually carries are recorded as shown", async (t) => {
  const f = await fixture(t);
  const engine = f.open((env) => {
    const base = createLearnedMemory(env);
    return {
      ...base,
      id: "short",
      lessonBlock: (lessons) => ({
        text: `Lessons:\n- [${lessons[0].name} rev ${lessons[0].rev}] ${lessons[0].text}`,
        lessons: lessons.slice(0, 1),
      }),
    };
  });
  engine.learned.create({
    storeId: f.storeId,
    kind: "lesson",
    text: "Run the docs link check before deploying the docs site.",
    author: "model",
  });
  engine.learned.create({
    storeId: f.storeId,
    kind: "lesson",
    text: "Purge the docs cache after deploying the docs site.",
    author: "model",
  });
  const { chat, turnId } = await f.agent(engine, "Deploy the docs site now.");
  await engine.whenIdle();
  const metrics = engine
    .getChat(chat.id)
    .messages.filter((m) => m.role === "assistant")
    .at(-1).metrics;
  assert.equal(metrics.lessons.length, 1);
  assert.equal(
    JSON.parse(engine.db.prepare("SELECT shown FROM reflections WHERE turn_id=?").get(turnId).shown)
      .length,
    1,
  );
  assert.equal(f.requests.find((r) => r.purpose !== "reflection").lessons.length, 1);
});

test("the recall scorer is called on its memory, and owns its own cutoff", async (t) => {
  const f = await fixture(t);
  const engine = f.open((env) => {
    const base = createLearnedMemory(env);
    return {
      ...base,
      id: "bm25",
      pick: "style",
      recall(memories) {
        return memories.filter((m) => m.name === this.pick).map((m) => ({ ...m, score: -2.5 }));
      },
    };
  });
  const chat = engine.createChat("Chat");
  await engine.send(chat.id, "Anything at all.", route.id);
  assert.match(JSON.stringify(f.requests.at(-1).messages), /plain sentences/);
});

test("a failed reply still records which memory ran", async (t) => {
  const f = await fixture(t);
  const engine = f.open(() => createNoMemory());
  const chat = engine.createChat("Chat");
  f.scripts.set("Fail.", "throw");
  await engine.send(chat.id, "Fail.", route.id).catch(() => {});
  const reply = engine
    .getChat(chat.id)
    .messages.filter((m) => m.role === "assistant")
    .at(-1);
  assert.equal(reply.status, "error");
  assert.equal(reply.metrics?.memory, "none@1");
});

test("the memory owns its reflection prompt and parser", async (t) => {
  const f = await fixture(t);
  const engine = f.open((env) => {
    const base = createLearnedMemory(env);
    return {
      ...base,
      id: "curated",
      reflectionPrompt: (input) => [{ role: "user", content: `CURATED ${input.outcome}` }],
      parseReflection: (raw) => ({ verdicts: [], ops: [], raw }),
    };
  });
  await f.agent(engine, "Deploy now.");
  await engine.whenIdle();
  assert.equal(
    f.requests.find((r) => r.purpose === "reflection").messages[0].content,
    "CURATED completed",
  );
});

// learned@2: lessons for a family of tasks, not one task.
test("learned@2 asks for family-level lessons and drops a lesson that names a file or path", async (t) => {
  const { memorySystems } = await import("../../plugins/memory/src/memory.ts");
  const f = await fixture(t);
  const engine = f.open(memorySystems["learned-v2"]);
  assert.equal(engine.memoryTag, "learned@2");
  f.reflections.push(
    JSON.stringify({
      verdicts: [],
      ops: [
        {
          op: "add",
          text: "Keep the field order of hr_extractor.py when editing it.",
          scope: "lasting",
          evidence: "#1",
        },
        {
          op: "add",
          text: "Edit src/report/loader.ts only after reading its tests.",
          scope: "lasting",
          evidence: "#1",
        },
        {
          op: "add",
          text: "After changing an extractor, run it end to end on the provided input and compare every output field with the expected template before reporting.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  await f.agent(engine, "Deploy now.", "Broke it.\nEvidence: #1\nOutcome: failed");
  await engine.whenIdle();
  const prompt = f.requests.find((r) => r.purpose === "reflection").messages[0].content;
  assert.match(prompt, /same kind of task/);
  assert.match(prompt, /never name a file/i);
  assert.deepEqual(
    engine.learned.list(f.storeId, { kind: "lesson" }).map((l) => l.text),
    [
      "After changing an extractor, run it end to end on the provided input and compare every output field with the expected template before reporting.",
    ],
  );
});

test("learned@1 keeps its behaviour: the same reflection adds all three lessons", async (t) => {
  const f = await fixture(t);
  f.reflections.push(
    JSON.stringify({
      verdicts: [],
      ops: [
        {
          op: "add",
          text: "Keep the field order of hr_extractor.py when editing it.",
          scope: "lasting",
          evidence: "#1",
        },
        {
          op: "add",
          text: "Edit src/report/loader.ts only after reading its tests.",
          scope: "lasting",
          evidence: "#1",
        },
        {
          op: "add",
          text: "After changing an extractor, run it end to end on the provided input and compare every output field with the expected template before reporting.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  await f.agent(f.engine, "Deploy now.", "Broke it.\nEvidence: #1\nOutcome: failed");
  await f.engine.whenIdle();
  assert.equal(f.engine.learned.list(f.storeId, { kind: "lesson" }).length, 3);
});

test("namesAFile catches files and paths, not general phrases", async () => {
  const { namesAFile } = await import("../../plugins/memory/src/lessons.ts");
  for (const text of [
    "Check the input and/or output schema first.",
    "Compare before/after row counts.",
    "Log each request/response pair.",
    "Use a 1/2 split for validation.",
    "Upgrade Node.js before running the suite.",
  ])
    assert.equal(namesAFile(text), false, text);
  for (const text of [
    "Edit hr_extractor.py carefully.",
    "Read src/report/loader.ts first.",
    "Source ~/.bashrc before testing.",
    "Check /etc/hosts.",
    "Rebuild the Dockerfile.",
    "Run the Makefile target.",
    "Compile main.cc again.",
    "Include utils.hpp.",
    "Open C:\\data\\input.txt.",
    "Run ./scripts/setup first.",
  ])
    assert.equal(namesAFile(text), true, text);
});

test("learned@2 logs how many lessons it dropped", async (t) => {
  const { memorySystems } = await import("../../plugins/memory/src/memory.ts");
  const f = await fixture(t);
  const engine = f.open(memorySystems["learned-v2"]);
  const events = [];
  engine.on("reflection", (e) => events.push(e));
  f.reflections.push(
    JSON.stringify({
      verdicts: [],
      ops: [
        {
          op: "add",
          text: "Keep the field order of hr_extractor.py when editing it.",
          scope: "lasting",
          evidence: "#1",
        },
      ],
    }),
  );
  await f.agent(engine, "Deploy now.", "Broke it.\nEvidence: #1\nOutcome: failed");
  await engine.whenIdle();
  assert.equal(events.at(-1).dropped, 1);
});

test("a memory's reflection gate sees a call stored under a renamed tool by the name offered now", async (t) => {
  const f = await fixture(t);
  const seen = [];
  const engine = f.open((env) => ({
    ...createLearnedMemory(env),
    id: "gate",
    shouldReflect: (ctx) => {
      seen.push(ctx.trace.map((c) => c.name));
      return true;
    },
  }));
  // The call's row is one from before the rename (history_search is chat_search) when the gate reads it.
  await f.agent(engine, "Deploy now.", completed, {
    afterCall: () =>
      engine.db.prepare("UPDATE tool_calls SET name='history_search' WHERE name='bash'").run(),
  });
  await engine.whenIdle();
  assert.deepEqual(seen, [["chat_search"]]);
  assert.deepEqual(
    engine.db
      .prepare("SELECT DISTINCT name FROM tool_calls")
      .all()
      .map((row) => row.name),
    ["history_search"],
  );
});
