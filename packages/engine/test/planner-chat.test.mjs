import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { migrate, migrations } from "../src/schema.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";

// The Planner's chat (migration v10, docs/planner-plan.md part 2): one chat, left out of the chat list, of other chats' search and reads
// and of the work check, and kept to the summary rules of a chat that reads other people's text.

const dbPath = () => join(mkdtempSync(join(tmpdir(), "jai-planner-chat-")), "chats.sqlite");
const route = {
  id: "acct:big",
  provider: "fake",
  model: "big",
  identity: "acct",
  contextWindow: 4000,
};
const open = (path, options = {}) =>
  new FixtureChatEngine({
    dbPath: path,
    routes: [route],
    retriever: null,
    transport: { run: async () => "ok" },
    ...options,
  });

test("a database of version 9 gains the planner flag once; its chats are not the Planner's, and only one chat can be", () => {
  const db = new DatabaseSync(":memory:");
  assert.deepEqual(migrate(db, migrations.slice(0, 8)), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const at = "2026-12-01T00:00:00.000Z";
  db.exec(`INSERT INTO chats(id,title,created_at,updated_at) VALUES('old','Old','${at}','${at}')`);
  assert.deepEqual(migrate(db), [10, 11, 12, 13]);
  assert.deepEqual(migrate(db), []);
  assert.deepEqual(
    { ...db.prepare("SELECT planner FROM chats WHERE id='old'").get() },
    { planner: 0 },
  );
  db.exec(
    `INSERT INTO chats(id,title,planner,created_at,updated_at) VALUES('p1','Planner',1,'${at}','${at}')`,
  );
  assert.throws(
    () =>
      db.exec(
        `INSERT INTO chats(id,title,planner,created_at,updated_at) VALUES('p2','Planner',1,'${at}','${at}')`,
      ),
    /UNIQUE/,
  );
  // Any number of ordinary chats.
  db.exec(`INSERT INTO chats(id,title,created_at,updated_at) VALUES('c2','Two','${at}','${at}')`);
});

test("the Planner's chat is made once, is the same after a restart, and is the same for two engines asking at once", () => {
  const path = dbPath();
  const first = open(path);
  const second = open(path);
  const id = first.plannerChatId();
  assert.equal(first.plannerChatId(), id);
  // The second engine's own check found nothing before the first made it: its insert hits the index and reads the winner.
  assert.equal(second.plannerChatId(), id);
  assert.equal(first.db.prepare("SELECT count(*) AS n FROM chats WHERE planner=1").get().n, 1);
  assert.equal(first.isPlannerChat(id), true);
  assert.equal(first.isPlannerChat(first.createChat("Other").id), false);
  first.close();
  second.close();
  const again = open(path);
  assert.equal(again.plannerChatId(), id);
  assert.equal(again.getChat(id).title, "Planner");
  again.close();
});

test("the chat is out of the chat list, the summaries and the folder layout, and the other chats stay", () => {
  const engine = open(dbPath());
  const plain = engine.createChat("Plain");
  const planner = engine.plannerChatId();
  assert.deepEqual(
    engine.listChats().map((c) => c.id),
    [plain.id],
  );
  assert.deepEqual(
    engine.listChatSummaries().map((c) => c.id),
    [plain.id],
  );
  const all = Object.values(engine.getLayout().items).flat();
  assert.ok(all.includes(plain.id));
  assert.ok(!all.includes(planner));
  // It is still a chat that can be read and written, by its id.
  assert.equal(engine.getChat(planner).id, planner);
  engine.close();
});

test("other chats can't search or read it", async () => {
  const searched = [];
  const engine = open(dbPath(), {
    retriever: {
      searchChats: async ({ chatIds }) => (searched.push(chatIds), []),
      searchMessages: async () => [],
    },
  });
  engine.setSetting("searchPastChats", true);
  const plain = engine.createChat("Plain");
  const other = engine.createChat("Other");
  const planner = engine.plannerChatId();
  await engine.historyApi(plain.id).searchHistory({ query: "events" });
  assert.deepEqual(searched.at(-1).sort(), [other.id].sort());
  assert.ok(!searched.at(-1).includes(planner));
  // A chat that referenced it (the id is all a ref needs) can't read it.
  engine.db.prepare("UPDATE chats SET draft_refs=NULL WHERE id=?").run(plain.id);
  engine.db
    .prepare(
      "INSERT INTO messages(id,chat_id,role,content,status,created_at,refs) VALUES('m1',?,'user','look','complete',?,?)",
    )
    .run(
      plain.id,
      new Date().toISOString(),
      JSON.stringify([{ id: "r", kind: "chat", chatId: planner, title: "Planner" }]),
    );
  assert.ok(engine.referencedChatIds(plain.id).has(planner));
  assert.equal(engine.referencedChat(plain.id, planner), null);
  const read = await engine.chatRefsApi(plain.id).readChat({ id: planner });
  assert.equal(read.isError, true);
  // An ordinary referenced chat still reads.
  engine.db
    .prepare(
      "INSERT INTO messages(id,chat_id,role,content,status,created_at,refs) VALUES('m2',?,'user','and',?,?,?)",
    )
    .run(
      plain.id,
      "complete",
      new Date().toISOString(),
      JSON.stringify([{ id: "r2", kind: "chat", chatId: other.id, title: "Other" }]),
    );
  assert.ok(engine.referencedChat(plain.id, other.id));
  engine.close();
});

test("the work check never reads the Planner's chat, and still reads an ordinary one", () => {
  const engine = open(dbPath(), { autoContinue: true });
  const plain = engine.createChat("Plain");
  const planner = engine.plannerChatId();
  assert.equal(engine.workCheckable(plain.id, "reply", false, true), true);
  assert.equal(engine.workCheckable(planner, "reply", false, true), false);
  engine.close();
});

test("the Planner's chat keeps every tool: it is offered what an ordinary chat is, and its prompt says what the cards are", async () => {
  const seen = [];
  const dir = mkdtempSync(join(tmpdir(), "jai-planner-tools-"));
  const toolRegistry = createMacTools({ workspaceRoot: dir });
  const engine = open(dbPath(), {
    toolRegistry,
    planner: () => ({
      calendar: async () => ({ text: "", record: "{}" }),
      todos: async () => ({ text: "", record: "{}" }),
    }),
    transport: {
      run: async ({ tools, messages }) => {
        seen.push({
          system: JSON.stringify(messages),
          tools: (tools?.definitions ?? []).map((t) => t.name).sort(),
        });
        return "ok";
      },
    },
  });
  const plain = engine.createChat("Plain");
  const planner = engine.plannerChatId();
  await engine.send(plain.id, "hello", "acct:big");
  await engine.send(planner, "what is on today?", "acct:big");
  await engine.whenIdle();
  assert.equal(seen.length, 2);
  assert.ok(!seen[0].system.includes("This chat is the user's Planner"));
  assert.ok(seen[1].system.includes("This chat is the user's Planner"));
  assert.match(seen[1].system, /Never send a message or an email/);
  assert.ok(seen[1].tools.length > 8, seen[1].tools.join());
  assert.deepEqual(seen[1].tools, seen[0].tools);
  for (const name of [
    "bash",
    "browser",
    "agent_start",
    "calendar_read",
    "todo_read",
    "schedule_list",
  ])
    assert.ok(seen[1].tools.includes(name) || name === "browser", name);
  engine.close();
  await toolRegistry.shutdown();
});

const isCompaction = (request) =>
  request.messages.at(-1).content.startsWith("Summarize the historical source");
async function fill(engine, id, turns = 5) {
  for (let i = 0; i < turns; i++)
    await engine.send(id, `question ${i} ` + "x".repeat(2400), "acct:big");
}

test("a summary of the Planner's chat is told to fence other people's text; an ordinary chat's is not", async () => {
  const compactions = [];
  const engine = open(dbPath(), {
    transport: {
      run: async (request) => {
        if (isCompaction(request)) {
          compactions.push({
            chat: request.chatId,
            system: request.messages.map((m) => m.content).join("\n"),
          });
          return "the summary";
        }
        return "answer " + "y".repeat(2400);
      },
    },
  });
  const plain = engine.createChat("Plain");
  await fill(engine, plain.id);
  const plainCompactions = compactions.length;
  assert.ok(plainCompactions >= 1, "the ordinary chat compacted");
  assert.ok(compactions.every((c) => !c.system.includes("reads the user's calendar and todos")));
  const planner = engine.plannerChatId();
  await fill(engine, planner);
  const mine = compactions.slice(plainCompactions);
  assert.ok(mine.length >= 1, "the Planner's chat compacted");
  assert.ok(mine.every((c) => c.system.includes("reads the user's calendar and todos")));
  assert.ok(mine.every((c) => /labelled "untrusted"/.test(c.system)));
  engine.close();
});

// ---- Cards ----

function withTools(t, run, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-planner-cards-"));
  const toolRegistry = createMacTools({ workspaceRoot: dir });
  const asked = [];
  const engine = open(dbPath(), {
    toolRegistry,
    planner: ({ chatId, role }) => ({
      calendar: async (input) => (
        asked.push(["calendar", chatId, role, input]),
        {
          text: "[abc123def456] 09:00-10:00 | Standup | Nick (nick@example.com)",
          record: JSON.stringify({
            v: 1,
            from: input.from,
            to: input.to,
            events: ["abc123def456"],
          }),
        }
      ),
      todos: async (input) => (
        asked.push(["todos", chatId, role, input]),
        { text: "none", record: '{"v":1,"todos":[]}' }
      ),
    }),
    transport: { run },
    ...options,
  });
  t.after(async () => {
    engine.close();
    await toolRegistry.shutdown();
  });
  return { engine, asked };
}

test("a completed calendar_read or todo_read is a card: its name and arguments, drawn from the store; the stored result holds ids only", async (t) => {
  let answers = 0;
  let refused;
  const { engine, asked } = withTools(t, async ({ tools }) => {
    if (answers++ === 0) {
      await tools.call({ id: "c1", name: "calendar_read", arguments: { from: "2026-12-11" } });
      await tools.call({
        id: "c2",
        name: "todo_read",
        arguments: { from: "2026-12-11", to: "2026-12-17" },
      });
      refused = await tools.call({
        id: "c3",
        name: "calendar_read",
        arguments: { from: "2026-12-11", attendees: ["x@y.z"] },
      });
    }
    return "Here you are.";
  });
  const planner = engine.plannerChatId();
  await engine.send(planner, "what is on today?", "acct:big");
  await engine.whenIdle();
  assert.deepEqual(
    asked.map(([kind, chat, role]) => [kind, chat, role]),
    [
      ["calendar", planner, "chat"],
      ["todos", planner, "chat"],
    ],
  );
  const entries = engine.toolActivity(planner);
  assert.deepEqual(
    entries.map((e) => [e.name, e.status, e.plannerCard?.tool, e.plannerCard?.arguments]),
    [
      ["calendar_read", "complete", "calendar_read", { from: "2026-12-11", to: "2026-12-11" }],
      ["todo_read", "complete", "todo_read", { from: "2026-12-11", to: "2026-12-17" }],
    ],
  );
  // A call with an argument the contract doesn't have is refused before the host is asked, and leaves no card.
  assert.equal(refused.isError, true);
  assert.match(refused.content, /Unknown argument/);
  // The stored result is the record, never the text the model read.
  const rows = engine.db.prepare("SELECT name,result FROM tool_calls ORDER BY rowid").all();
  assert.equal(
    rows[0].result,
    JSON.stringify({ v: 1, from: "2026-12-11", to: "2026-12-11", events: ["abc123def456"] }),
  );
  assert.ok(!rows[0].result.includes("Standup") && !rows[0].result.includes("nick@example.com"));
  assert.ok(!JSON.stringify(engine.toolDetail(planner, entries[0].id)).includes("Standup"));
});

test("the opening today card is written once a day, without a model call, and the model never reads it", async (t) => {
  let calls = 0;
  const requests = [];
  const { engine } = withTools(t, async ({ messages }) => {
    calls++;
    requests.push(messages.map((m) => [m.role, typeof m.content === "string" ? m.content : ""]));
    return "ok";
  });
  const planner = engine.plannerChatId();
  const first = engine.plannerTodayCard("2026-12-11", "Europe/Istanbul");
  assert.ok(first);
  assert.equal(calls, 0, "no model call");
  assert.equal(engine.plannerTodayCard("2026-12-11", "Europe/Istanbul"), null, "once for the day");
  assert.equal(
    engine.plannerTodayCard("2026-12-11", "UTC"),
    null,
    "also in another zone: the day is the key",
  );
  const chat = engine.getChat(planner);
  assert.deepEqual(
    chat.messages.map((m) => [m.role, m.status, m.content]),
    [["assistant", "complete", "Today, Friday 11 December."]],
  );
  const [entry] = engine.toolActivity(planner);
  assert.equal(entry.messageId, first);
  assert.equal(entry.status, "complete");
  assert.deepEqual(entry.plannerCard, {
    tool: "calendar_read",
    arguments: { from: "2026-12-11", to: "2026-12-11", timeZone: "Europe/Istanbul" },
  });
  // A new day's takes its place. A turn after it sends the model nothing of it, and only valid roles.
  assert.ok(engine.plannerTodayCard("2026-12-12", "Europe/Istanbul"));
  assert.deepEqual(
    engine.getChat(planner).messages.map((m) => m.content),
    ["Today, Saturday 12 December."],
  );
  await engine.send(planner, "hello", "acct:big");
  await engine.whenIdle();
  assert.equal(calls, 1);
  const roles = requests[0].map(([role]) => role);
  assert.ok(roles.includes("user"));
  assert.ok(
    !requests[0].some(([, content]) => content.includes("Today, Friday")),
    JSON.stringify(requests[0]),
  );
  assert.ok(!roles.slice(0, -1).includes("assistant"), "no assistant message before the user's");
  // Bad input.
  assert.throws(() => engine.plannerTodayCard("tomorrow", "UTC"), /Invalid day/);
  assert.throws(() => engine.plannerTodayCard("2026-12-13", "Nowhere/Land"), /Invalid time zone/);
});

test("today's card is the only one: earlier days' go, the user's messages and their replies stay", async (t) => {
  const path = dbPath();
  const { engine } = withTools(t, async () => "ok", { dbPath: path });
  const planner = engine.plannerChatId();
  const changes = [];
  engine.on("change", (e) => e.chatId === planner && e.type === "messages" && changes.push(e));
  const one = engine.plannerTodayCard("2026-12-10", "UTC");
  await engine.send(planner, "hello", "acct:big");
  await engine.whenIdle();
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const count = (sql, ...args) => db.prepare(sql).get(...args).n;
  const callsOf = (id) => count("SELECT count(*) AS n FROM tool_calls WHERE message_id=?", id);
  // A database from before: two days' cards beside each other, the first with its call.
  const two = "old-card";
  db.prepare(
    "INSERT INTO messages(id,chat_id,role,content,status,seq,created_at,metrics) VALUES(?,?,'assistant','Today, Friday 11 December.','complete',99,?,?)",
  ).run(two, planner, new Date().toISOString(), JSON.stringify({ plannerToday: "2026-12-11" }));
  // And today's, which that database has already: the old ones still go.
  db.prepare(
    "INSERT INTO messages(id,chat_id,role,content,status,seq,created_at,metrics) VALUES('today',?,'assistant','Today, Saturday 12 December.','complete',100,?,?)",
  ).run(planner, new Date().toISOString(), JSON.stringify({ plannerToday: "2026-12-12" }));
  assert.equal(callsOf(one), 1);
  const talk = () =>
    engine
      .getChat(planner)
      .messages.filter((m) => !m.metrics?.plannerToday)
      .map((m) => [m.role, m.content]);
  const before = talk();
  assert.deepEqual(
    before.map(([role]) => role),
    ["user", "assistant"],
  );

  changes.length = 0;
  assert.equal(engine.plannerTodayCard("2026-12-12", "UTC"), null);
  assert.equal(changes.length, 1, "the open window is told");
  assert.deepEqual(
    engine
      .getChat(planner)
      .messages.filter((m) => m.metrics?.plannerToday)
      .map((m) => m.id),
    ["today"],
  );
  assert.deepEqual(talk(), before);
  assert.equal(callsOf(one), 0);
  assert.equal(count("SELECT count(*) AS n FROM retrieval_status WHERE message_id=?", one), 0);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  // Nothing left to remove: the window isn't told again.
  changes.length = 0;
  assert.equal(engine.plannerTodayCard("2026-12-12", "UTC"), null);
  assert.equal(changes.length, 0);
});

test("a card dated later than today goes too, when the clock or time zone moves back", (t) => {
  const { engine } = withTools(t, async () => "ok", { dbPath: dbPath() });
  const planner = engine.plannerChatId();
  const days = () => engine.getChat(planner).messages.map((m) => m.metrics?.plannerToday);
  assert.ok(engine.plannerTodayCard("2026-12-13", "UTC"));
  assert.ok(engine.plannerTodayCard("2026-12-12", "UTC"));
  assert.deepEqual(days(), ["2026-12-12"]);
});

test("the today card waits while the chat is working", async (t) => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const { engine } = withTools(t, async () => {
    await gate;
    return "ok";
  });
  const planner = engine.plannerChatId();
  const sending = engine.send(planner, "go", "acct:big");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(engine.plannerTodayCard("2026-12-11", "UTC"), null);
  release();
  await sending;
  await engine.whenIdle();
  assert.ok(engine.plannerTodayCard("2026-12-11", "UTC"));
});

test("only the Planner's chat says it is one, so the window can keep it out of its lists", () => {
  const engine = open(dbPath());
  const plain = engine.createChat("Plain");
  const planner = engine.plannerChatId();
  assert.equal(engine.getChat(planner).planner, true);
  assert.ok(!("planner" in engine.getChat(plain.id)));
  engine.close();
});

test("the quit check sees the Planner's chat beside the listed ones, without making it", () => {
  const engine = open(dbPath());
  const plain = engine.createChat("Plain");
  assert.deepEqual(
    engine.quitCheckChats().map((c) => c.id),
    [plain.id],
  );
  assert.equal(engine.db.prepare("SELECT count(*) AS n FROM chats WHERE planner=1").get().n, 0);
  const planner = engine.plannerChatId();
  engine.db.prepare("UPDATE chats SET status='running' WHERE id=?").run(planner);
  assert.deepEqual(
    engine.quitCheckChats().map((c) => [c.id, c.status === "running"]),
    [
      [plain.id, false],
      [planner, true],
    ],
  );
  engine.close();
});
