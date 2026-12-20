import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";

const route = {
  id: "one",
  provider: "test",
  account: "account A",
  model: "model",
  efforts: ["high", "low"],
  effortModels: { high: "model-high", low: "model-low" },
};
const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });
const isAgent = (messages) =>
  messages.some((m) => m.role === "system" && m.content.startsWith("You are an agent:"));
const lastText = (messages) => messages.findLast((m) => m.role === "user").content;
const checkpoint = (text) => ({ content: text, checkpoint: true });

function fixture(t, transportRun, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-checkpoint-"));
  const tools = createMacTools({ workspaceRoot: dir, alternatives: {}, selection: {} });
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    toolRegistry: tools,
    transport: { run: transportRun },
    ...extra,
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    if (!engine.closed) engine.close();
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return engine;
}
const assistantReplies = (engine, chatId) =>
  engine
    .getChat(chatId)
    .messages.filter((m) => m.role === "assistant")
    .map((m) => m.content);

test("a chat whose turn ends at its context budget continues in a fresh turn that sees the checkpoint and a note from JAI", async (t) => {
  const seen = [];
  const engine = fixture(t, async ({ messages }) => {
    seen.push(messages);
    return seen.length === 1
      ? checkpoint("Checkpoint: read 40 files, next: edit store.js")
      : "Finished.";
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "refactor the stores", route.id);
  await engine.whenIdle();
  assert.deepEqual(assistantReplies(engine, chat.id), [
    "Checkpoint: read 40 files, next: edit store.js",
    "Finished.",
  ]);
  // For the app: the first reply is no answer, and JAI's note is not for the reader.
  const shown = engine.getChat(chat.id).messages;
  assert.deepEqual(
    shown.map((m) => [m.role, m.metrics?.continued ?? false, m.continues ?? false]),
    [
      ["user", false, false],
      ["assistant", true, false],
      ["user", false, true],
      ["assistant", false, false],
    ],
  );
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].map((m) => m.content).slice(-3), [
    "refactor the stores",
    "Checkpoint: read 40 files, next: edit store.js",
    seen[1].at(-1).content,
  ]);
  assert.match(
    seen[1].at(-1).content,
    /^Note from JAI \(not from the user\):\nYour previous turn ended at its context budget/,
  );
  // The continuation is a wake turn: the loop check counts it among the chat's automatic wakes.
  assert.equal(engine.loopRun(chat.id).wakes, 1);
  assert.equal(
    engine.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE chat_id=? AND delivered_at IS NULL AND cancelled_at IS NULL",
      )
      .get(chat.id).n,
    0,
  );
});

test("at most twenty checkpoints for one request; the next reply stands as the final one", async (t) => {
  let runs = 0;
  const engine = fixture(t, async () => {
    runs++;
    return checkpoint(`Checkpoint ${runs}`);
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  assert.equal(runs, 21);
  assert.equal(
    engine.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE chat_id=? AND delivered_at IS NULL AND cancelled_at IS NULL",
      )
      .get(chat.id).n,
    0,
  );
  // Each one that went on says so, and the last, which did not, stands as an answer.
  const continued = engine
    .getChat(chat.id)
    .messages.filter((m) => m.role === "assistant")
    .map((m) => m.metrics.continued ?? false);
  assert.deepEqual(continued, [...Array(20).fill(true), false]);
  // A new request starts a new chain.
  runs = 0;
  await engine.send(chat.id, "again", route.id);
  await engine.whenIdle();
  assert.equal(runs, 21);
});

test("a checkpoint continuation is never held by the loop check, even at its tightest and when every checkpoint reads alike", async (t) => {
  let runs = 0;
  const engine = fixture(
    t,
    async () => {
      runs++;
      return runs < 4 ? checkpoint("Checkpoint: next step X") : "Finished.";
    },
    { limits: { loopRepeats: 1 } },
  );
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  assert.equal(runs, 4, "each continuation ran by itself");
  assert.equal(
    engine.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE chat_id=? AND kind='checkpoint' AND delivered_at IS NULL",
      )
      .get(chat.id).n,
    0,
    "no checkpoint waits",
  );
  assert.equal(engine.getChat(chat.id).inbox.waiting, null);
  assert.equal(engine.loopRun(chat.id).wakes, 3, "the three continuations are the automatic wakes");
});

test("a hidden agent that hits its budget continues without reporting, then reports once with its outcome", async (t) => {
  let agentRuns = 0;
  const engine = fixture(t, async ({ messages, tools }) => {
    if (isAgent(messages)) {
      agentRuns++;
      return agentRuns === 1
        ? checkpoint("Checkpoint: step 1 done, next step 2")
        : "Step 2 done.\nEvidence: tests pass\nOutcome: completed";
    }
    if (lastText(messages) === "go")
      return JSON.stringify(
        await call(tools, "agent_start", "a", { brief: "Work", acceptance: "Tests pass." }),
      );
    return "ok";
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  assert.equal(agentRuns, 2);
  const reports = engine.db
    .prepare("SELECT payload FROM events WHERE chat_id=? AND kind='agent_reply'")
    .all(chat.id)
    .map((r) => JSON.parse(r.payload));
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, "completed");
  const agent = engine.listAgents(chat.id)[0];
  assert.deepEqual([agent.workState, agent.outcome], ["ready", "completed"]);
});

test("a hidden agent that spends all its checkpoints is reported blocked with the reason", async (t) => {
  const engine = fixture(t, async ({ messages, tools }) => {
    if (isAgent(messages)) return checkpoint("Checkpoint: still going");
    if (lastText(messages) === "go")
      return JSON.stringify(
        await call(tools, "agent_start", "a", { brief: "Work", acceptance: "Tests pass." }),
      );
    return "ok";
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  const agent = engine.listAgents(chat.id)[0];
  assert.deepEqual([agent.workState, agent.outcome], ["ready", "blocked"]);
  const report = engine.db
    .prepare("SELECT payload FROM events WHERE chat_id=? AND kind='agent_reply'")
    .all(chat.id)
    .map((r) => JSON.parse(r.payload))
    .at(-1);
  assert.equal(report.status, "blocked");
  assert.match(report.evidence, /context budget was spent after 20 checkpoints/);
});

test("the agents-per-request limit holds across a continuation", async (t) => {
  let runs = 0;
  const results = [];
  const engine = fixture(
    t,
    async ({ messages, tools }) => {
      if (isAgent(messages)) return "x\nEvidence: ok\nOutcome: completed";
      if (!/^go$|Note from JAI/.test(lastText(messages))) return "ok";
      runs++;
      results.push(
        await call(tools, "agent_start", `s${runs}`, {
          brief: `goal ${runs}`,
          acceptance: "Done.",
        }),
      );
      return runs < 3 ? checkpoint(`Checkpoint ${runs}`) : "ok";
    },
    { limits: { agentsPerUserMessage: 2 } },
  );
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  assert.deepEqual(
    results.map((r) => r.isError),
    [false, false, true],
  );
  assert.match(results[2].content, /per user message/);
});

test("a stop that arrives as the turn ends queues no continuation", async (t) => {
  const engine = fixture(t, async ({ messages, tools }) => {
    if (isAgent(messages)) {
      engine.silentStops.add(engine.db.prepare("SELECT id FROM chats WHERE role='agent'").get().id);
      return checkpoint("Checkpoint");
    }
    if (lastText(messages) === "go")
      return JSON.stringify(
        await call(tools, "agent_start", "a", { brief: "Work", acceptance: "Tests pass." }),
      );
    return "ok";
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  assert.equal(
    engine.db.prepare("SELECT count(*) AS n FROM events WHERE kind='checkpoint'").get().n,
    0,
  );
});

test("an agent's checkpoint continues while its chat holds every report: a hidden agent is never held by the loop check", async (t) => {
  let agentRuns = 0;
  const seen = [];
  const engine = fixture(
    t,
    async ({ messages, tools }) => {
      if (isAgent(messages)) {
        seen.push(lastText(messages));
        return ++agentRuns === 1
          ? checkpoint("Checkpoint: did A, next B")
          : "B done\nEvidence: log\nOutcome: completed";
      }
      if (lastText(messages) === "go")
        return JSON.stringify(
          await call(tools, "agent_start", "s", { brief: "Work", acceptance: "B done" }),
        );
      return "ok";
    },
    // At its tightest the loop check holds the first report an agent sends its chat, which stays quiet.
    { limits: { loopRepeats: 1 } },
  );
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  assert.equal(agentRuns, 2);
  assert.equal(
    engine.getChat(chat.id).inbox.waiting,
    "loop",
    "the chat did not wake for the report",
  );
  assert.match(seen.at(-1), /Your previous turn ended at its context budget/);
  const [agent] = engine.listAgents(chat.id);
  assert.deepEqual([agent.workState, agent.outcome], ["ready", "completed"]);
});
