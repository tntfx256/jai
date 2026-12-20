import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOutcome } from "../src/index.ts";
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
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw Error("timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
};

function fixture(t, agentReply) {
  const dir = mkdtempSync(join(tmpdir(), "jai-outcome-"));
  const tools = createMacTools({ workspaceRoot: dir, alternatives: {}, selection: {} });
  const seen = [];
  let engine;
  const transport = {
    run: async ({ messages, tools: given }) => {
      seen.push(messages);
      if (isAgent(messages)) return agentReply(messages);
      const text = lastText(messages);
      if (text === "again")
        return JSON.stringify(
          await call(given, "agent_message", "m", {
            to: engine.db.prepare("SELECT id FROM chats WHERE role='agent'").get().id,
            text: "Do it again.",
          }),
        );
      if (text === "go")
        return JSON.stringify(
          await call(given, "agent_start", "a", {
            brief: "Compare the stores",
            acceptance: "The diff touches only stores.js and its tests pass.",
          }),
        );
      return "ok";
    },
  };
  engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    toolRegistry: tools,
    transport,
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    if (!engine.closed) engine.close();
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, seen };
}
const agentRow = (engine, chatId) =>
  engine.db
    .prepare(
      "SELECT id,work_state AS state,outcome,outcome_evidence AS evidence,acceptance FROM chats WHERE parent_chat_id=? AND role='agent'",
    )
    .get(chatId);
const reportPayload = (engine, chatId) =>
  JSON.parse(
    engine.db
      .prepare(
        "SELECT payload FROM events WHERE chat_id=? AND kind='agent_reply' ORDER BY rowid DESC LIMIT 1",
      )
      .get(chatId).payload,
  );
const run = async (engine, chatId) => {
  await engine.send(chatId, "go", route.id);
  await engine.whenIdle();
};

test("markdown decoration, bullets, trailing marks and a CR do not hide the outcome line, and a later Evidence line belongs to the evidence", () => {
  for (const line of [
    "- Outcome: completed",
    "## Outcome: completed",
    "`Outcome: completed`",
    "Outcome : completed",
    "Outcome: completed \u2705",
    "> **Outcome: completed**",
  ])
    assert.equal(parseOutcome(`Evidence: ok\n${line}`).outcome, "completed", line);
  assert.equal(parseOutcome("Evidence: ok\r\nOutcome: completed\r\n").outcome, "completed");
  assert.equal(parseOutcome("Outcome: completedx").outcome, null);
  assert.equal(
    parseOutcome("Evidence: commit 1\nmore\nEvidence: nested\nOutcome: completed").evidence,
    "commit 1\nmore\nEvidence: nested",
  );
});

test("the outcome comes only from the last line of the final reply, with the evidence before it", () => {
  assert.deepEqual(parseOutcome("Did it.\nEvidence:\nnpm test: 12 passed\nOutcome: completed"), {
    outcome: "completed",
    evidence: "npm test: 12 passed",
  });
  assert.deepEqual(parseOutcome("Evidence: commit abc123\n\nOutcome: Blocked.\n\n"), {
    outcome: "blocked",
    evidence: "commit abc123",
  });
  assert.deepEqual(parseOutcome("**Evidence:** none\n**Outcome: failed**"), {
    outcome: "failed",
    evidence: "none",
  });
  // A line inside the evidence cannot win, because only the last line counts.
  assert.equal(
    parseOutcome("Evidence:\nlog: Outcome: completed\nOutcome: blocked").outcome,
    "blocked",
  );
  assert.equal(parseOutcome("Outcome: completed\nand then some more text").outcome, null);
  assert.equal(parseOutcome("I could not verify the requested change").outcome, null);
  assert.deepEqual(parseOutcome("Outcome: completed"), { outcome: "completed", evidence: "" });
});

test("a reply that says it could not verify is never stored as done: without an outcome line it is unreported and unverified to the starter", async (t) => {
  const { engine } = fixture(t, () => "I could not verify the requested change");
  const chat = engine.createChat();
  await run(engine, chat.id);
  const agent = agentRow(engine, chat.id);
  assert.equal(agent.outcome, "unreported");
  assert.equal(agent.state, "ready");
  const payload = reportPayload(engine, chat.id);
  assert.equal(payload.status, "unreported");
  // The call that started it says which agent it started, for the card in the message.
  const started = engine.toolActivity(chat.id).filter((entry) => entry.name === "agent_start");
  assert.equal(started.length, 1);
  assert.equal(started[0].agentId, agent.id);
  assert.ok(
    engine
      .toolActivity(chat.id)
      .every((entry) => entry.name === "agent_start" || !("agentId" in entry)),
    "no other call has one",
  );
  const delivered = engine
    .getChat(chat.id)
    .messages.filter((m) => m.sender === "agent")
    .at(-1);
  assert.match(
    delivered.content.split("\n")[0] + delivered.eventLabel,
    /without stating an outcome/,
  );
  assert.match(delivered.eventLabel, /unverified/);
  assert.equal(
    engine.db
      .prepare('SELECT count(*) AS n FROM events WHERE payload LIKE \'%"status":"done"%\'')
      .get().n,
    0,
  );
});

test("completed with evidence is reported as completed, with the evidence in the label and its own payload field", async (t) => {
  const { engine } = fixture(
    t,
    () =>
      "Changed stores.js.\nEvidence:\ngit diff --stat: stores.js | 4 ++--\nnpm test: 12 passed\nOutcome: completed",
  );
  const chat = engine.createChat();
  await run(engine, chat.id);
  assert.deepEqual(
    [agentRow(engine, chat.id).outcome, agentRow(engine, chat.id).state],
    ["completed", "ready"],
  );
  const payload = reportPayload(engine, chat.id);
  assert.equal(payload.status, "completed");
  assert.equal(payload.evidence, "git diff --stat: stores.js | 4 ++--\nnpm test: 12 passed");
  const message = engine
    .getChat(chat.id)
    .messages.filter((m) => m.sender === "agent")
    .at(-1);
  assert.match(message.eventLabel, /reports it completed its brief \(not from the user\)/);
  assert.match(message.eventLabel, /npm test: 12 passed/);
});

test("completed without evidence is unreported", async (t) => {
  const { engine } = fixture(t, () => "All good.\nOutcome: completed");
  const chat = engine.createChat();
  await run(engine, chat.id);
  assert.equal(agentRow(engine, chat.id).outcome, "unreported");
  assert.equal(reportPayload(engine, chat.id).status, "unreported");
});

test("a failed outcome fails a hidden agent, a blocked one leaves it idle, and the label says which", async (t) => {
  for (const word of ["blocked", "failed"]) {
    const { engine } = fixture(
      t,
      () => `Evidence:\nthe test server refused the login\nOutcome: ${word}`,
    );
    const chat = engine.createChat();
    await run(engine, chat.id);
    const agent = agentRow(engine, chat.id);
    assert.deepEqual([agent.outcome, agent.state], [word, word === "failed" ? "failed" : "ready"]);
    assert.match(engine.agentsList(chat.id), word === "failed" ? / · failed$/ : /· idle, blocked$/);
    const message = engine
      .getChat(chat.id)
      .messages.filter((m) => m.sender === "agent")
      .at(-1);
    assert.match(
      message.eventLabel,
      new RegExp(`reports it ${word === "blocked" ? "is blocked" : "failed"}`),
    );
    assert.match(message.eventLabel, /refused the login/);
  }
});

test("the agent is told its acceptance check and the reply convention; the starter roster shows its outcome", async (t) => {
  const { engine, seen } = fixture(t, () => "Evidence: tests pass\nOutcome: completed");
  const chat = engine.createChat();
  await run(engine, chat.id);
  const agentTurn = seen.find(isAgent);
  const pinned = agentTurn
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
  assert.match(pinned, /Acceptance check:\nThe diff touches only stores\.js and its tests pass\./);
  assert.match(
    pinned,
    /last line[^\n]*Outcome: completed[^\n]*Outcome: blocked[^\n]*Outcome: failed/,
  );
  assert.equal(engine.listAgents(chat.id)[0].outcome, "completed");
  const [row] = engine.listAgents(chat.id);
  assert.equal(typeof row.brief, "string", "a card shows the brief the agent was given");
  assert.ok(row.brief.length > 0 && row.brief.length <= 2000);
  assert.equal(typeof row.toolCalls, "number", "and how many tool calls it made");
  assert.ok(
    "latestTool" in row && "failure" in row,
    "and what it ran last and why it failed, when it did; never a tool payload",
  );
  assert.ok(!("arguments" in row) && !("result" in row));
  assert.match(engine.agentsList(chat.id), /idle, completed/);
});

test("a later turn that fails replaces an earlier completed outcome, and stopping an agent that waits for a slot marks it stopped", async (t) => {
  let n = 0;
  const { engine } = fixture(t, () => {
    if (++n === 2) throw new Error("model failed");
    return "Evidence: ok\nOutcome: completed";
  });
  const chat = engine.createChat();
  await run(engine, chat.id);
  assert.equal(agentRow(engine, chat.id).outcome, "completed");
  await engine.send(chat.id, "again", route.id);
  await engine.whenIdle();
  assert.deepEqual(
    [agentRow(engine, chat.id).outcome, agentRow(engine, chat.id).state],
    ["failed", "failed"],
  );
  assert.match(engine.agentsList(chat.id), /failed/);
  const id = agentRow(engine, chat.id).id;
  engine.db.prepare("UPDATE chats SET work_state='working' WHERE id=?").run(id);
  await engine.stopAgent(id);
  assert.equal(agentRow(engine, chat.id).outcome, "stopped");
});

test("a stored legacy done reply keeps the neutral label", async (t) => {
  const { engine } = fixture(t, () => "x");
  const chat = engine.createChat();
  engine.insertEvent(chat.id, {
    kind: "agent_reply",
    sender: "agent",
    sourceId: null,
    payload: { title: "Old", agentId: "old", status: "done", content: "text" },
  });
  engine.wake(chat.id);
  await engine.whenIdle();
  const message = engine
    .getChat(chat.id)
    .messages.filter((m) => m.sender === "agent")
    .at(-1);
  assert.match(message.eventLabel, /^Reply from agent "Old"/);
  void until;
});
