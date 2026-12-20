// Step 1 of docs/desktop-performance-plan.md: chat summaries for the whole list in a few statements, and the text of a streaming reply
// written in batches (STREAM_LIMITS) instead of once per delta.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { STREAM_LIMITS } from "../src/index.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";

const route = { id: "one", provider: "test", model: "model", account: "account" };

function open(t, { limits, transport, undoDeleteMs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "scale-perf-"));
  const dbPath = join(dir, "test.sqlite");
  const engine = new FixtureChatEngine({
    dbPath,
    transport: transport ?? { routes: async () => [route], run: async () => "ok" },
    limits,
    undoDeleteMs,
  });
  t.after(() => {
    try {
      engine.close();
    } catch {
      /* closed by the test, or a run still ending */
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, dbPath, dir };
}

// ---- Summaries ----------------------------------------------------------------------------------------------------------------------

/** Counts the statements an engine prepares and the db.exec calls it makes while `fn` runs. */
function countStatements(engine, fn) {
  let prepares = 0,
    execs = 0;
  const prepare = engine.db.prepare,
    exec = engine.db.exec;
  engine.db.prepare = (sql) => (prepares++, prepare.call(engine.db, sql));
  engine.db.exec = (sql) => (execs++, exec.call(engine.db, sql));
  try {
    fn();
  } finally {
    delete engine.db.prepare;
    delete engine.db.exec;
  }
  return { prepares, execs };
}

/**
 * `count` chats, and the cases a summary has to get right: a chat in a folder with agents' reports waiting, one of them unverified, and
 * an agent whose result is unverified; a chat with an open question; and a chat with queued work. The same cases at any size.
 */
async function populate(engine, count) {
  const now = new Date().toISOString();
  for (let i = 0; i < count; i++) engine.createChat(`Chat ${i}`);
  const [folder] = (await engine.createFolder("Launch")).folders;
  const starter = engine.createChat("Starter", { folderId: folder.id });
  const agent = (id, outcome) =>
    engine.db
      .prepare(
        "INSERT INTO chats(id,title,role,parent_chat_id,work_state,outcome,result_summary,created_at,updated_at) VALUES(?,?,'agent',?,'ready',?,?,?,?)",
      )
      .run(id, id, starter.id, outcome, `Result of ${id}`, now, now);
  agent("reporting", "unreported");
  agent("unverified", "unreported");
  agent("verified", "completed");
  const asking = engine.createChat("Asking").id;
  engine.db
    .prepare(
      "INSERT INTO decisions(id,chat_id,question,options,recommended,state,created_at) VALUES('d1',?,'Which one?',?,1,'open',?)",
    )
    .run(asking, JSON.stringify(["A", "B"]), now);
  const report = (id, source, content, status) =>
    engine.db
      .prepare(
        "INSERT INTO events(id,chat_id,kind,sender,source_id,payload,created_at) VALUES(?,?,'agent_reply','agent',?,?,?)",
      )
      .run(id, starter.id, source, JSON.stringify({ content, status }), now);
  report("r1", "verified", "A report that is long ".repeat(30), "completed");
  report("r2", "reporting", "An unverified report", "unreported");
  const queued = engine.createChat("Has events").id;
  engine.db
    .prepare(
      "INSERT INTO events(id,chat_id,kind,sender,payload,created_at) VALUES('q1',?,'user_reply','user',?,?)",
    )
    .run(queued, JSON.stringify({ content: "hi" }), now);
  return { folder, starter, asking, queued };
}

const SUMMARY_FIELDS = [
  "createdAt",
  "decision",
  "draft",
  "folderId",
  "id",
  "inbox",
  "lastUsedAt",
  "outcome",
  "parentChatId",
  "position",
  "preferredEffort",
  "preferredRoute",
  "resultSummary",
  "role",
  "status",
  "title",
  "updatedAt",
  "workState",
  "workspacePath",
];

/** Every summary equals what getChat() returns for the chat, field by field, and its list row equals listChats()'s. */
function assertParity(engine) {
  const summaries = engine.listChatSummaries();
  const rows = engine.listChats();
  assert.deepEqual(
    summaries.map((s) => s.id),
    rows.map((r) => r.id),
    "the same chats in the same order as listChats()",
  );
  for (const summary of summaries) {
    assert.deepEqual(Object.keys(summary).sort(), SUMMARY_FIELDS, `fields of ${summary.title}`);
    const chat = engine.getChat(summary.id);
    for (const field of SUMMARY_FIELDS) {
      if (field === "position") continue;
      assert.deepEqual(summary[field], chat[field], `${summary.title}: ${field}`);
    }
    assert.deepEqual(
      Object.fromEntries(Object.keys(rows[0]).map((k) => [k, summary[k]])),
      { ...rows.find((r) => r.id === summary.id) },
      `${summary.title}: the row of listChats()`,
    );
  }
  return summaries;
}

test("listChatSummaries prepares the same few statements for 20 chats as for 200", async (t) => {
  const counts = [];
  for (const n of [20, 200]) {
    const { engine } = open(t);
    await populate(engine, n);
    let summaries;
    const used = countStatements(engine, () => (summaries = engine.listChatSummaries()));
    assert.equal(
      summaries.length,
      n + 3,
      "the chats, the one with agents, the one that asks and the one with events (not the agents)",
    );
    counts.push(used);
  }
  assert.deepEqual(counts[0], counts[1]);
  assert.ok(counts[1].prepares <= 8, `${counts[1].prepares} statements`);
  assert.equal(counts[1].execs, 0);
  // A getChat() for each of the chats is many times that.
  const { engine } = open(t);
  await populate(engine, 20);
  const boot = countStatements(engine, () => {
    for (const row of engine.listChats()) engine.getChat(row.id);
  });
  assert.ok(
    boot.prepares > 10 * counts[0].prepares,
    `${boot.prepares} for listChats and a getChat for each`,
  );
});

test("a summary equals getChat() for a plain chat, one with agents' reports, one with a question and one with queued work", async (t) => {
  const { engine } = open(t);
  const { folder, starter, asking, queued } = await populate(engine, 5);
  const summaries = assertParity(engine);
  const get = (id) => summaries.find((s) => s.id === id);
  assert.ok(get(queued));
  assert.equal(get(starter.id).folderId, folder.id);
  assert.deepEqual(
    get(starter.id).inbox.items.map((i) => [i.kind, i.id]),
    [
      ["report", "r1"],
      ["unverified", "r2"],
      ["unverified", "unverified"],
    ],
    "reports, then unverified agents that have none waiting, as getChat() orders them",
  );
  assert.equal(get(starter.id).inbox.waiting, "pending");
  assert.equal(get(starter.id).inbox.items[0].detail.length, 300);
  assert.equal(get(asking).decision.question, "Which one?");
  assert.deepEqual(get(asking).decision.options, ["A", "B"]);
  assert.equal(get(asking).inbox.waiting, null);
});

test("a summary says what a chat with reports is waiting for: a running turn, the loop check, or nothing yet", async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const entered = Promise.withResolvers();
  const { engine } = open(t, {
    limits: { loopRepeats: 2, loopCheckAfter: 1 },
    transport: {
      routes: async () => [route],
      run: async () => {
        entered.resolve();
        await gate;
        return "ok";
      },
    },
  });
  const { starter } = await populate(engine, 2);
  const waiting = () => assertParity(engine).find((s) => s.id === starter.id).inbox.waiting;
  assert.equal(waiting(), "pending");
  // The same agent's stuck report again, since the user last spoke (never): the second of two holds the chat's reports.
  const at = (ms) => new Date(Date.now() + ms).toISOString();
  const again = () =>
    engine.db
      .prepare(
        "INSERT INTO events(id,chat_id,kind,sender,source_id,payload,created_at) VALUES('r3',?,'agent_reply','agent','reporting',?,?)",
      )
      .run(
        starter.id,
        JSON.stringify({ content: "An unverified report", status: "unreported" }),
        at(1000),
      );
  again();
  assert.equal(waiting(), "loop");
  // A message from the user after it starts the run over: what was delivered before it no longer counts.
  engine.db.prepare("UPDATE events SET delivered_at=? WHERE id='r3'").run(at(1500));
  engine.db
    .prepare(
      "INSERT INTO messages(id,chat_id,role,content,status,created_at,sender) VALUES('m3',?,'user','x','complete',?,'user')",
    )
    .run(starter.id, at(2000));
  assert.equal(waiting(), "pending");
  engine.db.prepare("DELETE FROM messages WHERE id='m3'").run();
  assert.equal(waiting(), "loop");
  engine.db.prepare("DELETE FROM events WHERE id='r3'").run();
  assert.equal(waiting(), "pending");
  // The model check, every loopCheckAfter automatic wakes: while it is only due it holds nothing, and a confident yes holds the reports.
  // A wake the user led, such as Resume's, is not counted.
  engine.db
    .prepare(
      "INSERT INTO event_batches(id,chat_id,claimed_at,user_led) VALUES('b1',?,?,0),('b2',?,?,1)",
    )
    .run(starter.id, at(1000), starter.id, at(500));
  assert.equal(engine.loopRun(starter.id).wakes, 1);
  assert.equal(waiting(), "pending", "the check is due");
  const { since, wakes } = engine.loopRun(starter.id);
  engine.loopVerdicts.set(starter.id, { since, wakes, loop: true, confidence: 0.95, why: "" });
  assert.equal(waiting(), "loop");
  // A loop holds for the run it read, however many wakes come after; another run (the user spoke) is not held by it.
  engine.db
    .prepare("INSERT INTO event_batches(id,chat_id,claimed_at,user_led) VALUES('b3',?,?,0)")
    .run(starter.id, at(1100));
  assert.equal(waiting(), "loop");
  engine.loopVerdicts.set(starter.id, {
    since: "before",
    wakes,
    loop: true,
    confidence: 0.95,
    why: "",
  });
  assert.equal(waiting(), "pending");
  engine.loopVerdicts.set(starter.id, { since, wakes, loop: true, confidence: 0.95, why: "" });
  assert.equal(waiting(), "loop");
  // While a turn runs for the chat: running.
  const reply = engine.send(starter.id, "go");
  await entered.promise;
  assert.equal(engine.runs.has(starter.id), true);
  assert.equal(waiting(), "running");
  release();
  await reply;
});

test("a chat inside its delete-undo window is not listed, and comes back whole with Undo, as getChat() has it", async (t) => {
  const { engine } = open(t, { undoDeleteMs: 60_000 });
  const { starter, asking } = await populate(engine, 3);
  const before = assertParity(engine);
  for (const id of [asking, starter.id]) {
    assert.ok(before.some((s) => s.id === id));
    await engine.scheduleChatDelete(id);
    assert.equal(
      assertParity(engine).some((s) => s.id === id),
      false,
      "the chat is gone from the list",
    );
    // The chat is still there for getChat(), and comes back with Undo.
    assert.equal(engine.getChat(id).id, id);
    engine.undoChatDelete(id);
  }
  const after = assertParity(engine);
  assert.equal(after.find((s) => s.id === asking).decision.question, "Which one?");
  // What waited from its agents was cancelled with the delete; their unverified results are still its own to see.
  assert.deepEqual(
    after.find((s) => s.id === starter.id).inbox.items.map((i) => [i.kind, i.id]),
    [
      ["unverified", "reporting"],
      ["unverified", "unverified"],
    ],
  );
});

test("a summary carries no transcript", (t) => {
  const { engine } = open(t);
  const chat = engine.createChat("A");
  engine.db
    .prepare(
      "INSERT INTO messages(id,chat_id,role,content,status,created_at) VALUES('m',?,'user','hello','complete','x')",
    )
    .run(chat.id);
  const [summary] = engine.listChatSummaries();
  for (const field of ["messages", "queuedMessages", "draftAttachments"])
    assert.equal(field in summary, false, field);
});

// ---- Buffered writes ----------------------------------------------------------------------------------------------------------------

/** The delays of the timers that write a reply's text: the write window and the retry backoffs. */
const STREAM_DELAYS = new Set([
  STREAM_LIMITS.deltaWriteMs,
  ...[1, 2, 4, 8].map((n) => n * STREAM_LIMITS.deltaRetryMs),
]);

/** The timers that write a reply's text (the only ones of those delays) run by the test; every other timer is the real one. */
function streamTimers(t) {
  const waiting = new Map();
  let now = 0,
    serial = 0;
  const setReal = globalThis.setTimeout,
    clearReal = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...rest) => {
    if (!STREAM_DELAYS.has(ms)) return setReal(fn, ms, ...rest);
    const handle = { id: ++serial, ref() {}, unref() {} };
    waiting.set(handle, { at: now + ms, fn });
    return handle;
  });
  t.mock.method(globalThis, "clearTimeout", (handle) => {
    if (!waiting.delete(handle)) clearReal(handle);
  });
  return {
    live: () => waiting.size,
    /** How long until each live timer runs. */
    due: () => [...waiting.values()].map((timer) => timer.at - now),
    tick(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...waiting]
          .filter(([, timer]) => timer.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        waiting.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].fn();
      }
      now = end;
    },
  };
}

/** What the engine writes to a message's content: every such statement run, and the text it set. `failOn` makes statements throw. */
function watchWrites(engine) {
  const log = { content: [], sql: [], failOn: null, failures: 0 };
  const prepare = engine.db.prepare;
  engine.db.prepare = (sql) => {
    log.sql.push(sql);
    const isContent = /^\s*UPDATE messages SET[^;]*\bcontent\s*=/i.test(sql);
    if (log.failOn?.test(sql)) {
      return {
        run: () => {
          log.failures++;
          throw Object.assign(new Error("database is locked"), {
            code: "ERR_SQLITE_ERROR",
            errcode: 5,
          });
        },
      };
    }
    const statement = prepare.call(engine.db, sql);
    if (!isContent) return statement;
    return {
      run: (...args) => {
        const result = statement.run(...args);
        log.content.push({ text: args[0], inTransaction: engine.db.isTransaction });
        return result;
      },
    };
  };
  return log;
}

/** A transport whose reply the test streams and ends: `started` is the request, `finish(text)` or `fail(error)` ends it. An abort ends it too. */
function scripted() {
  const entered = Promise.withResolvers(),
    ended = Promise.withResolvers();
  const transport = {
    routes: async () => [route],
    run: async (request) => {
      if (!request.onDelta) return "A summary.";
      entered.resolve(request);
      request.signal?.addEventListener("abort", () => ended.reject(new Error("aborted")), {
        once: true,
      });
      return await ended.promise;
    },
  };
  return {
    transport,
    started: entered.promise,
    finish: (text) => ended.resolve(text),
    fail: (error) => ended.reject(error),
  };
}

/** A chat with a reply in progress, and what the test needs to stream into it. */
async function streaming(t, options = {}) {
  const script = scripted();
  const opened = open(t, { ...options, transport: script.transport });
  const chat = opened.engine.createChat("Streaming");
  const reply = opened.engine.send(chat.id, "go");
  // A rejection nobody awaited yet must not fail the run; tests that expect one assert it.
  reply.catch(() => {});
  const request = await script.started;
  const messageId = opened.engine.db
    .prepare("SELECT id FROM messages WHERE chat_id=? AND role='assistant'")
    .get(chat.id).id;
  const row = () =>
    opened.engine.db.prepare("SELECT content,status,error FROM messages WHERE id=?").get(messageId);
  return { ...opened, ...script, chat, reply, request, messageId, row };
}
const piece = (i) => String(i % 10).repeat(60);
const textOf = (n) => Array.from({ length: n }, (_, i) => piece(i)).join("");

test("500 deltas of 60 bytes in one tick make at most 9 writes of the reply's content", async (t) => {
  const timers = streamTimers(t);
  const { engine, request, finish, reply, chat, row } = await streaming(t);
  const log = watchWrites(engine);
  for (let i = 0; i < 500; i++) request.onDelta(piece(i));
  assert.equal(log.content.length, 7, "one write for each 4096 bytes");
  assert.equal(timers.live(), 1, "and a timer for what is left");
  assert.equal(row().content, textOf(483), "the row has what was written, not the rest");
  finish(textOf(500));
  const result = await reply;
  assert.equal(result.messages.at(-1).content, textOf(500));
  assert.equal(row().status, "complete");
  assert.ok(log.content.length <= 9, `${log.content.length} writes`);
  assert.equal(log.content.length, 9, "7 by size, 1 before completion, 1 at completion");
  assert.equal(timers.live(), 0);
  assert.equal(engine.deltaWrites.size, 0);
  assert.equal(chat.id, result.id);
});

test("the same deltas spread over 2 seconds make at most 17 writes", async (t) => {
  const timers = streamTimers(t);
  const { engine, request, finish, reply, row } = await streaming(t);
  const log = watchWrites(engine);
  for (let i = 0; i < 500; i++) {
    request.onDelta(piece(i));
    timers.tick(4);
  }
  assert.equal(row().content.length > 0, true, "text was written while the reply streamed");
  finish(textOf(500));
  await reply;
  assert.ok(log.content.length <= 17, `${log.content.length} writes`);
  assert.equal(
    log.content.length,
    9,
    "7 for the quarter-seconds that end inside the 2 seconds, 1 before completion, 1 at completion",
  );
  assert.equal(row().content, textOf(500));
  assert.equal(timers.live(), 0);
});

test("getChat in the middle of a reply returns every delta emitted so far", async (t) => {
  const timers = streamTimers(t);
  const { engine, request, chat, row, finish, reply } = await streaming(t);
  const shown = [];
  engine.on("change", (event) => event.type === "delta" && shown.push(event.delta));
  for (let i = 0; i < 40; i++) request.onDelta(piece(i));
  assert.equal(row().content, "", "nothing was written yet: under the size and the time");
  assert.equal(timers.live(), 1);
  const read = engine.getChat(chat.id).messages.at(-1);
  assert.equal(read.content, shown.join(""));
  assert.equal(read.content, textOf(40));
  assert.equal(row().content, textOf(40), "the read wrote it first");
  assert.equal(timers.live(), 0, "and the timer for it is gone");
  // Again after the time window, and after more text.
  for (let i = 40; i < 50; i++) request.onDelta(piece(i));
  timers.tick(STREAM_LIMITS.deltaWriteMs);
  assert.equal(row().content, textOf(50));
  for (let i = 50; i < 55; i++) request.onDelta(piece(i));
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, textOf(55));
  finish(textOf(55));
  await reply;
});

test("getChat inside a transaction writes nothing and still returns the text; a rollback loses none of it", async (t) => {
  const timers = streamTimers(t);
  const { engine, request, chat, row, finish, reply } = await streaming(t);
  const log = watchWrites(engine);
  for (let i = 0; i < 30; i++) request.onDelta(piece(i));
  let inside;
  assert.throws(
    () =>
      engine.transaction(() => {
        inside = engine.getChat(chat.id).messages.at(-1).content;
        engine.flushDeltas();
        throw new Error("rolled back");
      }),
    /rolled back/,
  );
  assert.equal(inside, textOf(30), "the read inside the transaction has every delta");
  assert.equal(log.content.length, 0, "and wrote none of them");
  // The text was not marked written: it is read, and written, whole, after the rollback.
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, textOf(30));
  assert.equal(
    row().content,
    textOf(30),
    "the row has the text (a flush inside the transaction would have rolled it back)",
  );
  assert.ok(log.content.every((write) => !write.inTransaction));
  // A transaction that commits behaves the same, and a delta in between is not lost.
  request.onDelta(piece(30));
  engine.transaction(() => {
    assert.equal(engine.getChat(chat.id).messages.at(-1).content, textOf(31));
  });
  timers.tick(STREAM_LIMITS.deltaWriteMs);
  assert.equal(row().content, textOf(31));
  finish(textOf(31));
  await reply;
});

test("a completion transaction that throws leaves the reply with all of its streamed text", async (t) => {
  const timers = streamTimers(t);
  const { engine, request, finish, reply, row } = await streaming(t);
  const log = watchWrites(engine);
  for (let i = 0; i < 40; i++) request.onDelta(piece(i));
  // The completion transaction fails after it set the reply's content, and rolls back.
  log.failOn = /^\s*UPDATE chats SET status='idle'/;
  // The error path's own write fails as well (a locked database): the text was already written before the transaction began.
  const real = engine.db.prepare;
  engine.db.prepare = (sql) =>
    /UPDATE messages SET content=CASE WHEN status='streaming' THEN \? ELSE content END,status=\?,error=\?/.test(
      sql,
    )
      ? {
          run: () => {
            throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR" });
          },
        }
      : real.call(engine.db, sql);
  t.mock.method(console, "error", () => {});
  finish(textOf(40));
  await assert.rejects(reply, /database is locked/);
  assert.equal(
    row().content,
    textOf(40),
    "the text written before the transaction survived its rollback",
  );
  // The turn's end could not write it: it stays waiting, shown by getChat, until a retry has written it (the row already has it).
  assert.equal(engine.deltaWrites.size, 1);
  assert.equal(timers.live(), 1);
  timers.tick(STREAM_LIMITS.deltaRetryMs);
  assert.equal(engine.deltaWrites.size, 0);
  assert.equal(timers.live(), 0);
  assert.equal(row().content, textOf(40));
});

test("a completion transaction that throws, then an error path that writes, ends the reply as an error with its text", async (t) => {
  streamTimers(t);
  const { engine, request, finish, reply, row } = await streaming(t);
  const log = watchWrites(engine);
  for (let i = 0; i < 12; i++) request.onDelta(piece(i));
  log.failOn = /^\s*UPDATE chats SET status='idle'/;
  t.mock.method(console, "error", () => {});
  finish("the final text, which differs from what streamed");
  await assert.rejects(reply, /database is locked/);
  // The reply ends as an error, with what it streamed: not the final text, which was rolled back with the transaction.
  assert.deepEqual(
    { ...row() },
    { content: textOf(12), status: "error", error: "database is locked" },
  );
  assert.equal(
    engine
      .getChat(
        engine.db.prepare("SELECT chat_id FROM messages WHERE role='assistant'").get().chat_id,
      )
      .messages.at(-1).content,
    textOf(12),
  );
});

test("the error path writes the streamed text itself, with the status", async (t) => {
  streamTimers(t);
  const { engine, request, fail, reply, row } = await streaming(t);
  for (let i = 0; i < 8; i++) request.onDelta(piece(i));
  assert.equal(row().content, "");
  fail(new Error("the provider hung up"));
  await assert.rejects(reply, /the provider hung up/);
  assert.deepEqual(
    { ...row() },
    { content: textOf(8), status: "error", error: "the provider hung up" },
  );
  assert.equal(engine.deltaWrites.size, 0);
});

test("a failure after the reply completed does not put the streamed text over its final text", async (t) => {
  streamTimers(t);
  const { engine, request, finish, reply, row } = await streaming(t);
  // A listener of the `completed` event throws: the transaction committed, and the error path runs after it.
  engine.on("change", (event) => {
    if (event.type === "completed") throw new Error("a listener failed");
  });
  t.mock.method(console, "error", () => {});
  request.onDelta("hello");
  finish("hello world");
  await assert.rejects(reply, /a listener failed/);
  assert.equal(row().content, "hello world", "the final text, not what streamed");
  assert.equal(engine.deltaWrites.size, 0);
});

/** Another connection takes the database's write lock, as a second process or a tool would. */
function holdLock(t, dbPath) {
  const other = new DatabaseSync(dbPath);
  other.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  let held = true;
  const release = () => {
    if (held) other.exec("ROLLBACK");
    held = false;
  };
  t.after(() => {
    release();
    other.close();
  });
  return { release };
}
const contentWrites = (log) =>
  log.sql.filter((sql) => /UPDATE messages SET content/.test(sql)).length;

test("a timer write that fails with SQLITE_BUSY raises nothing, is tried again after a backoff and not on every delta, and lands when the lock clears", async (t) => {
  const timers = streamTimers(t);
  const errors = [];
  t.mock.method(console, "error", (...args) => errors.push(args));
  const { engine, dbPath, request, finish, reply, row, chat } = await streaming(t, {
    limits: { busyTimeoutMs: 0 },
  });
  const log = watchWrites(engine);
  const lock = holdLock(t, dbPath);
  for (let i = 0; i < 10; i++) request.onDelta(piece(i));
  assert.doesNotThrow(() => timers.tick(STREAM_LIMITS.deltaWriteMs));
  assert.equal(errors.length, 1, "the failure is logged once");
  assert.equal(engine.deltaWrites.size, 1, "the text is still waiting");
  assert.deepEqual(
    timers.due(),
    [STREAM_LIMITS.deltaRetryMs],
    "and tried again after the first backoff",
  );
  // More text, past the size, is not tried on every delta (each try would wait for the lock).
  const writes = contentWrites(log);
  for (let i = 10; i < 200; i++) request.onDelta(piece(i));
  assert.equal(contentWrites(log), writes);
  // A read still has all of it, from what waits, with the database locked.
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, textOf(200));
  assert.equal(row().content, "", "nothing reached the database");
  // The backoff: a try after 1 s fails and the next waits 2 s.
  timers.tick(STREAM_LIMITS.deltaRetryMs - 1);
  assert.equal(contentWrites(log), writes);
  timers.tick(1);
  assert.equal(contentWrites(log), writes + 1);
  assert.deepEqual(timers.due(), [2 * STREAM_LIMITS.deltaRetryMs]);
  assert.equal(errors.length, 1, "and is not logged again");
  // The lock clears: the next try lands, long before the reply ends.
  lock.release();
  timers.tick(2 * STREAM_LIMITS.deltaRetryMs);
  assert.equal(row().content, textOf(200));
  assert.equal(engine.deltaWrites.size, 0);
  assert.equal(timers.live(), 0);
  finish(textOf(200));
  const result = await reply;
  assert.equal(result.messages.at(-1).content, textOf(200));
});

test("a write that throws once and then succeeds lands within the first backoff", async (t) => {
  const timers = streamTimers(t);
  t.mock.method(console, "error", () => {});
  const { engine, request, finish, reply, row } = await streaming(t);
  const log = watchWrites(engine);
  for (let i = 0; i < 10; i++) request.onDelta(piece(i));
  log.failOn = /^\s*UPDATE messages SET content=\? WHERE id=\?/;
  timers.tick(STREAM_LIMITS.deltaWriteMs);
  assert.equal(log.failures, 1);
  assert.equal(row().content, "");
  log.failOn = null;
  timers.tick(STREAM_LIMITS.deltaRetryMs);
  assert.equal(row().content, textOf(10), "the row holds the text a second after the failure");
  assert.equal(engine.deltaWrites.size, 0);
  assert.equal(timers.live(), 0);
  finish(textOf(10));
  await reply;
});

test("a retry waits for the lock briefly, and the connection's own wait is back after it", async (t) => {
  const timers = streamTimers(t);
  t.mock.method(console, "error", () => {});
  const { engine, dbPath, request, finish, reply } = await streaming(t, {
    limits: { busyTimeoutMs: 200 },
  });
  const timeouts = [];
  const exec = engine.db.exec;
  engine.db.exec = (sql) => {
    exec.call(engine.db, sql);
    timeouts.push(engine.db.prepare("PRAGMA busy_timeout").get().timeout);
  };
  const lock = holdLock(t, dbPath);
  request.onDelta("text");
  timers.tick(STREAM_LIMITS.deltaWriteMs);
  assert.deepEqual(timeouts, [], "the first try uses the connection's normal timeout");
  assert.equal(engine.db.prepare("PRAGMA busy_timeout").get().timeout, 200);
  timers.tick(STREAM_LIMITS.deltaRetryMs);
  // Read SQLite's effective values. A wall-clock assertion is susceptible to unrelated CPU scheduling delays.
  assert.deepEqual(timeouts, [STREAM_LIMITS.deltaRetryBusyMs, 200]);
  assert.equal(engine.db.prepare("PRAGMA busy_timeout").get().timeout, 200);
  lock.release();
  finish("text");
  await reply;
});

test("a turn that fails while another connection holds the write lock keeps the text it showed, for a read, for a retry and for close", async (t) => {
  const timers = streamTimers(t);
  t.mock.method(console, "error", () => {});
  const { engine, dbPath, request, fail, reply, row, chat, transport } = await streaming(t, {
    limits: { busyTimeoutMs: 0 },
  });
  const shown = [];
  engine.on("change", (event) => event.type === "delta" && shown.push(event.delta));
  for (let i = 0; i < 20; i++) request.onDelta(piece(i));
  const lock = holdLock(t, dbPath);
  fail(new Error("the provider hung up"));
  await assert.rejects(reply, /the provider hung up/);
  assert.equal(shown.join(""), textOf(20));
  // The turn's own write failed; the text was neither written nor lost.
  assert.deepEqual({ ...row() }, { content: "", status: "streaming", error: null });
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, textOf(20));
  assert.equal(engine.deltaWrites.size, 1);
  // The lock clears, and the retry writes it.
  lock.release();
  timers.tick(10 * STREAM_LIMITS.deltaRetryMs);
  assert.equal(row().content, textOf(20));
  assert.equal(engine.deltaWrites.size, 0);
  assert.equal(timers.live(), 0);
  // The same, written by close() and found by the next start, which finishes the reply as interrupted.
  const second = await streaming(t, { limits: { busyTimeoutMs: 0 } });
  for (let i = 0; i < 20; i++) second.request.onDelta(piece(i));
  const lock2 = holdLock(t, second.dbPath);
  second.fail(new Error("the provider hung up"));
  await assert.rejects(second.reply, /the provider hung up/);
  assert.equal(second.engine.deltaWrites.size, 1);
  lock2.release();
  second.engine.close();
  assert.equal(second.engine.deltaWrites.size, 0);
  assert.equal(timers.live(), 0);
  const again = new FixtureChatEngine({ dbPath: second.dbPath, transport });
  t.after(() => again.close());
  const reread = again.getChat(second.chat.id).messages.at(-1);
  assert.deepEqual([reread.content, reread.status], [textOf(20), "interrupted"]);
});

test("a completion that fails while another connection holds the write lock keeps the streamed text the same way", async (t) => {
  const timers = streamTimers(t);
  t.mock.method(console, "error", () => {});
  const { engine, dbPath, request, finish, reply, row, chat } = await streaming(t, {
    limits: { busyTimeoutMs: 0 },
  });
  for (let i = 0; i < 20; i++) request.onDelta(piece(i));
  const lock = holdLock(t, dbPath);
  finish("the final text");
  await assert.rejects(reply, /database is locked/);
  assert.equal(row().content, "");
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, textOf(20));
  lock.release();
  timers.tick(10 * STREAM_LIMITS.deltaRetryMs);
  assert.equal(row().content, textOf(20));
  assert.equal(engine.deltaWrites.size, 0);
});

test("a turn that ends under shutdown while the lock is held leaves its text to close, which writes it", async (t) => {
  streamTimers(t);
  t.mock.method(console, "error", () => {});
  const { engine, dbPath, request, reply, row, chat } = await streaming(t, {
    limits: { busyTimeoutMs: 0 },
  });
  for (let i = 0; i < 20; i++) request.onDelta(piece(i));
  const lock = holdLock(t, dbPath);
  await engine.shutdown();
  await assert.rejects(reply, /aborted/);
  assert.equal(row().content, "", "shutdown's last try and the turn's own write both met the lock");
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, textOf(20));
  lock.release();
  engine.close();
  const reread = new DatabaseSync(dbPath);
  t.after(() => reread.close());
  assert.equal(
    reread.prepare("SELECT content FROM messages WHERE chat_id=?").all(chat.id).at(-1).content,
    textOf(20),
  );
});

test("text waiting for a reply that ended is neither shown over it nor written over it", async (t) => {
  const { engine, dbPath } = open(t);
  const chat = engine.createChat("Done");
  engine.db
    .prepare(
      "INSERT INTO messages(id,chat_id,role,content,status,created_at) VALUES('m',?,'assistant','the final text','complete','x')",
    )
    .run(chat.id);
  engine.deltaWrites.set("m", {
    chatId: chat.id,
    content: "stale",
    bytes: 5,
    timer: undefined,
    failures: 1,
  });
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, "the final text");
  engine.flushDeltas(undefined, { retry: true });
  assert.equal(engine.deltaWrites.size, 0);
  const reread = new DatabaseSync(dbPath);
  t.after(() => reread.close());
  assert.equal(
    reread.prepare("SELECT content FROM messages WHERE id='m'").get().content,
    "the final text",
  );
});

test("when a write failed and the final text differs from the streamed text, the final text is what stays", async (t) => {
  const timers = streamTimers(t);
  t.mock.method(console, "error", () => {});
  const { engine, dbPath, request, finish, reply, row, chat } = await streaming(t, {
    limits: { busyTimeoutMs: 0 },
  });
  const completed = [];
  engine.on("change", (event) => event.type === "completed" && completed.push(event.chat));
  const lock = holdLock(t, dbPath);
  request.onDelta("hello");
  timers.tick(STREAM_LIMITS.deltaWriteMs);
  assert.equal(engine.deltaWrites.size, 1);
  lock.release();
  finish("hello world");
  const result = await reply;
  assert.equal(result.messages.at(-1).content, "hello world");
  assert.equal(completed.at(-1).messages.at(-1).content, "hello world", "the event for the window");
  assert.equal(row().content, "hello world");
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, "hello world");
  assert.equal(engine.deltaWrites.size, 0, "the end of the turn left nothing waiting");
  assert.equal(timers.live(), 0, "and no retry timer");
});

test("deleteChat in the middle of a reply leaves no pending write and no live timer", async (t) => {
  const timers = streamTimers(t);
  const { engine, request, reply, chat, messageId } = await streaming(t);
  const log = watchWrites(engine);
  for (let i = 0; i < 10; i++) request.onDelta(piece(i));
  assert.equal(engine.deltaWrites.size, 1);
  assert.equal(timers.live(), 1);
  await engine.deleteChat(chat.id);
  // The reply of a chat that is deleted is stopped like any other: its send ends with the words a stopped reply carries.
  await assert.rejects(reply, /Stopped\./);
  assert.equal(engine.deltaWrites.size, 0);
  assert.equal(timers.live(), 0);
  assert.equal(
    engine.db.prepare("SELECT count(*) AS n FROM messages WHERE id=?").get(messageId).n,
    0,
  );
  timers.tick(10_000);
  assert.equal(log.failures, 0);
});

test("deleteChat drops the text a turn's end could not write, and its retry", async (t) => {
  const timers = streamTimers(t);
  t.mock.method(console, "error", () => {});
  const { engine, dbPath, request, fail, reply, chat } = await streaming(t, {
    limits: { busyTimeoutMs: 0 },
  });
  for (let i = 0; i < 10; i++) request.onDelta(piece(i));
  const lock = holdLock(t, dbPath);
  fail(new Error("the provider hung up"));
  await assert.rejects(reply, /the provider hung up/);
  assert.equal(engine.deltaWrites.size, 1);
  lock.release();
  await engine.deleteChat(chat.id);
  assert.equal(engine.deltaWrites.size, 0);
  assert.equal(timers.live(), 0);
});

test("shutdown writes what waits before the runs are interrupted, and leaves no pending write or live timer", async (t) => {
  const timers = streamTimers(t);
  const { engine, request, reply, row } = await streaming(t);
  for (let i = 0; i < 10; i++) request.onDelta(piece(i));
  assert.equal(row().content, "");
  const done = engine.shutdown();
  assert.equal(
    row().content,
    textOf(10),
    "written by shutdown itself, before any turn gets to write",
  );
  assert.equal(engine.deltaWrites.size, 0);
  assert.equal(timers.live(), 0);
  await done;
  await assert.rejects(reply, /aborted/);
  assert.deepEqual(
    { ...row() },
    { content: textOf(10), status: "interrupted", error: "The run was aborted." },
  );
});

test("close writes what waits and leaves no pending write or live timer; a timer that outlives the engine does nothing", async (t) => {
  const timers = streamTimers(t);
  const { engine, dbPath } = open(t);
  const chat = engine.createChat("Closing");
  engine.db
    .prepare(
      "INSERT INTO messages(id,chat_id,role,content,status,created_at) VALUES('m',?,'assistant','','streaming','x')",
    )
    .run(chat.id);
  engine.bufferDelta(chat.id, "m", "streamed text", 13);
  assert.equal(timers.live(), 1);
  engine.close();
  assert.equal(engine.deltaWrites.size, 0);
  assert.equal(timers.live(), 0);
  const reread = new DatabaseSync(dbPath);
  t.after(() => reread.close());
  assert.equal(
    reread.prepare("SELECT content FROM messages WHERE id='m'").get().content,
    "streamed text",
  );
  // A timer callback that did run after the close finds the database shut and returns.
  engine.deltaWrites.set("m", {
    chatId: chat.id,
    content: "late",
    bytes: 4,
    timer: undefined,
    failures: 0,
  });
  assert.doesNotThrow(() => engine.deltaTimer("m"));
  assert.equal(
    reread.prepare("SELECT content FROM messages WHERE id='m'").get().content,
    "streamed text",
  );
});
