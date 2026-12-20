import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createFakeBrowser } from "./fixtures/fake-browser.mjs";

// `stopTurn(chatId)` is the Browser strip's Stop: it stops what a chat is doing, whatever the chat is. An agent is stopped as `stopAgent`
// stops it; a chat loses only its current reply (its agents and background jobs go on), as `stopReply` stops it.

const route = { id: "test:fixture", provider: "test", model: "fixture" };
const hang = (signal) =>
  new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
  );
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("Timed out");
    await delay(5);
  }
};
/** A wait that fails the test instead of hanging it. */
const within = (promise, ms = 3000) =>
  Promise.race([
    promise,
    delay(ms).then(() => {
      throw new Error("Timed out");
    }),
  ]);
const said = (messages) => messages.findLast((m) => m.role === "user").content;
const kindOf = (definitions) => {
  const named = (name) => definitions.find((d) => d.name === name);
  return named("agent_start") ? "chat" : "agent";
};

/**
 * What a reply does to be a reply that browsed: a call of the browser tool (the fake has no page, so it answers with an error, which
 * is all the engine needs). A Stop from the Browser strip is for such a reply only.
 */
const browse = (tools) =>
  tools.call({ id: "browse", name: "browser", arguments: { action: "read" } });

/**
 * An engine over the fixture route that records what the host is told about chats that stopped, with a browser the host gave it. `dir`
 * is a folder that holds the database already: a second engine on it is what a restart is.
 */
function setup(t, { dir: given, ...options } = {}) {
  const dir = given ?? mkdtempSync(join(tmpdir(), "jai-stop-turn-"));
  const reports = [];
  const toolRegistry = createMacTools({
    workspaceRoot: dir,
    alternatives: {
      bash: [{ id: "fixture-bash", version: "1", execute: async () => ({ content: "ok" }) }],
    },
    selection: { bash: "fixture-bash@1" },
  });
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    toolRegistry,
    browser: createFakeBrowser({ pages: {} }).browser,
    onChatsStopped: (ids, reason) => reports.push({ ids: [...ids].sort(), reason }),
    ...options,
  });
  t.after(async () => {
    if (!engine.closed) {
      engine.interruptRuns();
      await engine.whenIdle();
      engine.close();
    }
    await toolRegistry.shutdown();
    if (!given) rmSync(dir, { recursive: true, force: true });
  });
  return { engine, reports, dir };
}
const assistant = (engine, id) =>
  engine.getChat(id).messages.findLast((m) => m.role === "assistant");
const insertAgent = (engine, id, parent, workState = "ready") =>
  engine.db
    .prepare(
      "INSERT INTO chats(id,title,role,parent_chat_id,work_state,outcome,created_at,updated_at,last_used_at) VALUES(?,?,'agent',?,?,'completed','x','x','x')",
    )
    .run(id, id, parent, workState);

test("a chat's reply is stopped where it is: it says Stopped., the send ends with those words, and the next send works", async (t) => {
  const entered = Promise.withResolvers();
  const { engine, reports } = setup(t, {
    transport: {
      async run({ messages, tools, signal }) {
        if (said(messages) !== "slow") return "fine";
        await browse(tools);
        entered.resolve();
        return hang(signal);
      },
    },
  });
  const chat = engine.createChat();
  const sending = engine.send(chat.id, "slow").then(
    (result) => ({ result }),
    (error) => ({ error: error.message }),
  );
  await within(entered.promise);
  const stopping = engine.stopTurn(chat.id);
  // Aborted and reported in the same turn of the event loop: a message queued behind this reply may start the next one at once, and a
  // host told late would mark that one stopped.
  assert.equal(engine.runs.get(chat.id).signal.aborted, true);
  assert.deepEqual(reports, [{ ids: [chat.id], reason: "stopped" }]);
  assert.equal(await stopping, true);
  const outcome = await sending;
  // The send ends with the words the reply carries, whichever way the model's wait ended, so the app can tell a Stop from a failure.
  assert.equal(outcome.error, "Stopped.");
  assert.deepEqual(
    [assistant(engine, chat.id).status, assistant(engine, chat.id).error],
    ["interrupted", "Stopped."],
  );
  assert.deepEqual(reports, [{ ids: [chat.id], reason: "stopped" }]);
  assert.equal(engine.runs.has(chat.id), false);
  await engine.send(chat.id, "again");
  assert.equal(assistant(engine, chat.id).content, "fine");
  assert.equal(assistant(engine, chat.id).status, "complete");
});

test("a plain chat stopped in the middle of a browser call: the call is interrupted, its signal aborts, the reply is interrupted and says Stopped.", async (t) => {
  const fake = createFakeBrowser({ pages: {} });
  const entered = Promise.withResolvers();
  let signalOfCall;
  const { engine, reports } = setup(t, {
    browser: (context) => ({
      ...fake.browser(context),
      open: () => {
        signalOfCall = context.signal;
        entered.resolve();
        return hang(context.signal);
      },
    }),
    transport: {
      async run({ messages, tools, signal }) {
        if (said(messages) !== "browse") return "fine";
        assert.ok(tools.definitions.some((d) => d.name === "browser"));
        await tools.call({
          id: "b",
          name: "browser",
          arguments: { action: "open", url: "https://example.com/" },
        });
        return hang(signal);
      },
    },
  });
  const chat = engine.createChat();
  const sending = engine.send(chat.id, "browse").catch(() => {});
  await within(entered.promise);
  assert.equal(signalOfCall.aborted, false);
  assert.equal(await engine.stopTurn(chat.id), true);
  await sending;
  assert.equal(signalOfCall.aborted, true, "the host's call ends with the turn");
  assert.deepEqual(
    engine.db
      .prepare("SELECT status FROM tool_calls WHERE name='browser'")
      .all()
      .map((row) => row.status),
    ["interrupted"],
  );
  assert.deepEqual(
    [assistant(engine, chat.id).status, assistant(engine, chat.id).error],
    ["interrupted", "Stopped."],
  );
  assert.deepEqual(
    fake.contexts.map((context) => [context.chatId, context.role]),
    [[chat.id, "chat"]],
  );
  assert.deepEqual(reports, [{ ids: [chat.id], reason: "stopped" }]);
  await engine.send(chat.id, "again");
  assert.equal(assistant(engine, chat.id).content, "fine");
});

test("stopping a chat's reply leaves the agents it started running, and reports only the chat", async (t) => {
  const entered = Promise.withResolvers();
  const { engine, reports } = setup(t, {
    transport: {
      async run({ messages, tools, signal }) {
        const kind = kindOf(tools.definitions);
        if (kind === "agent") return hang(signal);
        const text = said(messages);
        if (text === "start")
          await tools.call({
            id: "s",
            name: "agent_start",
            arguments: { brief: "Work", acceptance: "It is done." },
          });
        if (text === "slow") {
          await browse(tools);
          entered.resolve();
          return hang(signal);
        }
        return "ok";
      },
    },
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "start");
  const agent = engine.listAgents(chat.id)[0];
  await until(() => engine.runs.has(agent.id));
  const sending = engine.send(chat.id, "slow").catch(() => {});
  await within(entered.promise);
  assert.equal(await engine.stopTurn(chat.id), true);
  await sending;
  assert.equal(engine.runs.has(agent.id), true, "the agent below is not stopped");
  assert.equal(engine.runs.get(agent.id).signal.aborted, false);
  assert.deepEqual(reports, [{ ids: [chat.id], reason: "stopped" }]);
});

test("a message queued during a stopped reply waits, and Resume delivers it, once", async (t) => {
  const entered = Promise.withResolvers();
  const delivered = [];
  const { engine } = setup(t, {
    transport: {
      async run({ messages, tools, signal }) {
        const kind = kindOf(tools.definitions);
        if (kind === "agent") return hang(signal);
        const text = said(messages);
        if (text === "start")
          await tools.call({
            id: "s",
            name: "agent_start",
            arguments: { brief: "Work", acceptance: "It is done." },
          });
        if (text === "slow") {
          await browse(tools);
          entered.resolve();
          return hang(signal);
        }
        delivered.push(text);
        return "Follow-up delivered";
      },
    },
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "start");
  const sending = engine.send(chat.id, "slow").catch(() => {});
  await within(entered.promise);
  // A chat with agents queues what is typed during its reply.
  assert.equal((await engine.send(chat.id, "Queued steer")).queued, true);
  assert.equal(await engine.stopTurn(chat.id), true);
  await sending;
  // The Stop pauses the waiting message; Resume sends it.
  assert.equal(engine.getChat(chat.id).queuePaused, "stopped");
  engine.resumeQueue(chat.id);
  // Not whenIdle: the agent below goes on running.
  await until(() =>
    engine.getChat(chat.id).messages.some((m) => m.content === "Follow-up delivered"),
  );
  const messages = engine.getChat(chat.id).messages;
  assert.equal(messages.filter((m) => m.content === "Queued steer").length, 1);
  assert.ok(messages.some((m) => m.content === "Follow-up delivered"));
});

test("nothing running is not an error: stopTurn says false and reports nothing", async (t) => {
  const { engine, reports } = setup(t, { transport: { run: async () => "ok" } });
  const chat = engine.createChat();
  await engine.send(chat.id, "hello");
  assert.equal(await engine.stopTurn(chat.id), false);
  assert.deepEqual(reports, []);
});

test("a second Stop of the same reply says false and reports nothing more", async (t) => {
  const entered = Promise.withResolvers();
  const { engine, reports } = setup(t, {
    transport: {
      async run({ tools, signal }) {
        await browse(tools);
        entered.resolve();
        return hang(signal);
      },
    },
  });
  const chat = engine.createChat();
  const sending = engine.send(chat.id, "slow").catch(() => {});
  await within(entered.promise);
  assert.equal(await engine.stopTurn(chat.id), true);
  assert.equal(await engine.stopTurn(chat.id), false);
  await sending;
  assert.deepEqual(reports, [{ ids: [chat.id], reason: "stopped" }]);
});

test("stopTurn of a chat that does not exist is refused, and so is a bad id", async (t) => {
  const { engine, reports } = setup(t, { transport: { run: async () => "ok" } });
  await assert.rejects(engine.stopTurn("nobody"), /Chat not found/);
  await assert.rejects(engine.stopTurn(undefined), /Chat not found/);
  await assert.rejects(engine.stopTurn({}), /Chat not found/);
  // A value SQLite cannot bind (an array arrives from the window as one) says the same as one it can.
  await assert.rejects(engine.stopTurn(["a"]), /Chat not found/);
  assert.deepEqual(reports, []);
});

test("stopTurn of an agent is the agent's own Stop: it ends stopped, its starter is told, and what it was given is not run again after a restart", async (t) => {
  const entered = Promise.withResolvers();
  const seen = [];
  const transport = {
    async run({ messages, tools, signal }) {
      if (kindOf(tools.definitions) === "agent") {
        seen.push("agent");
        entered.resolve();
        return hang(signal);
      }
      seen.push(said(messages));
      if (said(messages) === "Start")
        await tools.call({
          id: "s",
          name: "agent_start",
          arguments: { brief: "Worker", acceptance: "Finish." },
        });
      return "ok";
    },
  };
  const { engine, reports, dir } = setup(t, { transport });
  const chat = engine.createChat();
  await engine.send(chat.id, "Start");
  await within(entered.promise);
  const [agent] = engine.listAgents(chat.id);
  assert.equal(await engine.stopTurn(agent.id), true);
  assert.equal(engine.runs.has(agent.id), false);
  assert.equal(engine.getChat(agent.id).outcome, "stopped");
  assert.deepEqual(reports, [{ ids: [agent.id], reason: "stopped" }]);
  await engine.whenIdle();
  assert.equal(seen.length, 3);
  assert.match(seen[2], /^Agent "Worker" \(id [0-9a-f-]+\) was stopped by the user/);
  assert.deepEqual(
    eventsOf(engine, agent.id).map((event) => [event.kind, Boolean(event.cancelled)]),
    [["agent_kickoff", true]],
    "the agent's Stop cancels what it had claimed",
  );
  engine.close();
  const after = setup(t, { dir, transport });
  after.engine.recover();
  await after.engine.whenIdle();
  assert.equal(seen.length, 3, "recovery starts no turn");
});

test("stopTurn of an agent that is not running goes through stopAgent as it did: it reports the agent stopped", async (t) => {
  const { engine, reports } = setup(t, { transport: { run: async () => "ok" } });
  const chat = engine.createChat();
  insertAgent(engine, "hidden", chat.id);
  assert.equal(await engine.stopTurn("hidden"), true);
  assert.deepEqual(reports, [{ ids: ["hidden"], reason: "stopped" }]);
});

test("chat: stopReply reports the chat stopped when it aborted the reply, and reports nothing when it did not", async (t) => {
  const entered = Promise.withResolvers();
  const { engine, reports } = setup(t, {
    transport: {
      async run({ signal }) {
        entered.resolve();
        return hang(signal);
      },
    },
  });
  const chat = engine.createChat();
  const sending = engine.send(chat.id, "slow").catch(() => {});
  await within(entered.promise);
  const replyId = engine.runs.get(chat.id).replyId;
  assert.equal(engine.stopReply(chat.id, "someone-else"), false);
  assert.deepEqual(reports, [], "a stale reply id aborts nothing and says nothing");
  assert.equal(engine.stopReply(chat.id, replyId), true);
  assert.deepEqual(reports, [{ ids: [chat.id], reason: "stopped" }]);
  assert.equal(engine.stopReply(chat.id, replyId), false);
  assert.equal(reports.length, 1);
  await sending;
});

/** A chat with a hidden agent below it, whose report is waiting: the chat's next turn is led by that report. */
function withReport(engine, id, content = "Report of the worker") {
  if (!engine.db.prepare("SELECT 1 FROM chats WHERE id='worker'").get())
    insertAgent(engine, "worker", id);
  engine.insertEvent(id, {
    kind: "agent_reply",
    sender: "agent",
    sourceId: "worker",
    payload: { title: "Worker", agentId: "worker", status: "completed", content },
  });
}
const batches = (engine, id) =>
  engine.db
    .prepare("SELECT stopped FROM event_batches WHERE chat_id=? ORDER BY rowid")
    .all(id)
    .map((row) => row.stopped);

for (const how of ["resume", "send"])
  test(`a chat's turn led by an agent's report and stopped is held: a wake does not redeliver it, and ${how === "resume" ? "Resume" : "the user's next message"} does`, async (t) => {
    const entered = Promise.withResolvers();
    const seen = [];
    const { engine } = setup(t, {
      transport: {
        async run({ messages, tools, signal }) {
          seen.push(JSON.stringify(messages).includes("Report of the worker"));
          if (seen.length > 1) return "Handled";
          await browse(tools);
          entered.resolve();
          return hang(signal);
        },
      },
    });
    const id = engine.createChat().id;
    withReport(engine, id);
    const woken = engine.wake(id);
    assert.ok(woken, "the report starts a turn");
    const ended = woken.catch(() => {});
    await within(entered.promise);
    assert.equal(await engine.stopTurn(id), true);
    await ended;
    await engine.whenIdle();
    assert.deepEqual(batches(engine, id), [1], "the batch is marked stopped");
    assert.equal(engine.wake(id), null, "a wake does not redeliver it");
    assert.equal(seen.length, 1);
    assert.equal(engine.getChat(id).inbox.waiting, "pending", "the report is still waiting");
    if (how === "resume") await engine.resumeInbox(id);
    else await engine.send(id, "go on");
    await engine.whenIdle();
    assert.deepEqual(seen, [true, true], "the report was delivered again");
    assert.deepEqual(batches(engine, id), [0]);
    assert.equal(engine.getChat(id).inbox.waiting, null);
  });

for (const how of ["a queued message", "an agent's report"])
  test(`a Stop that comes late, when the next reply of a chat (started by ${how}) has not browsed, stops nothing: false, no abort, no report, no hold`, async (t) => {
    const first = Promise.withResolvers(),
      gate = Promise.withResolvers(),
      second = Promise.withResolvers(),
      proceed = Promise.withResolvers(),
      third = Promise.withResolvers();
    let calls = 0;
    const { engine, reports } = setup(t, {
      transport: {
        async run({ tools, signal }) {
          const call = ++calls;
          if (call === 1) {
            await browse(tools);
            first.resolve();
            await gate.promise;
            return "done";
          }
          // The next reply: it works for a while without the tool, and then uses it.
          second.resolve();
          await proceed.promise;
          await browse(tools);
          third.resolve();
          return hang(signal);
        },
      },
    });
    const id = engine.createChat().id;
    const sending = engine.send(id, "one").catch(() => {});
    await within(first.promise);
    const replyOne = engine.runs.get(id).replyId;
    // What the strip's Stop was for ends, and the next reply starts before the Stop arrives.
    if (how === "a queued message") {
      insertAgent(engine, "worker", id);
      assert.equal((await engine.send(id, "two")).queued, true);
    } else withReport(engine, id);
    gate.resolve();
    await sending;
    await within(second.promise);
    assert.notEqual(engine.runs.get(id).replyId, replyOne, "this is the next reply");
    assert.equal(await engine.stopTurn(id), false, "it has not used the browser");
    assert.equal(engine.runs.get(id).signal.aborted, false, "and is not aborted");
    assert.deepEqual(reports, [], "and nothing is reported");
    assert.deepEqual(batches(engine, id), [0], "and no hold");
    // Once it has used the tool, the Stop is for it.
    proceed.resolve();
    await within(third.promise);
    assert.equal(await engine.stopTurn(id), true);
    assert.deepEqual(reports, [{ ids: [id], reason: "stopped" }]);
    assert.equal(engine.runs.has(id) && !engine.runs.get(id).signal.aborted, false);
    await until(() => !engine.runs.has(id));
  });

test("a Stop that comes before the typed message is stored does not end the send as Stopped.: the words were not taken, so they stay a draft", async (t) => {
  const { engine } = setup(t, { transport: { run: async () => "ok" } });
  const chat = engine.createChat();
  engine.saveDraft(chat.id, "my words");
  // An event of the chat's that has an attachment makes the turn wait for it before it stores the message.
  const event = engine.insertEvent(chat.id, {
    kind: "user_reply",
    sender: "user",
    payload: { content: "earlier" },
  });
  const row = {
    id: "att",
    chat_id: chat.id,
    event_id: event,
    filename: "f.txt",
    kind: "text",
    status: "ready",
  };
  for (const column of engine.db.prepare("PRAGMA table_info(attachments)").all())
    if (column.notnull && column.dflt_value === null && !(column.name in row))
      row[column.name] = /INT/.test(column.type) ? 0 : "x";
  engine.db.exec("PRAGMA foreign_keys=OFF");
  engine.db
    .prepare(
      `INSERT INTO attachments(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => "?")})`,
    )
    .run(...Object.values(row));
  const hold = Promise.withResolvers();
  engine.attachments.awaitReady = () => hold.promise;
  const sending = engine.send(chat.id, "my words").then(
    () => ({}),
    (error) => ({ error: error.message }),
  );
  await until(() => engine.runs.has(chat.id));
  assert.equal(engine.stopReply(chat.id, engine.runs.get(chat.id).replyId), true);
  const outcome = await sending;
  hold.resolve();
  assert.ok(outcome.error, "the send failed");
  assert.notEqual(outcome.error, "Stopped.", "and does not say the words were answered");
  assert.equal(
    engine.getChat(chat.id).messages.some((m) => m.content === "my words"),
    false,
    "they were not stored",
  );
  assert.equal(engine.getChat(chat.id).draft, "my words", "and the draft is where it was");
});

test("a plain chat deleted with Undo in the middle of its reply keeps the words the user sent, says Stopped., and puts nothing back as a draft", async (t) => {
  const entered = Promise.withResolvers();
  const { engine, reports } = setup(t, {
    undoDeleteMs: 60_000,
    transport: {
      async run({ signal }) {
        entered.resolve();
        return hang(signal);
      },
    },
  });
  const chat = engine.createChat();
  const sending = engine.send(chat.id, "keep these words").then(
    () => ({}),
    (error) => ({ error: error.message }),
  );
  await within(entered.promise);
  await engine.scheduleChatDelete(chat.id);
  assert.equal((await sending).error, "Stopped.");
  engine.undoChatDelete(chat.id);
  const back = engine.getChat(chat.id);
  assert.deepEqual(
    back.messages.map((m) => [m.role, m.content, m.status]),
    [
      ["user", "keep these words", "complete"],
      ["assistant", "", "interrupted"],
    ],
  );
  assert.equal(back.draft, "");
  assert.deepEqual(reports, [{ ids: [chat.id], reason: "scheduled" }]);
});

test("a restart keeps the hold on a plain chat's stopped report-led turn: nothing is delivered again by itself, a new report waits with it, and Resume delivers both", async (t) => {
  const entered = Promise.withResolvers();
  const before = setup(t, {
    transport: {
      async run({ tools, signal }) {
        await browse(tools);
        entered.resolve();
        return hang(signal);
      },
    },
  });
  const id = before.engine.createChat().id;
  // Distinct names: three like reports from one agent would be held by the loop check.
  withReport(before.engine, id, "REPORT-A");
  const woken = before.engine.wake(id).catch(() => {});
  await within(entered.promise);
  assert.equal(await before.engine.stopTurn(id), true);
  await woken;
  await before.engine.whenIdle();
  before.engine.close();
  // The app starts again on the same database.
  const seen = [];
  const after = setup(t, {
    dir: before.dir,
    transport: {
      async run({ messages }) {
        const text = JSON.stringify(messages);
        seen.push(["REPORT-A", "REPORT-B", "REPORT-C"].filter((report) => text.includes(report)));
        return "ok";
      },
    },
  });
  after.engine.recover();
  await after.engine.whenIdle();
  assert.deepEqual(seen, [], "recovery does not deliver the held report");
  withReport(after.engine, id, "REPORT-B");
  after.engine.wakeSoon(id);
  await after.engine.whenIdle();
  assert.deepEqual(seen, [], "a report that comes after waits with it");
  assert.equal(after.engine.getChat(id).inbox.waiting, "pending");
  await after.engine.resumeInbox(id);
  await after.engine.whenIdle();
  assert.deepEqual(seen, [["REPORT-A", "REPORT-B"]], "Resume delivers both, once");
  withReport(after.engine, id, "REPORT-C");
  after.engine.wakeSoon(id);
  await after.engine.whenIdle();
  assert.equal(seen.length, 2, "and the chat wakes by itself again");
  assert.ok(seen[1].includes("REPORT-C"));
});

// A Stop of a chat's turn settles what the user said that the turn was answering. A message they stopped does
// not come back: not at the next start, and not with a report or the next message they type.

/** Whether the last user message of a request starts with `text`: a report or a message in the same batch is joined to it. */
const startsWith = (messages, text) => said(messages).startsWith(text);
const eventsOf = (engine, id) =>
  engine.db
    .prepare(
      "SELECT kind,sender,batch_id AS batch,claimed_at AS claimed,delivered_at AS delivered,cancelled_at AS cancelled FROM events WHERE chat_id=? ORDER BY rowid",
    )
    .all(id);
const undelivered = (engine, id) =>
  eventsOf(engine, id).filter((event) => !event.delivered && !event.cancelled);
const batchOfMessage = (engine, content) =>
  engine.db.prepare("SELECT batch_id AS batch FROM messages WHERE content=?").get(content)?.batch;

/**
 * A chat whose reply to FIRST is stopped, and whose next turn, led by QUEUED, which the user typed while FIRST ran and resumed after
 * the Stop, is stopped too.
 * The model answers every call after `state.calm` is set. A plain chat queues what is typed during its reply only while it has an
 * agent below it, so it gets one that does nothing.
 */
async function stoppedQueuedTurn(t, { attach = false } = {}) {
  const seen = [];
  const state = { calm: false };
  const entered = { FIRST: Promise.withResolvers(), QUEUED: Promise.withResolvers() };
  const transport = {
    async run({ messages, tools, signal }) {
      seen.push(said(messages));
      const hold = Object.keys(entered).find((text) => startsWith(messages, text));
      if (state.calm || !hold) return "ok";
      await browse(tools);
      entered[hold].resolve();
      return hang(signal);
    },
  };
  const before = setup(t, { transport });
  const { engine } = before;
  const id = engine.createChat().id;
  insertAgent(engine, "worker", id);
  const sending = engine.send(id, "FIRST").catch(() => {});
  await within(entered.FIRST.promise);
  const file = attach
    ? await engine.addDraftAttachment(id, { filename: "note.txt", bytes: Buffer.from("NOTE") })
    : null;
  assert.equal(
    (await engine.send(id, "QUEUED", "automatic", { attachmentIds: file ? [file.id] : undefined }))
      .queued,
    true,
  );
  assert.equal(await engine.stopTurn(id), true);
  await sending;
  // The Stop pauses the message typed during the reply; Resume sends it, leading the next turn by itself, and the user stops that one too.
  assert.equal(engine.getChat(id).queuePaused, "stopped");
  engine.resumeQueue(id);
  await within(entered.QUEUED.promise);
  assert.equal(await engine.stopTurn(id), true);
  await until(() => !engine.runs.has(id));
  await engine.whenIdle();
  assert.deepEqual(seen, ["FIRST", "QUEUED"]);
  return { ...before, id, seen, state, transport, file };
}

test("a chat's turn led by a queued message and stopped is not sent again after a restart: no turn starts, and the next message goes by itself", async (t) => {
  const { engine, dir, id, seen, state, transport } = await stoppedQueuedTurn(t);
  engine.close();
  state.calm = true;
  const after = setup(t, { dir, transport });
  after.engine.recover();
  await after.engine.whenIdle();
  assert.deepEqual(seen, ["FIRST", "QUEUED"], "recovery starts no turn");
  await after.engine.send(id, "NEXT");
  assert.deepEqual(seen, ["FIRST", "QUEUED", "NEXT"]);
  assert.equal(
    batchOfMessage(after.engine, "NEXT"),
    null,
    "the next message starts a batch of its own: the first attempt",
  );
  assert.equal(
    after.engine.getChat(id).messages.filter((m) => m.content === "QUEUED").length,
    1,
    "and the message is in the transcript once",
  );
  assert.deepEqual(undelivered(after.engine, id), [], "the message the user stopped is settled");
});

test("a chat's turn led by a queued message with a file and stopped is not sent again after a restart, and the file stays with the message", async (t) => {
  const { engine, dir, id, seen, state, transport, file } = await stoppedQueuedTurn(t, {
    attach: true,
  });
  engine.close();
  state.calm = true;
  const after = setup(t, { dir, transport });
  after.engine.recover();
  await after.engine.whenIdle();
  assert.deepEqual(seen, ["FIRST", "QUEUED"], "recovery starts no turn");
  const message = after.engine.getChat(id).messages.find((m) => m.content === "QUEUED");
  assert.deepEqual(
    {
      ...after.engine.db
        .prepare("SELECT message_id AS message, event_id AS event FROM attachments WHERE id=?")
        .get(file.id),
    },
    { message: message.id, event: null },
    "the file belongs to the message alone, as it does once a reply has been delivered",
  );
  assert.deepEqual(undelivered(after.engine, id), []);
});

test("a report that comes after a chat's stopped, queued message waits for the chat's turn alone: the message is not sent again with it", async (t) => {
  const { engine, id, seen, state } = await stoppedQueuedTurn(t);
  state.calm = true;
  withReport(engine, id, "REPORT");
  engine.wakeSoon(id);
  await engine.whenIdle();
  assert.equal(seen.length, 3, "the report starts one turn");
  assert.match(seen[2], /REPORT/);
  const [queued, report] = eventsOf(engine, id);
  assert.deepEqual([queued.kind, report.kind], ["user_reply", "agent_reply"]);
  assert.notEqual(report.batch, queued.batch, "the report is a batch of its own");
  assert.equal(
    engine.db.prepare("SELECT user_led AS led FROM event_batches WHERE id=?").get(report.batch).led,
    0,
    "which the user did not lead",
  );
  assert.deepEqual(undelivered(engine, id), []);
});

test("the next message a user types after a chat's turn led by a queued message was stopped goes without sending the old one again", async (t) => {
  const { engine, id, seen, state } = await stoppedQueuedTurn(t);
  state.calm = true;
  await engine.send(id, "NEXT");
  assert.deepEqual(seen, ["FIRST", "QUEUED", "NEXT"]);
  assert.equal(
    batchOfMessage(engine, "NEXT"),
    null,
    "it starts a batch of its own, not the stopped one's second attempt",
  );
  assert.equal(engine.db.prepare("SELECT count(*) AS n FROM event_batches").get().n, 1);
  assert.deepEqual(undelivered(engine, id), []);
});

test("a chat's turn that continues a checkpoint and is stopped does not continue again after a restart, or with the next message", async (t) => {
  const seen = [];
  const state = { calm: false };
  const entered = Promise.withResolvers();
  const transport = {
    async run({ messages, tools, signal }) {
      seen.push(said(messages));
      if (state.calm) return "ok";
      // The first turn ends at its context budget; the turn that continues it uses the browser and is stopped.
      if (seen.length === 1) return { content: "Checkpoint: half done", checkpoint: true };
      await browse(tools);
      entered.resolve();
      return hang(signal);
    },
  };
  const { engine, dir } = setup(t, { transport });
  const id = engine.createChat().id;
  await engine.send(id, "FIRST");
  await within(entered.promise);
  assert.equal(await engine.stopTurn(id), true);
  await until(() => !engine.runs.has(id));
  await engine.whenIdle();
  assert.equal(seen.length, 2, "the checkpoint was continued once");
  engine.close();
  state.calm = true;
  const after = setup(t, { dir, transport });
  after.engine.recover();
  await after.engine.whenIdle();
  assert.equal(seen.length, 2, "recovery starts no turn");
  await after.engine.send(id, "NEXT");
  assert.equal(seen.length, 3);
  assert.equal(seen[2], "NEXT");
  assert.equal(batchOfMessage(after.engine, "NEXT"), null);
  assert.deepEqual(
    eventsOf(after.engine, id).map((event) => [event.kind, Boolean(event.delivered)]),
    [["checkpoint", true]],
    "the continuation the user stopped is settled",
  );
});

test("a chat's turn led by the user's answer to a question and stopped is not sent again after a restart, or with the next message", async (t) => {
  const seen = [];
  const state = { calm: false };
  const entered = Promise.withResolvers();
  const transport = {
    async run({ messages, tools, signal }) {
      seen.push(said(messages));
      if (state.calm) return "ok";
      if (seen.length === 1) {
        await tools.call({
          id: "question",
          name: "ask_user",
          arguments: { question: "Pick?", options: ["A", "B"], recommended: 1 },
        });
        return "Asked";
      }
      await browse(tools);
      entered.resolve();
      return hang(signal);
    },
  };
  const { engine, dir } = setup(t, { transport });
  const id = engine.createChat().id;
  await engine.send(id, "FIRST");
  assert.equal(engine.getChat(id).decision.question, "Pick?");
  const answering = engine.send(id, "my own answer").then(
    () => ({}),
    (error) => ({ error: error.message }),
  );
  await within(entered.promise);
  assert.match(seen[1], /my own answer/);
  assert.equal(await engine.stopTurn(id), true);
  assert.equal((await answering).error, "Stopped.");
  await until(() => !engine.runs.has(id));
  await engine.whenIdle();
  engine.close();
  state.calm = true;
  const after = setup(t, { dir, transport });
  after.engine.recover();
  await after.engine.whenIdle();
  assert.equal(seen.length, 2, "recovery starts no turn");
  await after.engine.send(id, "NEXT");
  assert.deepEqual(seen.slice(2), ["NEXT"]);
  assert.equal(batchOfMessage(after.engine, "NEXT"), null);
  assert.deepEqual(
    eventsOf(after.engine, id).map((event) => [event.kind, Boolean(event.delivered)]),
    [["decision_answered", true]],
    "the answer the user stopped is settled",
  );
  assert.equal(after.engine.db.prepare("SELECT state FROM decisions").get().state, "answered");
});

/** What the model is told of the agent's report in these tests: the same whether the report is held or fresh. */
const REPORT_TEXT =
  'Agent "Worker" (id worker) reports it completed its brief (not from the user). Its reply:\nREPORT';

/**
 * A chat whose turn took an agent's report in one batch with something the user stopped, and was stopped. `kind` is what shares the
 * batch with the report: "message" (QUEUED, typed during the first reply, which ends normally), "report-first" (the same, but the
 * report came before it), "file" (QUEUED with a file that says NOTE) or "checkpoint" (the continuation of a first reply that ended
 * at its context budget). `calls` holds what the model was told of each turn.
 */
async function stoppedMixedTurn(t, kind) {
  const calls = [];
  const state = { calm: false };
  const entered = [Promise.withResolvers(), Promise.withResolvers()];
  const gate = Promise.withResolvers();
  const transport = {
    async run({ messages, tools, signal }) {
      const last = messages.findLast((m) => m.role === "user");
      calls.push({ said: last.content, wire: JSON.stringify(last) });
      const n = calls.length;
      if (state.calm || n > 2) return "ok";
      await browse(tools);
      entered[n - 1].resolve();
      if (n === 1) {
        await gate.promise;
        return kind === "checkpoint"
          ? { content: "Checkpoint: half done", checkpoint: true }
          : "ok";
      }
      return hang(signal);
    },
  };
  const before = setup(t, { transport });
  const { engine } = before;
  const id = engine.createChat().id;
  insertAgent(engine, "worker", id);
  const sending = engine.send(id, "FIRST").catch(() => {});
  await within(entered[0].promise);
  // The first turn ends normally and the next turn takes both in one batch: the report with the oldest waiting message, or with the
  // checkpoint the first turn ends with. (A Stop of the first turn would pause the message, and the report would go alone.)
  if (kind === "checkpoint") {
    withReport(engine, id, "REPORT");
    gate.resolve();
    await sending;
  } else {
    const file =
      kind === "file"
        ? await engine.addDraftAttachment(id, { filename: "note.txt", bytes: Buffer.from("NOTE") })
        : null;
    if (kind === "report-first") withReport(engine, id, "REPORT");
    assert.equal(
      (
        await engine.send(id, "QUEUED", "automatic", {
          attachmentIds: file ? [file.id] : undefined,
        })
      ).queued,
      true,
    );
    if (kind !== "report-first") withReport(engine, id, "REPORT");
    gate.resolve();
    await sending;
  }
  await within(entered[1].promise);
  assert.ok(calls[1].said.includes(REPORT_TEXT), "the batch holds the report");
  // The automatic wakes the chat's run has counted (the loop check's), with the batch running: what a Stop must leave as it is.
  const charged = engine.loopRun(id).wakes;
  assert.equal(await engine.stopTurn(id), true);
  await until(() => !engine.runs.has(id));
  await engine.whenIdle();
  return { ...before, id, calls, state, transport, charged };
}

for (const kind of ["message", "report-first", "file", "checkpoint"])
  for (const how of ["resume", "send"])
    for (const restart of kind === "message" ? [true, false] : [true])
      test(`a chat's turn that took a report with ${kind === "checkpoint" ? "a checkpoint" : kind === "file" ? "a queued message with a file" : kind === "report-first" ? "a queued message that came after it" : "a queued message"} and was stopped: it is settled, the report is held in a batch of its own, and ${how === "resume" ? "Resume" : "the user's next message"}${restart ? " after a restart" : ""} sends the report without it`, async (t) => {
        const { engine, dir, id, calls, state, transport, charged } = await stoppedMixedTurn(
          t,
          kind,
        );
        const settled = kind === "checkpoint" ? "checkpoint" : "user_reply";
        const events = eventsOf(engine, id);
        assert.deepEqual(
          events.map((event) => [event.kind, Boolean(event.delivered)]),
          kind === "checkpoint"
            ? [
                ["agent_reply", false],
                ["checkpoint", true],
              ]
            : kind === "report-first"
              ? [
                  ["agent_reply", false],
                  ["user_reply", true],
                ]
              : [
                  ["user_reply", true],
                  ["agent_reply", false],
                ],
          "what the user stopped is settled and the report is held",
        );
        const [settledEvent, reportEvent] = [
          events.find((event) => event.kind === settled),
          events.find((event) => event.kind === "agent_reply"),
        ];
        assert.notEqual(reportEvent.batch, settledEvent.batch, "the report has a batch of its own");
        assert.deepEqual(
          [reportEvent.batch, settledEvent.batch].map((batch) => ({
            ...engine.db
              .prepare("SELECT user_led AS led, stopped FROM event_batches WHERE id=?")
              .get(batch),
          })),
          [
            { led: kind === "checkpoint" ? 0 : 1, stopped: 1 },
            { led: 1, stopped: 0 },
          ],
          "the report's batch is held and as it was, and the batch the user's inputs moved to is the user's",
        );
        // A turn the user led is not an automatic wake, and a turn that was is counted once, as it was without the split.
        assert.equal(charged, kind === "checkpoint" ? 1 : 0);
        assert.equal(engine.loopRun(id).wakes, charged);
        assert.equal(engine.wake(id), null, "a wake does not redeliver the report");
        assert.equal(engine.getChat(id).inbox.waiting, "pending");
        // The held batch has no message of the user's now: its origin is the report's own, not the message the user stopped.
        assert.equal(engine.batchOrigin(reportEvent.batch), null);
        const turns = calls.length;
        const now = restart
          ? (() => {
              engine.close();
              state.calm = true;
              return setup(t, { dir, transport }).engine;
            })()
          : engine;
        state.calm = true;
        if (restart) {
          now.recover();
          await now.whenIdle();
          assert.equal(calls.length, turns, "recovery starts no turn");
          assert.equal(now.getChat(id).inbox.waiting, "pending");
        }
        if (how === "resume") await now.resumeInbox(id);
        else await now.send(id, "go on");
        await now.whenIdle();
        assert.equal(calls.length, turns + 1, "one turn delivers the report");
        // The message the user stopped is not in what the model is told now: it went out with the turn that was stopped.
        assert.equal(
          calls[turns].said,
          how === "resume" ? REPORT_TEXT : `${REPORT_TEXT}\n\nMessage from the user:\ngo on`,
        );
        for (const gone of ["QUEUED", "NOTE", "context budget"])
          assert.equal(
            calls[turns].wire.includes(gone),
            false,
            `${gone} is not in the last message`,
          );
        assert.deepEqual(undelivered(now, id), []);
        // The user's message starts the run over; Resume does not, and the delivery adds nothing either way.
        assert.equal(
          now.loopRun(id).wakes,
          how === "send" ? 0 : charged,
          "and the report's delivery adds nothing",
        );
        assert.deepEqual(
          now.db
            .prepare("SELECT stopped FROM event_batches ORDER BY rowid")
            .all()
            .map((row) => row.stopped),
          [0, 0],
        );
      });

for (const how of ["resume", "send"])
  test(`a chat's turn that took a report and the message the user typed, and was stopped: the message is not sent again with the report on ${how === "resume" ? "Resume" : "the next message"}`, async (t) => {
    const calls = [];
    const state = { calm: false };
    const entered = Promise.withResolvers();
    const transport = {
      async run({ messages, tools, signal }) {
        calls.push(said(messages));
        if (state.calm) return "ok";
        await browse(tools);
        entered.resolve();
        return hang(signal);
      },
    };
    const { engine, dir } = setup(t, { transport });
    const id = engine.createChat().id;
    withReport(engine, id, "REPORT");
    // The user's message starts the turn and takes the waiting report with it.
    const sending = engine.send(id, "TYPED").catch(() => {});
    await within(entered.promise);
    assert.equal(calls[0], `${REPORT_TEXT}\n\nMessage from the user:\nTYPED`);
    assert.equal(await engine.stopTurn(id), true);
    await sending;
    await engine.whenIdle();
    assert.notEqual(
      batchOfMessage(engine, "TYPED"),
      eventsOf(engine, id)[0].batch,
      "the message is no longer in the report's batch",
    );
    engine.close();
    state.calm = true;
    const after = setup(t, { dir, transport });
    after.engine.recover();
    await after.engine.whenIdle();
    assert.equal(calls.length, 1, "recovery starts no turn");
    if (how === "resume") await after.engine.resumeInbox(id);
    else await after.engine.send(id, "go on");
    await after.engine.whenIdle();
    assert.equal(calls.length, 2);
    assert.equal(
      calls[1],
      how === "resume" ? REPORT_TEXT : `${REPORT_TEXT}\n\nMessage from the user:\ngo on`,
    );
    assert.deepEqual(undelivered(after.engine, id), []);
  });

/** A transport whose every turn uses the browser and waits for the user's Stop; each call has a promise that says it started. */
function alwaysHeld(calls = 5) {
  const entered = Array.from({ length: calls }, () => Promise.withResolvers());
  let n = 0;
  return {
    entered,
    transport: {
      async run({ tools, signal }) {
        const call = n++;
        await browse(tools);
        entered[call].resolve();
        return hang(signal);
      },
    },
  };
}

test("a chat's turn the user led by typing, while a report waited, and stopped, is not an automatic wake", async (t) => {
  const { entered, transport } = alwaysHeld();
  const { engine } = setup(t, { transport });
  const id = engine.createChat().id;
  withReport(engine, id, "REPORT");
  assert.equal(engine.loopRun(id).wakes, 0);
  const sending = engine.send(id, "T").catch(() => {});
  await within(entered[0].promise);
  assert.equal(engine.loopRun(id).wakes, 0, "the user led it");
  assert.equal(await engine.stopTurn(id), true);
  await sending;
  await engine.whenIdle();
  assert.equal(engine.loopRun(id).wakes, 0, "and the Stop counts nothing");
});

test("a chat's report-led turn that was stopped is one automatic wake, and the messages the user types and stops after it start the run over and count nothing", async (t) => {
  const { entered, transport } = alwaysHeld();
  const { engine } = setup(t, { transport });
  const id = engine.createChat().id;
  withReport(engine, id, "REPORT");
  const woken = engine.wake(id).catch(() => {});
  await within(entered[0].promise);
  assert.equal(engine.loopRun(id).wakes, 1, "the report's own turn");
  assert.equal(await engine.stopTurn(id), true);
  await woken;
  await engine.whenIdle();
  assert.equal(engine.loopRun(id).wakes, 1);
  for (const [n, text] of ["GO1", "GO2", "GO3"].entries()) {
    const sending = engine.send(id, text).catch(() => {});
    await within(entered[n + 1].promise);
    assert.equal(await engine.stopTurn(id), true);
    await sending;
    await engine.whenIdle();
    assert.equal(engine.loopRun(id).wakes, 0, `${text} was the user's, and starts the run over`);
  }
  assert.deepEqual(
    undelivered(engine, id).map((event) => event.kind),
    ["agent_reply"],
    "the report is held",
  );
});

test("a message a chat's turn took in while it ran, and that was stopped, is not sent again after a restart", async (t) => {
  const seen = [];
  const state = { calm: false };
  const entered = Promise.withResolvers();
  const taken = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const transport = {
    async run({ messages, tools, signal, pollSteering }) {
      seen.push(said(messages));
      if (state.calm) return "ok";
      await browse(tools);
      entered.resolve();
      await gate.promise;
      // The model's next round takes in what the user typed meanwhile.
      assert.deepEqual(pollSteering(), ["STEER"]);
      taken.resolve();
      return hang(signal);
    },
  };
  const { engine, dir } = setup(t, { transport });
  const id = engine.createChat().id;
  insertAgent(engine, "worker", id);
  const sending = engine.send(id, "FIRST").catch(() => {});
  await within(entered.promise);
  assert.equal((await engine.send(id, "STEER", undefined, { now: true })).queued, true);
  gate.resolve();
  await within(taken.promise);
  assert.equal(await engine.stopTurn(id), true);
  await sending;
  await engine.whenIdle();
  engine.close();
  state.calm = true;
  const after = setup(t, { dir, transport });
  after.engine.recover();
  await after.engine.whenIdle();
  assert.deepEqual(seen, ["FIRST"], "recovery starts no turn");
  assert.deepEqual(undelivered(after.engine, id), [], "the message the user stopped is settled");
  await after.engine.send(id, "NEXT");
  assert.deepEqual(seen, ["FIRST", "NEXT"]);
});
