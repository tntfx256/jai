import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelHistory, TAIL_CLOSING_LINE } from "../src/index.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { ContextManager } from "../../plugins/context/src/context.ts";

const route = { id: "r", provider: "test", model: "m", identity: "acct-a", contextWindow: 100_000 };
let n = 0;
const user = (content) => ({
  id: `m${++n}`,
  role: "user",
  content,
  status: "complete",
  sender: "user",
  batchId: null,
});
const assistant = (content) => ({ id: `m${++n}`, role: "assistant", content, status: "complete" });

test("ContextManager keeps user_N and its entire preceding prefix byte-identical across turns and closes non-empty tails", async () => {
  n = 0;
  const cm = new ContextManager();
  const roleContext = {
    roleInstructions: ["You are an agent.", "Keep answers brief."],
    blocks: ["Brief: a stable brief"],
  };
  const h1 = [user("Question 1"), assistant("Answer 1"), user("Question 2")];
  const turn1 = (
    await cm.prepare({
      messages: modelHistory(h1),
      route,
      chatId: "chat-1",
      roleContext: { ...roleContext, volatile: ["Your agents:\n- id a1 · running"] },
      workspace: { folder: "/w", memory: [{ source: "/w/a.md", text: "Memory A" }] },
      notes: ["Turn 1 note"],
    })
  ).messages;

  const h2 = [...h1, assistant("Answer 2"), user("Question 3")];
  const turn2 = (
    await cm.prepare({
      messages: modelHistory(h2),
      route,
      chatId: "chat-1",
      roleContext: { ...roleContext, volatile: ["Your agents:\n- id a1 · idle, completed"] },
      workspace: { folder: "/w", memory: [{ source: "/w/b.md", text: "Memory B" }] },
      notes: [],
    })
  ).messages;

  assert.ok(turn1.some((m) => m.content === "Brief: a stable brief"));
  assert.ok(turn1.some((m) => m.content.includes("a1 · running")));
  // All messages up through user_N ('Question 2') in Turn 1 are byte-identical in Turn 2.
  const q2Index = turn1.findIndex((m) => m.role === "user" && m.content === "Question 2");
  assert.ok(q2Index > 0);
  assert.deepEqual(turn2.slice(0, q2Index + 1), turn1.slice(0, q2Index + 1));

  // Volatile blocks follow user_N as non-instruction system messages, closed by the trusted closing line.
  assert.deepEqual(turn1.at(-1), {
    role: "system",
    content: TAIL_CLOSING_LINE,
    instructions: true,
  });
  for (const m of turn1.slice(q2Index + 1, -1)) {
    assert.equal(m.role, "system");
    assert.equal(m.instructions, undefined);
  }

  // When the tail is empty, no closing line is emitted.
  const noTail = (
    await cm.prepare({ messages: modelHistory(h2), route, chatId: "chat-1", roleContext })
  ).messages;
  assert.equal(noTail.at(-1).role, "user");
  assert.equal(
    noTail.some((m) => m.content === TAIL_CLOSING_LINE),
    false,
  );
});

test("with kept messages on, the sentence and the block are in the prefix that stays byte-identical through user_N, and the tail still follows it", async () => {
  n = 0;
  const cm = new ContextManager();
  const history = [];
  for (let i = 0; i < 8; i++)
    history.push(user(`Earlier question ${i}`), assistant(`Earlier answer ${i}`));
  const folded = history.at(-1).id;
  const options = (messages, volatile) => ({
    messages: modelHistory(messages, undefined, undefined, { userMessages: true }),
    route,
    chatId: "chat-kept",
    summary: "Earlier conversation: eight questions.",
    compactedThrough: folded,
    keptMessages: true,
    roleContext: { volatile: [volatile] },
    notes: [`Note for ${volatile}`],
  });
  const h1 = [...history, user("Question 9")];
  const turn1 = (await cm.prepare(options(h1, "Your agents:\n- a1 running"))).messages;
  const h2 = [...h1, assistant("Answer 9"), user("Question 10")];
  const turn2 = (await cm.prepare(options(h2, "Your agents:\n- a1 idle"))).messages;
  const q9 = turn1.findIndex((m) => m.role === "user" && m.content === "Question 9");
  assert.ok(q9 > 2);
  // Summary, block and sentence are all before user_N, and the turn after sees the same bytes up to and including it.
  assert.ok(
    turn1.some(
      (m) =>
        m.instructions === true && m.content.startsWith('The block "Earlier messages of the user"'),
    ),
  );
  assert.ok(
    turn1
      .slice(0, q9)
      .some((m) => m.content.startsWith("Earlier messages of the user, word for word")),
  );
  assert.deepEqual(turn2.slice(0, q9 + 1), turn1.slice(0, q9 + 1));
  // What follows user_N is the volatile tail, closed by the trusted line.
  assert.deepEqual(turn1.at(-1), {
    role: "system",
    content: TAIL_CLOSING_LINE,
    instructions: true,
  });
  for (const m of turn1.slice(q9 + 1, -1)) assert.equal(m.instructions, undefined);
});

test("ContextManager places tail and closing line after user_N even across compaction and retrieval", async () => {
  n = 0;
  const cm = new ContextManager({ recentTurns: 1 });
  const h1 = [
    user("First " + "x".repeat(120)),
    assistant("R1"),
    user("Second " + "y".repeat(120)),
    assistant("R2"),
    user("Third"),
  ];
  const retriever = {
    retrieve: async () => ({ backend: "test", messages: [user("First " + "x".repeat(120))] }),
  };
  const turn = (
    await cm.prepare({
      messages: modelHistory(h1),
      route,
      chatId: "chat-1",
      summary: "Earlier summary",
      compactedThrough: h1[1].id,
      retriever,
      roleContext: { volatile: ["Your agents:\n- id a1"] },
      workspace: { memory: [{ source: "/w/m.md", text: "Memory" }] },
      notes: ["Cut off note"],
    })
  ).messages;

  const thirdAt = turn.findIndex((m) => m.role === "user" && m.content === "Third");
  assert.ok(thirdAt > 0);
  const tail = turn.slice(thirdAt + 1, -1);
  assert.ok(tail.some((m) => m.content.includes("Your agents:")));
  assert.ok(tail.some((m) => m.content.includes("Cut off note")));
  assert.ok(tail.some((m) => m.content.includes("Workspace memory from")));
  assert.ok(tail.some((m) => m.content.includes("Relevant earlier conversation:")));
  assert.ok(tail.every((m) => m.role === "system" && m.instructions === undefined));
  assert.deepEqual(turn.at(-1), { role: "system", content: TAIL_CLOSING_LINE, instructions: true });
});

test("ChatEngine.runTurn passes an account-scoped SHA-256 cacheKey per chat (never raw chat ID and distinct across failover accounts)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-cache-key-"));
  const routeA = {
    id: "codex:a:m",
    provider: "codex",
    model: "m",
    identity: "acct-a",
    contextWindow: 100_000,
  };
  const routeB = {
    id: "codex:b:m",
    provider: "codex",
    model: "m",
    identity: "acct-b",
    contextWindow: 100_000,
  };
  const seen = [];
  let failOnce = false;
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [routeA, routeB],
    transport: {
      isQuotaError: (e) => e?.code === "QUOTA_EXHAUSTED",
      run: async (req) => {
        seen.push({ routeId: req.route.id, identity: req.route.identity, cacheKey: req.cacheKey });
        if (failOnce) {
          failOnce = false;
          throw Object.assign(new Error("quota"), { code: "QUOTA_EXHAUSTED" });
        }
        return "ok";
      },
    },
  });
  t.after(async () => {
    await engine.whenIdle();
    await engine.shutdown();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const chatA = engine.createChat("A");
  const chatB = engine.createChat("B");
  await engine.send(chatA.id, "turn 1", routeA.id);
  await engine.send(chatA.id, "turn 2", routeA.id);
  await engine.send(chatB.id, "turn 1", routeA.id);
  // Automatic failover from routeA to routeB on the same chat must produce a distinct account-scoped cacheKey.
  failOnce = true;
  await engine.send(chatA.id, "turn 3", "automatic");

  assert.equal(seen.length, 5);
  assert.match(seen[0].cacheKey, /^[a-f0-9]{32}$/);
  assert.equal(seen[0].cacheKey, seen[1].cacheKey);
  assert.notEqual(seen[0].cacheKey, seen[2].cacheKey);
  assert.notEqual(seen[0].cacheKey, chatA.id);
  assert.notEqual(seen[2].cacheKey, chatB.id);
  assert.notEqual(seen[3].cacheKey, seen[4].cacheKey);
  assert.equal(seen[3].cacheKey, seen[0].cacheKey);
});
