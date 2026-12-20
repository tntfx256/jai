// The engine half of `pnpm --filter @jai/desktop bench:scale` (see bench-scale.mjs): plain Node, no window. It seeds a database through
// the real ChatEngine and measures (a) listing every chat the way boot does, (b) one streamed reply, and (c) ten replies at once with
// tool rounds, all against a fake transport. It also dumps what the engine returns for every chat, which the window half serves.
import { DatabaseSync, StatementSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../../../packages/engine/test/fixtures/engine.mjs";
import { ToolRegistry } from "@jai/engine/tools/registry";

// The coalescer main.ts puts between the engine's `change` events and the window (packages/chat-state/src/delta-coalescer.ts), when this checkout has the file:
// (c) then counts what it sends to the window as well as what the engine emits, which it does not change. A checkout without the file (the
// Step 0 baseline) has none, and its row has the emitted events alone. A file that is there and fails to import fails the run.
const coalescerFile = new URL(
  "../../../packages/chat-state/src/delta-coalescer.ts",
  import.meta.url,
);
const coalescerModule = existsSync(coalescerFile) ? await import(coalescerFile.href) : null;

/**
 * What is seeded: 202 chats in all, the same in every window. 160 chats of 50 messages, and the chats that (e) switches to, 21 of 80
 * messages (the size the plan's cold-switch gate names) and 21 of 500, each a chat of its own so no switch goes to a chat that an
 * earlier one showed. (The plan's seed is 200 chats of 50 messages and one of 500: this one has the same number of chats and about
 * twice the messages.) The first chat in the list, the one that opens, is one of the 160.
 */
export const SEED = {
  plainChats: 160,
  messages: 50,
  mediumChats: 21,
  mediumMessages: 80,
  longChats: 21,
  longMessages: 500,
};
export const SEED_CHATS = SEED.plainChats + SEED.mediumChats + SEED.longChats;

// ---- Counting SQL -------------------------------------------------------------------------------------------------------------------
// node:sqlite's classes are patched before any engine exists, so statements prepared in a constructor are seen too. While `tally` is set,
// every prepare and every execution is counted, and so is what a reply costs to write: the statements that set a message's content (one
// per streamed delta today) and every db.exec (BEGIN and COMMIT, where a transaction pays for its sync). Step 1 may write the content in
// another way, so the match is any `UPDATE messages SET` whose assignments include `content`, in any order and spacing, and a run that
// finds none for a reply it stored whole fails (see assertWritten) instead of reporting zero.
const sqlOf = new WeakMap();
let tally = null;
/** "UPDATE messages", "INSERT tool_calls", ...: the verb and table of a statement that writes, or undefined for any other. */
const WRITE =
  /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b\s*(?:OR\s+\w+\s+)?(?:INTO\s+|FROM\s+)?["`]?(\w+)/i;
const writeKey = (sql) => {
  const match = WRITE.exec(sql);
  return match ? `${match[1].toUpperCase()} ${match[2]}` : undefined;
};
const countWrite = (t, key) => {
  t.writeStatements++;
  t.writesBy[key] = (t.writesBy[key] ?? 0) + 1;
};
const SET_CLAUSE =
  /^\s*UPDATE\s+(?:OR\s+\w+\s+)?messages\s+SET\s+([\s\S]*?)(?:\s+WHERE\b|\s+RETURNING\b|;?\s*$)/i;
const contentSlot = new Map();
/** For an UPDATE of messages that sets `content`: where its value is among the statement's `?` parameters (a number), or the name it is bound by (a string), or null when it is a literal. Undefined for any other statement. */
export function contentAssignment(sql) {
  if (contentSlot.has(sql)) return contentSlot.get(sql);
  let slot;
  const set = SET_CLAUSE.exec(sql)?.[1];
  if (set !== undefined) {
    let parameters = 0;
    for (const assignment of set.split(/,(?![^(]*\))/)) {
      const match = /^\s*"?content"?\s*=\s*([\s\S]*)$/i.exec(assignment);
      if (match) {
        // The first parameter in the value is the text written, whether it is the whole value or appended to what is there.
        const value = match[1];
        slot = value.includes("?") ? parameters : (/[:$@](\w+)/.exec(value)?.[1] ?? null);
        break;
      }
      parameters += (assignment.match(/\?/g) ?? []).length;
    }
  }
  contentSlot.set(sql, slot);
  return slot;
}
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql) {
  const statement = prepare.call(this, sql);
  sqlOf.set(statement, sql);
  if (tally) tally.prepares++;
  return statement;
};
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  if (!tally) return exec.call(this, sql);
  const t = tally;
  t.execs++;
  const started = performance.now();
  try {
    return exec.call(this, sql);
  } finally {
    t.execMs += performance.now() - started;
    const key = writeKey(String(sql));
    if (key) countWrite(t, key);
    // A content write made as literal SQL: its text is what was written, and its time is in execMs.
    if (contentAssignment(String(sql)) !== undefined) {
      t.contentWrites++;
      t.contentBytes += Buffer.byteLength(String(sql));
    }
  }
};
for (const method of ["run", "get", "all", "iterate"]) {
  const original = StatementSync.prototype[method];
  StatementSync.prototype[method] = function (...args) {
    if (!tally) return original.apply(this, args);
    const t = tally;
    t.executions++;
    const started = performance.now();
    try {
      return original.apply(this, args);
    } finally {
      const key = method === "run" ? writeKey(sqlOf.get(this) ?? "") : undefined;
      if (key) countWrite(t, key);
      const slot = method === "run" ? contentAssignment(sqlOf.get(this) ?? "") : undefined;
      if (slot !== undefined) {
        const value =
          typeof slot === "number"
            ? args.filter((arg) => !(arg && typeof arg === "object" && !ArrayBuffer.isView(arg)))[
                slot
              ]
            : (args.find((arg) => arg && typeof arg === "object") ?? {})[slot];
        t.contentWrites++;
        t.contentBytes += value == null ? 0 : Buffer.byteLength(String(value));
        t.contentMs += performance.now() - started;
      }
    }
  };
}
const newTally = () => ({
  prepares: 0,
  executions: 0,
  execs: 0,
  execMs: 0,
  contentWrites: 0,
  contentBytes: 0,
  contentMs: 0,
  // Every INSERT, UPDATE, DELETE or REPLACE run (a prepared statement's run, or a db.exec), and how many of each verb and table.
  writeStatements: 0,
  writesBy: {},
});
function counting(fn) {
  const own = newTally();
  tally = own;
  try {
    return [fn(), own];
  } finally {
    tally = null;
  }
}
async function countingAsync(fn) {
  const own = newTally();
  tally = own;
  try {
    return [await fn(), own];
  } finally {
    tally = null;
  }
}
/**
 * Replies stored whole (`bytes` of them in all) must have been seen being written: more content writes than there are replies (each
 * has its completion write, and 500 deltas make more), and at least `bytes` of content. Otherwise the match above has missed how the
 * engine writes them, and a count of zero would read as an improvement.
 */
function assertWritten(what, own, bytes, replies = 1) {
  // A reply of 500 deltas is written more than once however it is buffered: the completion write alone is not all of it.
  if (own.contentWrites <= replies || own.contentBytes < bytes)
    throw new Error(
      `${what}: ${replies} replies were stored whole but only ${own.contentWrites} content writes of ${own.contentBytes} bytes were seen; the SQL match in bench-scale-engine.mjs misses how the engine writes them (or they are no longer written as the reply streams)`,
    );
}

// ---- Deterministic content -----------------------------------------------------------------------------------------------------------
// Nothing here is random: a message is a function of its chat and position. The text has paragraphs, lists, code, a table and emphasis,
// so Markdown rendering costs what it does on real replies, and no paths, links or issue numbers, which the renderer would look up.
const paragraphs = [
  "The release script reads the version from the manifest, bumps it, and writes the changelog entry before it tags. If the working tree is **dirty** it stops and names the files that differ, so nothing half-finished is ever tagged.",
  "A queue that drains faster than it fills needs no backpressure, but one that does not will grow until memory runs out. Measure the arrival rate first, then decide whether to drop, delay or block the producer.",
  "Caching the result is safe only while the inputs cannot change. Here the inputs are the *file contents* and the options, so the key has to cover both; a key made from the name alone would serve stale output after an edit.",
  "The migration runs in one transaction. If a step fails, the database is left as it was, and the error names the step. Re-running it after the fix starts from the beginning, which is why every step is written to be repeatable.",
  "Retries help with a flaky network and hurt with an overloaded server. Use a short, capped, jittered delay, give up after a few attempts, and report the last error rather than the first so the real cause is visible.",
  "Prefer one small function that does one thing over a flag that changes what a large function does. The call sites read better, the tests are shorter, and the next person can change one behaviour without reading the other.",
];
const lists = [
  "- Read the failing test first, and run it alone.\n- Reduce the input until the failure is small.\n- Change one thing, run it again, and write down what moved.\n- Keep the fix that explains the failure, not the one that hides it.",
  "1. Stop the writer.\n2. Copy the file, not the folder.\n3. Check the copy opens.\n4. Start the writer again.\n5. Delete the copy only after a day.",
  "- `parse()` rejects what it cannot read.\n- `plan()` never touches the disk.\n- `apply()` is the only step that writes.\n- `report()` prints what `apply()` did.",
];
const code = [
  "```ts\nexport function total(items: Item[]) {\n  return items.reduce((sum, item) => sum + item.price * item.qty, 0);\n}\n```",
  "```js\nconst delays = [100, 200, 400];\nfor (const delay of delays) {\n  try {\n    return await attempt();\n  } catch (error) {\n    await sleep(delay + Math.random() * 50);\n  }\n}\n```",
  "```sql\nSELECT chat_id, count(*) AS n\nFROM messages\nWHERE status = 'complete'\nGROUP BY chat_id\nORDER BY n DESC\nLIMIT 10;\n```",
];
const tables = [
  "| Step | Time | Notes |\n|---|---|---|\n| parse | 12 ms | cached |\n| plan | 4 ms | in memory |\n| apply | 31 ms | one transaction |",
  "| Option | Cost | Risk |\n|---|---|---|\n| keep as is | none | grows |\n| split | a day | low |\n| rewrite | a week | high |",
];
const topics = [
  "the retry loop",
  "the changelog step",
  "the queue",
  "the cache key",
  "the migration",
  "the report",
  "the failing test",
  "the backup",
];
const pick = (list, n) => list[n % list.length];
const tag = (chat, k) => `c${String(chat).padStart(3, "0")}-m${String(k).padStart(3, "0")}`;
/** The text of message `k` in chat number `chat`: it starts with a tag that is unique to it, so a page can tell which message it is showing. */
export function messageText(chat, k) {
  if (k % 2 === 0) return `${tag(chat, k)}: How should I handle ${pick(topics, chat * 3 + k)}?`;
  const a = chat * 7 + k * 13;
  const blocks = [
    `${tag(chat, k)}: ${pick(paragraphs, a)}`,
    pick(lists, a + 1),
    pick(paragraphs, a + 2),
    pick(code, a + 3),
  ];
  if (a % 3 === 0) blocks.push(pick(tables, a));
  if (a % 2 === 0) blocks.push(pick(paragraphs, a + 4));
  return blocks.join("\n\n");
}
/** A Markdown reply of exactly `chars` characters: blocks of every kind, cut where the count ends, as a stream is. */
export function replyText(chars) {
  const parts = [];
  let length = 0;
  for (let n = 0; length < chars; n++) {
    const block =
      n % 7 === 0
        ? `## Part ${n / 7 + 1}`
        : n % 7 === 2
          ? pick(lists, n)
          : n % 7 === 4
            ? pick(code, n)
            : n % 7 === 6
              ? pick(tables, n)
              : pick(paragraphs, n);
    parts.push(block);
    length += block.length + 2;
  }
  return parts.join("\n\n").slice(0, chars);
}

// ---- The fake transport ----------------------------------------------------------------------------------------------------------------
const route = { id: "bench", provider: "bench", account: "bench", model: "bench-model" };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
};
const round = (value, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

/** What a scenario's transport does: set `plan` before `send`, read `flight` after. The transport answers anything else (a summary) at once. */
function createTransport() {
  const state = { plan: null, running: 0, maxRunning: 0, started: 0 };
  const transport = {
    state,
    async run(request) {
      const plan = state.plan;
      // Only a reply streams. A request without onDelta (a summary of older messages) gets a short text.
      if (!plan || !request.onDelta) return "Summary of the earlier messages.";
      state.started++;
      state.running++;
      state.maxRunning = Math.max(state.maxRunning, state.running);
      try {
        return await plan(request);
      } finally {
        state.running--;
      }
    },
  };
  return transport;
}

const slices = (text, size) =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, i) =>
    text.slice(i * size, (i + 1) * size),
  );

/** Builds the seeded engine. Chats are made by the engine; their messages are written in one transaction (5,000 real turns would take too long). */
function seedEngine(engine) {
  // The chats that (e) switches to come first, so the first chat of the list (the newest) is a plain one.
  const sizes = [
    ...Array.from({ length: SEED.longChats }, () => SEED.longMessages),
    ...Array.from({ length: SEED.mediumChats }, () => SEED.mediumMessages),
    ...Array.from({ length: SEED.plainChats }, () => SEED.messages),
  ];
  // createChat runs in a transaction of its own, so the chats come first.
  const chats = sizes.map((count, index) => ({
    id: engine.createChat(`Chat ${String(index).padStart(3, "0")}`).id,
    count,
    index,
  }));
  const insert = engine.db.prepare(
    "INSERT INTO messages(id,chat_id,role,content,status,route,created_at,sender,metrics) VALUES(?,?,?,?,?,?,?,?,?)",
  );
  const start = Date.parse("2026-11-01T09:00:00.000Z");
  engine.db.exec("BEGIN");
  for (const { id, count, index } of chats)
    for (let k = 0; k < count; k++) {
      const user = k % 2 === 0;
      insert.run(
        tag(index, k),
        id,
        user ? "user" : "assistant",
        messageText(index, k),
        "complete",
        user ? null : JSON.stringify(route),
        new Date(start + index * 3_600_000 + k * 60_000).toISOString(),
        user ? "user" : null,
        user
          ? null
          : JSON.stringify({
              firstTextMs: 420,
              totalMs: 3100,
              inputTokens: 1200,
              outputTokens: 310,
            }),
      );
    }
  engine.db.exec("COMMIT");
  return chats;
}

/**
 * Runs the engine half. `dir` is a folder for the database. Resolves to { results, seed }: the numbers of (a), (b) and (c), and the
 * data the window half serves (what the engine returns for the list and for every chat).
 */
export async function runEngineHalf({ dir, log = () => {} }) {
  mkdirSync(dir, { recursive: true });
  const transport = createTransport();
  // One tool slot, filled with a tool that does nothing, so a tool round costs the engine's own work and no process or network.
  const toolRegistry = new ToolRegistry().register("bash", {
    id: "bench-noop",
    version: "1",
    execute: async () => ({ content: "ok" }),
  });
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "bench.sqlite"),
    routes: [route],
    transport,
    toolRegistry,
    knowledgeRoot: null,
    attachmentRoot: null,
    // The retriever indexes a chat's messages on the main thread after each reply (about 0.3 s for one 50-message chat, more for ten). That
    // is real work, but it is not the work these numbers are about, and it would bury (c)'s wall time, so it is off here.
    retriever: null,
  });
  try {
    const seeded = seedEngine(engine);
    const plain = seeded.filter((chat) => chat.count === SEED.messages);
    log(`seeded ${seeded.length} chats, ${seeded.reduce((n, c) => n + c.count, 0)} messages`);

    // (a) Every chat, the way boot does. Today that is listChats() and a getChat() for each chat. An engine that has listChatSummaries()
    // (plan step 1) is measured doing what boot would then do: the summaries, and one getChat() for the chat that opens.
    const summaries = typeof engine.listChatSummaries === "function";
    const boots = [];
    let bootTally;
    let list = [];
    for (let i = 0; i < 5; i++) {
      const started = performance.now();
      const [, own] = counting(() => {
        if (summaries) {
          list = engine.listChatSummaries();
          engine.getChat(list[0].id);
        } else {
          list = engine.listChats();
          for (const row of list) engine.getChat(row.id);
        }
      });
      boots.push(performance.now() - started);
      bootTally = own;
    }
    const a = {
      flow: summaries
        ? "listChatSummaries, then getChat for the chat that opens"
        : "listChats, then getChat for each chat",
      chats: list.length,
      wallMs: round(median(boots)),
      wallMsRounds: boots.map((ms) => round(ms)),
      statements: bootTally.executions,
      prepares: bootTally.prepares,
      execs: bootTally.execs,
    };
    log(`(a) ${a.chats} chats in ${a.wallMs} ms, ${a.statements} statements (${a.flow})`);

    const text30k = replyText(30_000);
    // What the window half serves: exactly what the engine returns over IPC, for the list and for every chat, taken before (b) and (c) add replies.
    const rows = engine.listChats();
    const chatsById = {};
    for (const row of rows) chatsById[row.id] = engine.getChat(row.id);
    const by = (count) => seeded.filter((chat) => chat.count === count).map((chat) => chat.id);
    // What the engine takes to answer, which the stub waits out before it answers (the median of 25 calls after 5 that are not counted):
    // the list, the summaries if there are any, and getChat for a chat of each size that is seeded.
    const timed = (call) => {
      for (let i = 0; i < 5; i++) call();
      const ms = [];
      for (let i = 0; i < 25; i++) {
        const started = performance.now();
        call();
        ms.push(performance.now() - started);
      }
      return round(median(ms), 3);
    };
    const engineMs = {
      listChats: timed(() => engine.listChats()),
      ...(summaries ? { listChatSummaries: timed(() => engine.listChatSummaries()) } : {}),
      getChat: [SEED.messages, SEED.mediumMessages, SEED.longMessages].map((count) => [
        count,
        timed(() => engine.getChat(by(count)[0])),
      ]),
    };
    log(`engine answers: ${JSON.stringify(engineMs)}`);
    const seed = {
      list: rows,
      ...(summaries ? { summaries: engine.listChatSummaries() } : {}),
      chats: chatsById,
      // Chats the page switches between: the one it shows first is the first of the list (a plain 50-message chat), and (e) goes to each
      // of `medium` and `long` once.
      ids: {
        first: rows[0].id,
        medium: by(SEED.mediumMessages),
        long: by(SEED.longMessages),
        plain: by(SEED.messages),
      },
      engineMs,
      reply: { text: text30k },
    };

    // A reply of 500 deltas of 60 bytes = 30 KB, each 4 ms after the one before (2 s), the schedule fixed in advance so load does not
    // stretch it. `toolRounds` calls of the tool that does nothing are made at evenly spread deltas of the reply, and what is slept
    // before the next delta takes the time they took out of the schedule, as a real model's waiting does not.
    const chunksB = slices(text30k, 60);
    const toolAt = (rounds) =>
      new Set(
        Array.from({ length: rounds }, (_, k) => Math.floor(((k + 0.5) * chunksB.length) / rounds)),
      );
    const streamReply = async ({ onDelta, tools }, toolRounds) => {
      const calls = toolAt(toolRounds);
      const started = performance.now();
      for (let i = 0; i < chunksB.length; i++) {
        const wait = started + i * 4 - performance.now();
        if (wait >= 1) await sleep(wait);
        onDelta(chunksB[i]);
        if (calls.has(i)) {
          const result = await tools.call({
            id: `bench-call-${i}`,
            name: "bash",
            arguments: { command: "true" },
          });
          if (result.isError) throw new Error("the tool call failed: " + result.content);
        }
      }
      return { text: text30k, deliveredMs: performance.now() - started };
    };

    // (b) One reply of 500 deltas totalling 30 KB, delivered over 2 s. Three rounds, each in a chat of its own.
    const replyB = async (chatId) => {
      let deliveredMs = 0;
      transport.state.plan = async (request) => {
        const sent = await streamReply(request, 0);
        deliveredMs = sent.deliveredMs;
        return sent.text;
      };
      const [, own] = await countingAsync(async () => {
        await engine.send(chatId, "bench-b: write the long answer");
        await engine.whenIdle();
      });
      transport.state.plan = null;
      const stored = engine.getChat(chatId).messages.at(-1);
      if (stored.content !== text30k || stored.status !== "complete")
        throw new Error("(b) the reply was not stored whole: " + stored.status);
      assertWritten("(b)", own, text30k.length);
      return { ...own, deliveredMs, writeMs: own.contentMs + own.execMs };
    };
    const roundsB = [];
    for (let i = 0; i < 3; i++) roundsB.push(await replyB(plain[i].id));
    const b = {
      deltas: chunksB.length,
      replyBytes: Buffer.byteLength(text30k),
      deliveredMs: round(median(roundsB.map((r) => r.deliveredMs))),
      contentWrites: median(roundsB.map((r) => r.contentWrites)),
      contentWritesRounds: roundsB.map((r) => r.contentWrites),
      contentBytes: median(roundsB.map((r) => r.contentBytes)),
      // The whole cost of writing the reply: the statements that set its content, and every BEGIN and COMMIT (db.exec) while it ran.
      writeMs: round(median(roundsB.map((r) => r.writeMs)), 1),
      writeMsRounds: roundsB.map((r) => round(r.writeMs, 1)),
      contentWriteMs: round(median(roundsB.map((r) => r.contentMs)), 1),
      execMs: round(median(roundsB.map((r) => r.execMs)), 1),
      execs: median(roundsB.map((r) => r.execs)),
      // Every statement that writes (any verb, any table) during the reply, and of what kind: a Step 1 that writes the deltas some
      // other way shows up here as another key.
      writeStatements: median(roundsB.map((r) => r.writeStatements)),
      writeStatementsRounds: roundsB.map((r) => r.writeStatements),
      writesBy: roundsB[0].writesBy,
      statements: median(roundsB.map((r) => r.executions)),
    };
    log(`(b) ${b.contentWrites} writes, ${b.contentBytes} bytes, ${b.writeMs} ms`);

    // (c) Ten replies like (b)'s at once, each with five tool rounds spread through it. Three rounds, each over ten chats of its own.
    const replyC = async (ids) => {
      const types = {};
      let changeEvents = 0,
        changeBytes = 0;
      // What main.ts would send to the window for those events: the coalescer's output, in real time (the replies run for seconds).
      let sentEvents = 0,
        sentBytes = 0;
      const coalescer = coalescerModule?.createDeltaCoalescer({
        send: (event) => {
          sentEvents++;
          sentBytes += Buffer.byteLength(JSON.stringify(event));
        },
      });
      const countC = (event) => {
        changeEvents++;
        changeBytes += Buffer.byteLength(JSON.stringify(event));
        types[event.type] = (types[event.type] ?? 0) + 1;
        coalescer?.push(event);
      };
      // getChat's time is told apart by who asked: a change event's chat is built inside emitChange, anything else outside it.
      const timing = { buildMs: 0, buildCalls: 0, otherMs: 0, otherCalls: 0, building: 0 };
      const getChat = engine.getChat.bind(engine);
      engine.getChat = (id) => {
        const started = performance.now();
        try {
          return getChat(id);
        } finally {
          const ms = performance.now() - started;
          if (timing.building) {
            timing.buildMs += ms;
            timing.buildCalls++;
          } else {
            timing.otherMs += ms;
            timing.otherCalls++;
          }
        }
      };
      const emitChange = engine.emitChange.bind(engine);
      engine.emitChange = (id, type) => {
        timing.building++;
        try {
          return emitChange(id, type);
        } finally {
          timing.building--;
        }
      };
      transport.state.maxRunning = 0;
      transport.state.started = 0;
      transport.state.plan = async (request) => (await streamReply(request, 5)).text;
      engine.on("change", countC);
      const startedC = performance.now();
      const [, own] = await countingAsync(async () => {
        await Promise.all(ids.map((id) => engine.send(id, "bench-c: go")));
        await engine.whenIdle();
      });
      const wallMs = performance.now() - startedC;
      engine.off("change", countC);
      coalescer?.dispose();
      transport.state.plan = null;
      engine.getChat = getChat;
      engine.emitChange = emitChange;
      for (const id of ids) {
        const last = engine.getChat(id).messages.at(-1);
        if (last.status !== "complete" || last.content !== text30k)
          throw new Error("(c) a reply was not stored whole: " + last.status);
      }
      assertWritten("(c)", own, text30k.length * ids.length, ids.length);
      return {
        wallMs,
        changeEvents,
        changeBytes,
        sentEvents: coalescer ? sentEvents : null,
        sentBytes: coalescer ? sentBytes : null,
        types,
        timing,
        running: transport.state.started,
        maxRunning: transport.state.maxRunning,
        statements: own.executions,
        contentWrites: own.contentWrites,
        contentBytes: own.contentBytes,
        writeMs: own.contentMs + own.execMs,
        writeStatements: own.writeStatements,
        writesBy: own.writesBy,
      };
    };
    const roundsC = [];
    for (let i = 0; i < 3; i++)
      roundsC.push(await replyC(plain.slice(3 + i * 10, 13 + i * 10).map((chat) => chat.id)));
    const c = {
      replies: 10,
      deltasPerReply: chunksB.length,
      replyBytes: Buffer.byteLength(text30k),
      deliveredOverMs: chunksB.length * 4,
      toolRounds: 5,
      repliesRunning: roundsC[0].running,
      maxRunningAtOnce: Math.min(...roundsC.map((r) => r.maxRunning)),
      wallMs: round(median(roundsC.map((r) => r.wallMs))),
      wallMsRounds: roundsC.map((r) => round(r.wallMs)),
      changeEvents: median(roundsC.map((r) => r.changeEvents)),
      changeEventsRounds: roundsC.map((r) => r.changeEvents),
      changeBytes: median(roundsC.map((r) => r.changeBytes)),
      // What reaches the window after main.ts's coalescer; null where the checkout has none.
      sentEvents: roundsC[0].sentEvents === null ? null : median(roundsC.map((r) => r.sentEvents)),
      sentEventsRounds: roundsC.map((r) => r.sentEvents),
      sentBytes: roundsC[0].sentBytes === null ? null : median(roundsC.map((r) => r.sentBytes)),
      eventTypes: roundsC[0].types,
      getChatMs: round(median(roundsC.map((r) => r.timing.buildMs)), 1),
      getChatMsRounds: roundsC.map((r) => round(r.timing.buildMs, 1)),
      getChatCalls: median(roundsC.map((r) => r.timing.buildCalls)),
      otherGetChatMs: round(median(roundsC.map((r) => r.timing.otherMs)), 1),
      otherGetChatCalls: median(roundsC.map((r) => r.timing.otherCalls)),
      contentWrites: median(roundsC.map((r) => r.contentWrites)),
      contentBytes: median(roundsC.map((r) => r.contentBytes)),
      writeMs: round(median(roundsC.map((r) => r.writeMs)), 1),
      writeStatements: median(roundsC.map((r) => r.writeStatements)),
      writesBy: roundsC[0].writesBy,
      statements: median(roundsC.map((r) => r.statements)),
    };
    log(
      `(c) ${c.changeEvents} events (${c.sentEvents ?? "no coalescer"} sent to the window), ${c.changeBytes} bytes, getChat ${c.getChatMs} ms of ${c.wallMs} ms; ${c.contentWrites} content writes, ${c.writeMs} ms writing`,
    );

    return { results: { a, b, c }, seed };
  } finally {
    await engine.whenIdle().catch(() => {});
    await engine.close();
  }
}

/** A folder for one run, removed with `remove()`. */
export function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "jai-bench-scale-"));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}
