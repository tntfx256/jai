import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelHistory } from "../src/index.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { ContextManager } from "../../plugins/context/src/context.ts";

const route = { id: "one", provider: "test", account: "a", model: "model" };
const agentReply = (title, content, status = "done") => ({
  kind: "agent_reply",
  sender: "agent",
  sourceId: `agent-${title}`,
  payload: { title, agentId: `a-${title}`, status, content },
});

// The same agent sending the same report again: what the loop check holds (loopRepeats of them since the user spoke).
const again = () => agentReply("Loop", "still the same");

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-events-"));
  const dbPath = join(dir, "db.sqlite");
  const engines = [];
  const open = (extra = {}) => {
    const engine = new FixtureChatEngine({ dbPath, routes: [route], ...options, ...extra });
    engines.push(engine);
    return engine;
  };
  t.after(async () => {
    for (const engine of engines)
      if (!engine.closed) {
        await engine.whenIdle();
        engine.close();
      }
    rmSync(dir, { recursive: true, force: true });
  });
  return { open };
}
const inputs = (engine) => (id) => engine.getChat(id).messages.filter((m) => m.role === "user");

test("an injected event wakes an idle chat once and is delivered once", async (t) => {
  const requests = [];
  const engine = fixture(t, {
    transport: {
      async run({ messages }) {
        requests.push(messages);
        return "noted";
      },
    },
  }).open();
  const types = [];
  engine.on("change", (event) => types.push(event.type));
  const chat = engine.createChat();
  assert.throws(
    () => engine.queueEvent(chat.id, { kind: "bogus", sender: "agent", payload: {} }),
    /Invalid event/,
  );
  engine.queueEvent(chat.id, agentReply("Compare stores", "SQLite wins"));
  engine.queueEvent(chat.id, agentReply("Check prices", "All free"));
  await engine.whenIdle();
  assert.equal(requests.length, 1);
  // A wake never emits 'started', which the renderer treats as a typed send and clears the composer.
  assert.ok(types.includes("woken"));
  assert.equal(types.includes("started"), false);
  const last = requests[0].at(-1);
  assert.equal(last.role, "user");
  assert.match(
    last.content,
    /^Reply from agent "Compare stores" \(id a-Compare stores\) \(not from the user\):\nSQLite wins\n\nReply from agent "Check prices" \(id a-Check prices\) \(not from the user\):\nAll free$/,
  );
  assert.deepEqual(
    inputs(engine)(chat.id).map((m) => m.sender),
    ["agent", "agent"],
  );
  assert.equal(
    engine.db.prepare("SELECT count(*) AS n FROM events WHERE delivered_at IS NULL").get().n,
    0,
  );
  assert.equal(engine.wake(chat.id), null);
  await engine.whenIdle();
  assert.equal(requests.length, 1);
});

test("quitting after the claim delivers the batch once after restart, with no duplicate input", async (t) => {
  const entered = Promise.withResolvers();
  let requests = [];
  const { open } = fixture(t);
  let engine = open({
    transport: {
      async run({ signal }) {
        entered.resolve();
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(Error("aborted"))),
        );
      },
    },
  });
  const chat = engine.createChat();
  engine.queueEvent(chat.id, agentReply("Long job", "done"));
  await entered.promise;
  engine.interruptRuns();
  await engine.whenIdle();
  assert.equal(
    engine.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE claimed_at IS NOT NULL AND delivered_at IS NULL",
      )
      .get().n,
    1,
  );
  engine.close();
  engine = open({
    transport: {
      async run({ messages }) {
        requests.push(messages);
        return "recovered";
      },
    },
  });
  assert.deepEqual(engine.recover(), [chat.id]);
  await engine.whenIdle();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].filter((m) => /Long job/.test(m.content)).length, 1);
  assert.equal(inputs(engine)(chat.id).length, 1);
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, "recovered");
  assert.equal(
    engine.db.prepare("SELECT count(*) AS n FROM events WHERE delivered_at IS NULL").get().n,
    0,
  );
  assert.deepEqual(engine.recover(), []);
});

test("a mixed batch keeps each sender, and a message typed during a run is queued instead of refused", async (t) => {
  const release = Promise.withResolvers(),
    requests = [];
  const engine = fixture(t, {
    transport: {
      async run({ messages }) {
        requests.push(messages);
        if (messages.at(-1).content === "first question") await release.promise;
        return `reply ${requests.length}`;
      },
    },
  }).open();
  const chat = engine.createChat();
  engine.queueEvent(chat.id, agentReply("Warm up", "ok"));
  await engine.whenIdle();
  requests.length = 0;
  const running = engine.send(chat.id, "first question");
  await new Promise((resolve) => setImmediate(resolve));
  engine.queueEvent(chat.id, agentReply("Alpha", "alpha result"));
  engine.queueEvent(chat.id, agentReply("Beta", "beta reason", "failed"));
  const queued = await engine.send(chat.id, "and a follow-up");
  assert.equal(queued.queued, true);
  release.resolve();
  await running;
  await engine.whenIdle();
  assert.equal(requests.length, 2);
  const wakeInput = requests.at(-1).at(-1);
  assert.equal(
    wakeInput.content,
    'Reply from agent "Alpha" (id a-Alpha) (not from the user):\nalpha result\n\nAgent "Beta" (id a-Beta) failed (not from the user). Reason:\nbeta reason\n\nMessage from the user:\nand a follow-up',
  );
  const delivered = inputs(engine)(chat.id).slice(-3);
  assert.deepEqual(
    delivered.map((m) => m.sender),
    ["agent", "agent", "user"],
  );
  assert.equal(new Set(delivered.map((m) => m.batchId)).size, 1);
  assert.equal(delivered.at(-1).content, "and a follow-up");
});

test("removing a folder keeps what is waiting for its chats, which is delivered afterwards", async (t) => {
  const release = Promise.withResolvers(),
    requests = [];
  const engine = fixture(t, {
    transport: {
      async run({ messages }) {
        requests.push(messages);
        if (messages.at(-1).content === "first question") await release.promise;
        return `reply ${requests.length}`;
      },
    },
  }).open();
  const chat = engine.createChat();
  const folder = (await engine.createFolder("Work")).folders[0].id;
  engine.moveChat(chat.id, folder);
  const running = engine.send(chat.id, "first question");
  // Release the held run even when an assertion fails, so a regression fails the test instead of hanging it.
  try {
    await new Promise((resolve) => setImmediate(resolve));
    engine.queueEvent(chat.id, agentReply("Alpha", "alpha result"));
    assert.equal((await engine.send(chat.id, "and a follow-up")).queued, true);
    engine.db
      .prepare(
        "INSERT INTO decisions(id,chat_id,question,options,recommended,state,created_at) VALUES('d',?,'Which?','[\"a\",\"b\"]',0,'open',?)",
      )
      .run(chat.id, new Date().toISOString());
    const layout = engine.removeFolder(folder);
    assert.deepEqual(layout.folders, []);
    assert.ok(layout.items[""].includes(chat.id));
    assert.equal(
      engine.db
        .prepare("SELECT count(*) AS n FROM events WHERE chat_id=? AND cancelled_at IS NOT NULL")
        .get(chat.id).n,
      0,
    );
    assert.equal(engine.db.prepare("SELECT state FROM decisions WHERE id='d'").get().state, "open");
    // An open question pauses the waiting messages; with it closed, the follow-up goes with the report.
    assert.equal(engine.getChat(chat.id).queuePaused, "question");
    engine.db
      .prepare("UPDATE decisions SET state='cancelled',closed_at=? WHERE id='d'")
      .run(new Date().toISOString());
  } finally {
    release.resolve();
  }
  await running;
  await engine.whenIdle();
  assert.equal(requests.length, 2);
  assert.equal(
    requests.at(-1).at(-1).content,
    'Reply from agent "Alpha" (id a-Alpha) (not from the user):\nalpha result\n\nMessage from the user:\nand a follow-up',
  );
  assert.equal(
    engine.db
      .prepare("SELECT count(*) AS n FROM events WHERE chat_id=? AND delivered_at IS NULL")
      .get(chat.id).n,
    0,
  );
});

test("a plain chat queues a second message while it runs, and it leads the next turn", async (t) => {
  const release = Promise.withResolvers();
  const seen = [];
  const engine = fixture(t, {
    transport: {
      async run({ messages }) {
        seen.push(messages.at(-1).content);
        if (seen.length === 1) await release.promise;
        return "ok";
      },
    },
  }).open();
  const chat = engine.createChat();
  const running = engine.send(chat.id, "one");
  assert.equal((await engine.send(chat.id, "two")).queued, true);
  assert.deepEqual(
    engine.getChat(chat.id).queuedMessages.map((m) => m.content),
    ["two"],
  );
  release.resolve();
  await running;
  await engine.whenIdle();
  assert.deepEqual(seen, ["one", "two"]);
  assert.deepEqual(engine.getChat(chat.id).queuedMessages, []);
});

test("labels survive compaction: the compactor sees who sent each event, and the batch is one turn", async (t) => {
  const compactions = [];
  const engine = fixture(t, {
    contextManager: new ContextManager({ contextWindow: 400, recentTurns: 1 }),
    compactor: {
      async compact(input) {
        compactions.push(input.messages.map((m) => m.content).join("\n"));
        return "summary";
      },
    },
    transport: {
      async run() {
        return "answer " + "x".repeat(800);
      },
    },
  }).open();
  const chat = engine.createChat();
  engine.queueEvent(chat.id, agentReply("Gamma", "gamma result"));
  engine.queueEvent(chat.id, {
    kind: "user_reply",
    sender: "user",
    payload: { content: "user words" },
  });
  await engine.whenIdle();
  await engine.send(chat.id, "next question " + "y".repeat(400));
  assert.ok(compactions.length);
  assert.match(
    compactions[0],
    /user: Reply from agent "Gamma" \(id a-Gamma\) \(not from the user\):\ngamma result\n\nMessage from the user:\nuser words/,
  );
  const history = modelHistory(engine.getChat(chat.id).messages, (m) => engine.eventPayload(m));
  assert.equal(history.filter((m) => m.role === "user").length, 2);
});

test("the loop check holds an agent's repeated report; the next typed message delivers what waited", async (t) => {
  const requests = [],
    waiting = [];
  const engine = fixture(t, {
    limits: { loopRepeats: 2 },
    transport: {
      async run({ messages }) {
        requests.push(messages);
        return "ok";
      },
    },
  }).open();
  engine.on("change", (event) => {
    if (event.type === "waiting") waiting.push(event.chatId);
  });
  const chat = engine.createChat();
  engine.queueEvent(chat.id, again());
  await engine.whenIdle();
  engine.queueEvent(chat.id, again());
  await engine.whenIdle();
  assert.equal(requests.length, 1);
  assert.deepEqual(waiting, [chat.id]);
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
  await engine.send(chat.id, "what happened?");
  assert.equal(
    requests.at(-1).at(-1).content,
    'Reply from agent "Loop" (id a-Loop) (not from the user):\nstill the same\n\nMessage from the user:\nwhat happened?',
  );
  // A user-led event is never held by the loop check.
  engine.queueEvent(chat.id, { kind: "user_reply", sender: "user", payload: { content: "reply" } });
  await engine.whenIdle();
  assert.equal(requests.length, 3);
});

// Batches and messages are compared by their ISO time: a pause keeps two steps out of the same millisecond.
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("the loop check counts from the user's last message, typed alone or with what waited, and a loop still stops", async (t) => {
  for (const how of ["typed", "claim"]) {
    const requests = [];
    const engine = fixture(t, {
      limits: { loopRepeats: 2 },
      transport: {
        async run({ messages }) {
          requests.push(messages);
          return "ok";
        },
      },
    }).open();
    const chat = engine.createChat();
    const report = async () => {
      await tick();
      engine.queueEvent(chat.id, again());
      await engine.whenIdle();
    };
    await report();
    assert.equal(requests.length, 1, how);
    // No user activity since: the same report again waits, however long the user leaves it.
    await report();
    assert.equal(requests.length, 1, how);
    assert.equal(engine.getChat(chat.id).inbox.waiting, "loop", how);
    await tick();
    if (how === "typed") {
      // A message the user types while nothing waits (chat 39edfba2: a report two minutes later waited 3h38m).
      engine.db
        .prepare("UPDATE events SET cancelled_at=? WHERE chat_id=?")
        .run(new Date().toISOString(), chat.id);
      await engine.send(chat.id, "let's do the auth part");
    } else await engine.send(chat.id, "what happened?");
    await engine.whenIdle();
    const afterUser = requests.length;
    assert.equal(engine.loopRun(chat.id).wakes, 0, how);
    assert.equal(engine.getChat(chat.id).inbox.waiting, null, how);
    // The next report wakes the chat by itself, and the one after it, the same again, waits.
    await report();
    assert.equal(requests.length, afterUser + 1, how);
    assert.equal(engine.loopRun(chat.id).wakes, 1, how);
    await report();
    assert.equal(requests.length, afterUser + 1, how);
    assert.equal(engine.getChat(chat.id).inbox.waiting, "loop", how);
    assert.equal(
      engine.listChatSummaries().find((row) => row.id === chat.id).inbox.waiting,
      "loop",
      `${how}: the chat list counts the same way`,
    );
  }
});

test("only the user's own messages end a run for the loop check, not an agent's, the engine's or a parent's", async (t) => {
  const requests = [];
  const engine = fixture(t, {
    limits: { loopRepeats: 2 },
    transport: {
      async run({ messages }) {
        requests.push(messages);
        return "ok";
      },
    },
  }).open();
  const chat = engine.createChat();
  engine.queueEvent(chat.id, again());
  await engine.whenIdle();
  await tick();
  const later = new Date(Date.now() + 1000).toISOString();
  const insert = engine.db.prepare(
    "INSERT INTO messages(id,chat_id,role,content,status,created_at,sender) VALUES(?,?,'user','x','complete',?,?)",
  );
  for (const sender of ["agent", "engine", "parent", null])
    insert.run(`m-${sender}`, chat.id, later, sender);
  assert.equal(engine.loopRun(chat.id).wakes, 1);
  engine.queueEvent(chat.id, again());
  await engine.whenIdle();
  assert.equal(requests.length, 1);
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
});

test("a failed wake keeps its batch claimed without looping, and the next turn delivers it once", async (t) => {
  let fail = true;
  const requests = [];
  const engine = fixture(t, {
    transport: {
      async run({ messages }) {
        requests.push(messages);
        if (fail) throw Error("provider down");
        return "ok";
      },
    },
  }).open();
  const chat = engine.createChat();
  engine.queueEvent(chat.id, agentReply("Retry me", "payload"));
  await engine.whenIdle();
  assert.equal(requests.length, 1);
  assert.equal(engine.getChat(chat.id).status, "error");
  fail = false;
  await engine.send(chat.id, "try again");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].filter((m) => /Retry me/.test(m.content)).length, 1);
  assert.equal(inputs(engine)(chat.id).filter((m) => m.sender === "agent").length, 1);
  assert.equal(
    engine.db.prepare("SELECT count(*) AS n FROM events WHERE delivered_at IS NULL").get().n,
    0,
  );
});

test("a typed claim is not an automatic wake, including after restart", async (t) => {
  const { open } = fixture(t);
  let engine = open({
    transport: {
      async run() {
        return "ok";
      },
    },
  });
  const chat = engine.createChat();
  engine.insertEvent(chat.id, agentReply("Pending", "one"));
  await engine.send(chat.id, "typed");
  assert.equal(engine.loopRun(chat.id).wakes, 0);
  engine.close();
  engine = open({
    transport: {
      async run() {
        return "ok";
      },
    },
  });
  engine.queueEvent(chat.id, agentReply("Automatic", "two"));
  await engine.whenIdle();
  assert.equal(engine.loopRun(chat.id).wakes, 1);
  assert.equal(
    engine.getChat(chat.id).messages.find((m) => m.sender === "agent").eventLabel,
    'Reply from agent "Pending" (id a-Pending) (not from the user):',
  );
});

test("retrying a prior batch with fresh events preserves its original claim time, and counts as the one wake it was", async (t) => {
  let fail = true;
  const engine = fixture(t, {
    transport: {
      async run() {
        if (fail) throw Error("offline");
        return "ok";
      },
    },
  }).open();
  const chat = engine.createChat();
  engine.queueEvent(chat.id, agentReply("Old", "one"));
  await engine.whenIdle();
  const claimed = new Date(Date.now() - 2 * 864e5).toISOString();
  engine.db.prepare("UPDATE event_batches SET claimed_at=?").run(claimed);
  engine.insertEvent(chat.id, agentReply("New", "two"));
  fail = false;
  await engine.wake(chat.id);
  assert.deepEqual(
    engine.db
      .prepare("SELECT claimed_at AS at FROM event_batches")
      .all()
      .map((row) => row.at),
    [claimed],
    "one batch, claimed when it first was",
  );
  assert.equal(engine.loopRun(chat.id).wakes, 1);
  engine.queueEvent(chat.id, agentReply("Next", "three"));
  await engine.whenIdle();
  assert.equal(engine.loopRun(chat.id).wakes, 2);
});

test("a streamed reply reaches the window as deltas with their offset, never as the whole text again", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { FixtureChatEngine } = await import("./fixtures/engine.mjs");
  const parts = ["Hel", "lo", ", wor", "ld"];
  const engine = new FixtureChatEngine({
    dbPath: join(mkdtempSync(join(tmpdir(), "jai-delta-")), "c.sqlite"),
    routes: [{ id: "r", provider: "p", model: "m" }],
    retriever: null,
    transport: {
      run: async ({ onDelta }) => {
        for (const part of parts) onDelta(part);
      },
    },
  });
  const deltas = [];
  engine.on("change", (event) => {
    if (event.type === "delta") deltas.push(event);
  });
  const chat = engine.createChat("d");
  const done = await engine.send(chat.id, "hi");
  assert.deepEqual(
    deltas.map((d) => [d.delta, d.offset]),
    [
      ["Hel", 0],
      ["lo", 3],
      [", wor", 5],
      ["ld", 10],
    ],
  );
  assert.ok(deltas.every((d) => !("content" in d)));
  // A window that appends each delta at its offset ends with the stored reply.
  let text = "";
  for (const d of deltas) {
    assert.equal(text.length, d.offset);
    text += d.delta;
  }
  assert.equal(text, done.messages.at(-1).content);
  await engine.whenIdle();
  engine.close();
});
