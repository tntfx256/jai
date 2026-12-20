import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hasFts5 } from "../../plugin-api/src/fts.ts";
import { roundTotals } from "../src/index.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { migrate, migrations, refuseNewer, schemaVersion } from "../src/schema.ts";
import {
  CLAUDE_SUMMARY_LEAD,
  CODEX_SUMMARY_PREFIX,
} from "../../plugins/context/src/context-systems.ts";
import { runRounds } from "../src/rounds.ts";

const dbPath = () => join(mkdtempSync(join(tmpdir(), "jai-schema-")), "chats.sqlite");
const version = (db) => db.prepare("PRAGMA user_version").get().user_version;
const named = (db, type) =>
  db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type=? AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all(type)
    .map((row) => row.name);
const route = { id: "r", provider: "fake", model: "m", contextWindow: 100_000 };
const open = (path, options = {}) =>
  new FixtureChatEngine({
    dbPath: path,
    routes: [route],
    transport: { run: async () => "ok" },
    ...options,
  });

/** Every table of a fresh database. A table the engine stops using leaves this list and the baseline together. */
const TABLES = [
  "attachment_blobs",
  "attachment_meta",
  "attachments",
  "chats",
  "chunk_embeddings",
  "decisions",
  "event_batches",
  "events",
  "folders",
  "learned_items",
  "learned_meta",
  "learned_proposals",
  "learned_revisions",
  "learned_uses",
  "messages",
  "planner_notes",
  "planner_proposals",
  "reflections",
  "retrieval_status",
  "schedule_proposals",
  "schedule_runs",
  "schedules",
  "settings",
  "skill_proposals",
  "tool_calls",
  "turn_rounds",
];
/** The tables of the baseline alone, before any numbered change adds its own. */
const BASELINE_TABLES = TABLES.filter(
  (name) =>
    !name.startsWith("schedule") && !name.startsWith("planner_") && name !== "skill_proposals",
);
/** Their columns and indexes: a change of these is a numbered schema change, not an edit of the baseline that shipped. */
const COLUMNS = {
  attachment_blobs: "sha256 mime_type byte_size created_at",
  attachment_meta: "key value",
  attachments:
    "id chat_id message_id event_id sha256 kind filename mime_type byte_size width height page_count extracted_text estimated_tokens status error is_draft position created_at",
  chats:
    "id role parent_chat_id title auto_title draft status preferred_route preferred_effort folder_id position workspace_path workspace_root summary compacted_through task_class brief brief_context acceptance origin_message_id start_batch_id start_ordinal work_state outcome outcome_evidence result_summary created_at updated_at last_used_at queue_paused archived_at agent_session draft_refs work_path work_home schedule_id planner summary_maker",
  chunk_embeddings: "message_id seq chat_id backend vector",
  decisions:
    "id chat_id tool_call_id question options recommended state answer created_at closed_at",
  event_batches: "id chat_id claimed_at user_led attempts stopped",
  events:
    "id chat_id kind sender source_id payload created_at batch_id input_message_id claimed_at delivered_at cancelled_at send_now",
  folders: "id name name_key parent_id position workspace_path created_at updated_at",
  learned_items:
    "id store_id kind name name_generated reach current_rev created_at retired_at retired_reason",
  learned_meta: "key value",
  learned_proposals: "id item_id base_rev text turn_id created_at",
  learned_revisions: "item_id rev text hash author source_turn_id created_at",
  learned_uses: "item_id rev turn_id verdict evidence outcome_source",
  messages:
    "id chat_id role content status route route_reason error created_at metrics sender source_id event_id batch_id seq refs",
  planner_notes: "id chat_id text created_at told_at",
  planner_proposals:
    "id chat_id tool_call_id decision_id action kind payload state created_at closed_at",
  reflections:
    "turn_id state attempts applied_at chat_id store_id route outcome evidence outcome_source shown created_at error memory",
  retrieval_status: "message_id chat_id version fts_ok vec_ok",
  schedule_proposals:
    "id chat_id tool_call_id decision_id action schedule_id payload state created_at closed_at",
  schedule_runs:
    "id schedule_id chat_id state cause due_at started_at ended_at reason email email_data created_at",
  schedules:
    "id name task trigger route effort folder wake enabled made_by changed_by checked_at created_at updated_at chat_id",
  settings: "key value",
  skill_proposals:
    "id chat_id tool_call_id decision_id action name place anchor shown base_revision content lines others state outcome created_at closed_at",
  tool_calls:
    "id message_id parent_call_id invocation_id call_id name implementation version arguments status result spill started_at finished_at",
  turn_rounds:
    "message_id n input_tokens output_tokens cached_tokens request_chars request_bytes tool_calls retries ms failed output_limit",
};
const DIGEST = "b01e734cd2950c08304e71f2a06e93f2cad471284a3795e883b5cc03f368024f";
const INDEXES = [
  "INDEX attachments_chat_draft ON attachments(chat_id, is_draft, position)",
  "INDEX attachments_event ON attachments(event_id)",
  "INDEX attachments_message ON attachments(message_id)",
  "INDEX attachments_sha256 ON attachments(sha256)",
  "INDEX chats_parent ON chats(parent_chat_id)",
  "UNIQUE INDEX chats_planner ON chats(planner) WHERE planner=1",
  "INDEX chats_schedule ON chats(schedule_id) WHERE schedule_id IS NOT NULL",
  "UNIQUE INDEX chats_start_key ON chats(parent_chat_id,start_batch_id,start_ordinal) WHERE start_batch_id IS NOT NULL",
  "INDEX chunk_embeddings_chat ON chunk_embeddings(chat_id,backend)",
  "INDEX decisions_chat ON decisions(chat_id,state)",
  "INDEX events_batch ON events(batch_id)",
  "INDEX events_chat ON events(chat_id,delivered_at,claimed_at)",
  "UNIQUE INDEX folders_name_key ON folders(name_key)",
  "UNIQUE INDEX learned_items_name ON learned_items(store_id, kind, name) WHERE retired_at IS NULL",
  "INDEX learned_proposals_item ON learned_proposals(item_id)",
  "INDEX messages_chat ON messages(chat_id,created_at)",
  "INDEX planner_notes_chat ON planner_notes(chat_id,told_at)",
  "INDEX planner_proposals_chat ON planner_proposals(chat_id)",
  "INDEX planner_proposals_decision ON planner_proposals(decision_id)",
  "INDEX reflections_state ON reflections(state)",
  "INDEX retrieval_status_chat ON retrieval_status(chat_id)",
  "INDEX schedule_proposals_chat ON schedule_proposals(chat_id)",
  "INDEX schedule_proposals_decision ON schedule_proposals(decision_id)",
  "INDEX schedule_runs_chat ON schedule_runs(chat_id)",
  "INDEX schedule_runs_schedule ON schedule_runs(schedule_id, due_at)",
  "INDEX schedule_runs_state ON schedule_runs(state)",
  "INDEX skill_proposals_chat ON skill_proposals(chat_id)",
  "INDEX skill_proposals_decision ON skill_proposals(decision_id)",
  "INDEX tool_calls_message ON tool_calls(message_id)",
];
/** The retriever's full-text index and the tables SQLite keeps for it. */
const INDEX_TABLES = ["", "_config", "_content", "_data", "_docsize", "_idx"].map(
  (part) => `retrieval_chunks${part}`,
);

test("a fresh database has the tables that are used, at the latest version, and nothing else", () => {
  const without = open(dbPath(), { retriever: null });
  assert.equal(version(without.db), 13);
  assert.equal(schemaVersion, 13);
  assert.deepEqual(
    migrations.map((m) => [m.version, m.name]),
    [
      [2, "message queue"],
      [3, "archived agents"],
      [4, "external agent sessions"],
      [5, "message refs"],
      [6, "moved working folder"],
      [7, "schedules"],
      [8, "skill proposals"],
      [9, "schedule chat"],
      [10, "planner chat"],
      [11, "planner writes"],
      [12, "planner mail"],
      [13, "summary maker"],
    ],
  );
  assert.deepEqual(named(without.db, "table"), TABLES);
  assert.deepEqual(named(without.db, "trigger"), []);
  assert.deepEqual(named(without.db, "view"), []);
  without.close();
  const engine = open(dbPath());
  const fts = hasFts5(engine.db);
  assert.deepEqual(
    named(engine.db, "table"),
    [...TABLES, ...(fts ? INDEX_TABLES : [])].sort(),
    "with the retriever, its index alone",
  );
  assert.deepEqual(
    named(engine.db, "trigger"),
    [
      "chunk_embeddings_chat_delete",
      ...(fts ? ["retrieval_chunks_chat_delete"] : []),
      "retrieval_status_chat_delete",
    ].sort(),
  );
  engine.close();
});

test("the columns, the definitions and the indexes of the schema are these", () => {
  const engine = open(dbPath(), { retriever: null });
  const columns = Object.fromEntries(
    TABLES.map((table) => [
      table,
      engine.db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((c) => c.name)
        .join(" "),
    ]),
  );
  const digest = createHash("sha256")
    .update(
      engine.db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' ORDER BY name")
        .all()
        .map((row) => row.sql.replace(/--.*/g, "").replace(/\s+/g, " "))
        .join("\n"),
    )
    .digest("hex");
  const indexes = engine.db
    .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name")
    .all()
    .map((row) => row.sql.replace(/^CREATE /, ""));
  engine.close();
  assert.deepEqual(columns, COLUMNS);
  // Types, defaults, checks and foreign keys: the text of the tables as a whole.
  assert.equal(digest, DIGEST, "a table's definition changed: that is a numbered schema change");
  assert.deepEqual(indexes, INDEXES);
});

test("nothing of what went is in a fresh database, by table or by column", () => {
  const engine = open(dbPath(), { retriever: null });
  const tables = named(engine.db, "table");
  for (const gone of ["groups", "tasks", "app_state", "memory_notes", "learned_deletions"])
    assert.ok(!tables.includes(gone), gone);
  assert.deepEqual(
    tables.filter((name) => name.startsWith("request")),
    [],
  );
  const columns = tables.flatMap((table) =>
    engine.db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((column) => `${table}.${column.name}`),
  );
  assert.deepEqual(
    columns.filter((name) => /group|project|origin_text|instructions/.test(name)),
    [],
  );
  for (const role of ["coordinator", "thread"])
    assert.throws(
      () =>
        engine.db
          .prepare(
            "INSERT INTO chats(id,role,title,created_at,updated_at) VALUES('x',?,'x','x','x')",
          )
          .run(role),
      /CHECK constraint failed/,
      role,
    );
  engine.close();
});

test("a database is made once: the next start changes nothing and finds what was written", async () => {
  const path = dbPath();
  const first = open(path);
  const chat = first.createChat("Kept");
  await first.send(chat.id, "hello");
  await first.whenIdle();
  const schema = first.db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY name").all();
  first.close();
  const second = open(path);
  assert.deepEqual(migrate(second.db), []);
  assert.equal(version(second.db), 13);
  assert.deepEqual(
    second.db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY name").all(),
    schema,
  );
  assert.deepEqual(
    second.getChat(chat.id).messages.map((m) => m.content),
    ["hello", "ok"],
  );
  second.close();
});

test("the schema is made in one transaction: a failure half-way leaves an empty database, which the next start makes", () => {
  const path = dbPath();
  // reflections is the last table of the baseline: every other one was made before it fails.
  const blocked = new DatabaseSync(path);
  blocked.exec("CREATE TABLE reflections(x)");
  assert.throws(() => migrate(blocked), /reflections already exists/);
  assert.equal(version(blocked), 0);
  assert.deepEqual(named(blocked, "table"), ["reflections"]);
  assert.deepEqual(named(blocked, "index"), []);
  blocked.close();
  assert.throws(() => open(path, { retriever: null }), /reflections already exists/);
  const again = new DatabaseSync(path);
  assert.equal(version(again), 0);
  assert.deepEqual(named(again, "table"), ["reflections"]);
  again.exec("DROP TABLE reflections");
  again.close();
  const engine = open(path, { retriever: null });
  assert.deepEqual(named(engine.db, "table"), TABLES);
  assert.equal(version(engine.db), 13);
  engine.close();
});

test("a database of version 1 gains the message queue's columns once, and what it holds keeps its place in the queue", () => {
  const db = new DatabaseSync(":memory:");
  assert.deepEqual(migrate(db, []), [1]);
  const at = "2026-12-01T00:00:00.000Z";
  db.exec(`INSERT INTO chats(id,title,created_at,updated_at) VALUES('c','c','${at}','${at}')`);
  db.exec(
    `INSERT INTO events(id,chat_id,kind,sender,payload,created_at) VALUES('e','c','user_reply','user','{"content":"hi"}','${at}')`,
  );
  assert.deepEqual(migrate(db, migrations.slice(0, 1)), [2]);
  assert.deepEqual(migrate(db, migrations.slice(0, 1)), []);
  assert.equal(version(db), 2);
  assert.deepEqual(
    { ...db.prepare("SELECT send_now AS sendNow FROM events WHERE id='e'").get() },
    { sendNow: 0 },
  );
  assert.deepEqual(
    { ...db.prepare("SELECT queue_paused AS paused FROM chats WHERE id='c'").get() },
    { paused: null },
  );
});

test("later changes run once, in order, each with its version; a failed one rolls back, and a newer database is refused", () => {
  const db = new DatabaseSync(":memory:");
  const list = [
    { version: 2, name: "ok", up: (d) => d.exec("CREATE TABLE a(x)") },
    {
      version: 3,
      name: "bad",
      up: (d) => {
        d.exec("CREATE TABLE b(x)");
        throw new Error("boom");
      },
    },
  ];
  assert.throws(() => migrate(db, list), /boom/);
  assert.equal(version(db), 2, "the baseline and the change that worked");
  assert.deepEqual(named(db, "table"), ["a", ...BASELINE_TABLES]);
  list[1] = { version: 3, name: "good", up: (d) => d.exec("CREATE TABLE b(x)") };
  assert.deepEqual(migrate(db, list), [3]);
  assert.deepEqual(migrate(db, list), []);
  assert.deepEqual(named(db, "table"), [
    "a",
    "attachment_blobs",
    "attachment_meta",
    "attachments",
    "b",
    ...BASELINE_TABLES.slice(3),
  ]);
  // A build that knows changes up to version 2 refuses it.
  assert.throws(() => migrate(db, migrations.slice(0, 1)), /newer JAI \(schema 3\)/);
  assert.throws(() => refuseNewer(db, migrations.slice(0, 1)), /newer JAI/);
  assert.throws(() => migrate(db, list.slice(0, 1)), /newer JAI/);
  assert.deepEqual(migrate(new DatabaseSync(":memory:"), list), [1, 2, 3]);
  assert.deepEqual(
    migrations.map((m) => m.version),
    migrations.map((m) => m.version).sort((a, b) => a - b),
  );
});

test("foreign keys hold: a row cannot name a chat, a folder or a message that is not there, and what belongs to a message goes with it", () => {
  const engine = open(dbPath(), { retriever: null });
  const { db } = engine;
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  const at = "2026-12-01T00:00:00.000Z";
  const refused = (sql) => assert.throws(() => db.exec(sql), /FOREIGN KEY constraint failed/, sql);
  refused(
    `INSERT INTO chats(id,title,parent_chat_id,created_at,updated_at) VALUES('a','a','nobody','${at}','${at}')`,
  );
  refused(
    `INSERT INTO chats(id,title,folder_id,created_at,updated_at) VALUES('a','a','nobody','${at}','${at}')`,
  );
  refused(
    `INSERT INTO folders(id,name,name_key,parent_id,position,created_at,updated_at) VALUES('f','f','f','nobody',0,'${at}','${at}')`,
  );
  refused(
    `INSERT INTO messages(id,chat_id,role,content,status,created_at) VALUES('m','nobody','user','x','complete','${at}')`,
  );
  refused(
    `INSERT INTO events(id,chat_id,kind,sender,payload,created_at) VALUES('e','nobody','user_reply','user','{}','${at}')`,
  );
  refused(
    `INSERT INTO decisions(id,chat_id,question,options,recommended,state,created_at) VALUES('d','nobody','?','[]',0,'open','${at}')`,
  );
  const chat = engine.createChat("A").id;
  db.exec(
    `INSERT INTO messages(id,chat_id,role,content,status,created_at) VALUES('m','${chat}','assistant','x','complete','${at}');
     INSERT INTO turn_rounds(message_id,n,request_chars,tool_calls,retries,ms) VALUES('m',0,1,0,0,1);
     INSERT INTO tool_calls(id,message_id,invocation_id,call_id,name,implementation,version,arguments,status,started_at)
       VALUES('t','m','i','c','bash','mac-bash','1','{}','complete','${at}');`,
  );
  refused(`DELETE FROM chats WHERE id='${chat}'`);
  db.exec("DELETE FROM messages WHERE id='m'");
  for (const table of ["turn_rounds", "tool_calls"])
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  engine.close();
});

test("a database of the build before the fresh start (version 14) is refused, and not a byte of it is written", () => {
  const path = dbPath();
  const old = new DatabaseSync(path);
  old.exec(
    "CREATE TABLE chats(id TEXT PRIMARY KEY,title TEXT NOT NULL); CREATE TABLE groups(id TEXT PRIMARY KEY); INSERT INTO chats VALUES('c','Old'); PRAGMA user_version=14",
  );
  old.close();
  const before = readFileSync(path);
  assert.throws(() => open(path), /newer JAI \(schema 14\)/);
  assert.ok(readFileSync(path).equals(before));
  assert.equal(existsSync(path + "-wal"), false);
  assert.equal(existsSync(path + "-journal"), false);
});

test("a database from a newer build is refused by the engine before anything is written to it", () => {
  const path = dbPath();
  // A newer build's database: a chats table this build's start-up checks would alter, and a higher version.
  const newer = new DatabaseSync(path);
  newer.exec(
    `CREATE TABLE chats(id TEXT PRIMARY KEY,title TEXT NOT NULL,future_column TEXT); PRAGMA user_version=${schemaVersion + 1}`,
  );
  newer.close();
  const before = readFileSync(path);
  assert.throws(
    () =>
      new FixtureChatEngine({
        dbPath: path,
        transport: { run: async () => "ok" },
        retriever: null,
      }),
    /newer JAI/,
  );
  // Not a byte changed, no journal was left, and the file can be opened again (the refused connection was closed).
  assert.ok(readFileSync(path).equals(before));
  assert.equal(existsSync(path + "-wal"), false);
  const again = new DatabaseSync(path);
  assert.deepEqual(
    again
      .prepare("PRAGMA table_info(chats)")
      .all()
      .map((c) => c.name),
    ["id", "title", "future_column"],
  );
  assert.deepEqual(
    again
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((t) => t.name),
    ["chats"],
  );
  again.close();
});

test("every model request of a reply is stored, and the reply reports totals while inputTokens stays the first request", async () => {
  const session = () => {
    let n = 0;
    return {
      size: 400,
      contextWindow: 100_000,
      async send({ onText }) {
        n++;
        if (n < 3)
          return {
            calls: [{ id: `c${n}`, name: "bash", arguments: { command: "true" } }],
            chars: 50,
            usage: { inputTokens: 100 * n, outputTokens: 10, cachedTokens: 80 * (n - 1) },
          };
        onText("done");
        return {
          calls: [],
          chars: 0,
          usage: { inputTokens: 300, outputTokens: 20, cachedTokens: 160 },
        };
      },
      results() {},
    };
  };
  const tools = {
    definitions: [{ name: "bash", description: "", inputSchema: { type: "object" } }],
    call: async () => ({ content: "ok", isError: false }),
  };
  const engine = new FixtureChatEngine({
    dbPath: dbPath(),
    routes: [route],
    retriever: null,
    transport: { run: (request) => runRounds(session(), { ...request, tools }) },
  });
  const replies = [];
  engine.on("reply", (r) => replies.push(r));
  const chat = engine.createChat("rounds");
  const done = await engine.send(chat.id, "go");
  const metrics = done.messages.at(-1).metrics;
  assert.equal(metrics.inputTokens, 100);
  assert.equal(metrics.modelRequests, 3);
  assert.equal(metrics.totalInputTokens, 600);
  assert.equal(metrics.totalOutputTokens, 40);
  assert.equal(metrics.cachedTokens, 240);
  assert.equal(replies[0].modelRequests, 3);
  const rounds = engine.listRounds(chat.id);
  assert.deepEqual(
    rounds.map((r) => [r.n, r.inputTokens, r.cachedTokens, r.toolCalls, r.retries]),
    [
      [0, 100, 0, 1, 0],
      [1, 200, 80, 1, 0],
      [2, 300, 160, 0, 0],
    ],
  );
  assert.ok(rounds[1].requestChars > rounds[0].requestChars);
  await engine.deleteChat(chat.id);
  assert.equal(engine.db.prepare("SELECT count(*) AS n FROM turn_rounds").get().n, 0);
  await engine.whenIdle();
  engine.close();
});

test("totals leave out what no request reported", () => {
  assert.deepEqual(roundTotals([]), {});
  assert.deepEqual(
    roundTotals([
      { n: 0, requestChars: 10, toolCalls: 0, retries: 0, ms: 1 },
      { n: 1, requestChars: 30, toolCalls: 0, retries: 1, ms: 1, usage: { inputTokens: 5 } },
    ]),
    { modelRequests: 2, requestChars: 70, totalInputTokens: 5, retries: 1 },
  );
  // A request that got no answer is counted, with what it sent.
  assert.deepEqual(
    roundTotals([{ n: 0, requestChars: 10, toolCalls: 0, retries: 2, failed: true, ms: 1 }]),
    { modelRequests: 1, requestChars: 30, failedRequests: 1, retries: 2 },
  );
});

test("a request that got no answer is stored as failed, with what it sent and its retries", async () => {
  const down = Object.assign(new Error("overloaded"), { transient: true });
  const session = {
    size: 400,
    contextWindow: 100_000,
    async send({ onRequest }) {
      onRequest(1234);
      throw down;
    },
    results() {},
  };
  const engine = new FixtureChatEngine({
    dbPath: dbPath(),
    routes: [route],
    retriever: null,
    transport: {
      run: (request) =>
        runRounds(session, { ...request, retry: { attempts: 2, delayMs: () => 0 } }),
    },
  });
  const chat = engine.createChat("failed");
  await engine.send(chat.id, "go").catch(() => {});
  await engine.whenIdle();
  assert.deepEqual(
    engine
      .listRounds(chat.id)
      .map((r) => [r.n, r.requestChars, r.retries, r.failed, r.inputTokens]),
    [[0, 1234, 2, 1, null]],
  );
  engine.close();
});

test("output cap diagnostics persist and appear in live and final message snapshots", async () => {
  const changes = [];
  const engine = new FixtureChatEngine({
    dbPath: dbPath(),
    routes: [route],
    retriever: null,
    transport: {
      run: async (request) => {
        request.onRound({
          n: 0,
          requestChars: 12,
          requestBytes: 1200,
          toolCalls: 0,
          retries: 0,
          ms: 1,
          outputLimit: "retry",
          usage: { inputTokens: 10, outputTokens: 5 },
        });
        request.onRound({
          n: 1,
          requestChars: 14,
          requestBytes: 1400,
          toolCalls: 0,
          retries: 0,
          ms: 1,
          outputLimit: "stop",
          failed: true,
        });
        throw new Error("cap");
      },
    },
  });
  engine.on("change", (change) => changes.push(change));
  const chat = engine.createChat("cap");
  await engine.send(chat.id, "go").catch(() => {});
  await engine.whenIdle();
  assert.ok(
    changes.some((change) =>
      change.chat?.messages?.some((message) => message.outputLimit?.retryRound === 0),
    ),
  );
  assert.deepEqual(engine.getChat(chat.id).messages.at(-1).outputLimit, {
    retryRound: 0,
    stopRound: 1,
  });
  assert.deepEqual(
    engine
      .listRounds(chat.id)
      .map((r) => ({ outputLimit: r.outputLimit, requestBytes: r.requestBytes })),
    [
      { outputLimit: "retry", requestBytes: 1200 },
      { outputLimit: "stop", requestBytes: 1400 },
    ],
  );
  engine.close();
});

test("a database of version 2 gains the archive mark once, and its agents start not archived", () => {
  const db = new DatabaseSync(":memory:");
  assert.deepEqual(migrate(db, migrations.slice(0, 1)), [1, 2]);
  const at = "2026-12-01T00:00:00.000Z";
  db.exec(`INSERT INTO chats(id,title,created_at,updated_at) VALUES('c','c','${at}','${at}')`);
  db.exec(
    `INSERT INTO chats(id,role,parent_chat_id,title,created_at,updated_at) VALUES('a','agent','c','a','${at}','${at}')`,
  );
  assert.deepEqual(migrate(db), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  assert.deepEqual(migrate(db), []);
  assert.equal(version(db), 13);
  assert.deepEqual(
    { ...db.prepare("SELECT archived_at AS archivedAt FROM chats WHERE id='a'").get() },
    { archivedAt: null },
  );
});

test("a summary from before its maker was recorded is Codex's or Claude Code's by its lead, and otherwise has none", () => {
  const db = new DatabaseSync(":memory:");
  migrate(
    db,
    migrations.filter((m) => m.version <= 12),
  );
  const at = "2026-12-01T00:00:00.000Z";
  const insert = db.prepare(
    "INSERT INTO chats(id,title,summary,created_at,updated_at) VALUES(?,?,?,?,?)",
  );
  for (const [id, summary] of [
    ["claude", `${CLAUDE_SUMMARY_LEAD}\n\nSummary:\n1. x`],
    ["codex", `${CODEX_SUMMARY_PREFIX}\nx`],
    ["jai", "## Goal & Constraints\n- x"],
    ["none", null],
  ])
    insert.run(id, id, summary, at, at);
  assert.deepEqual(migrate(db), [13]);
  assert.deepEqual(
    db
      .prepare("SELECT id, summary_maker AS maker FROM chats ORDER BY id")
      .all()
      .map((row) => ({ ...row })),
    [
      { id: "claude", maker: "claude-code@1" },
      { id: "codex", maker: "codex@1" },
      { id: "jai", maker: null },
      { id: "none", maker: null },
    ],
  );
});
