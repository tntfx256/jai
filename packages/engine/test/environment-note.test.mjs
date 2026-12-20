import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelHistory, TAIL_CLOSING_LINE } from "../src/index.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { environmentValues } from "../src/environment.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { ContextManager } from "../../plugins/context/src/context.ts";

const route = { id: "r", provider: "test", model: "m", identity: "acct-a", contextWindow: 100_000 };
const fields = ["os", "date", "zone", "folder"];
const facts = { os: "macOS 27.2", zone: "Europe/Istanbul", locale: "en-TR" };
const at = (iso, on = fields, folder = "/w") => ({
  fields: on,
  values: environmentValues(on, { now: new Date(iso), facts, folder, canRun: true }),
});
let n = 0;
const user = (content) => ({
  id: `m${++n}`,
  role: "user",
  content,
  status: "complete",
  sender: "user",
  batchId: null,
});
const reply = (content, env, more = {}) => ({
  id: `m${++n}`,
  role: "assistant",
  content,
  status: "complete",
  ...(env ? { metrics: { env } } : {}),
  ...more,
});
const notes = (messages) => messages.filter((m) => m.content.startsWith("Environment:\n"));

async function send(cm, rows, environment, more = {}) {
  return cm.prepare({
    messages: modelHistory(rows, () => null, undefined, more),
    route,
    chatId: "c",
    workspace: { folder: "/w" },
    environment,
  });
}

test("the values are read from the clock and the facts given", () => {
  const all = ["os", "date", "zone", "shell", "folder", "time", "locale"];
  assert.deepEqual(at("2026-12-14T21:05:00Z", all).values, {
    os: "macOS 27.2",
    date: "Tuesday, 15 December 2026",
    zone: "Europe/Istanbul",
    shell: "bash",
    folder: "/w",
    time: "00:05",
    locale: "English, Türkiye",
  });
});

for (const name of ["jai", "claude-code", "codex"]) {
  const make = () => new ContextManager({ kind: name });
  test(`${name}: the note follows the message, stays where it was, and is added only on a change`, async () => {
    n = 0;
    const cm = make();
    const rows = [user("One")];
    const first = await send(cm, rows, at("2026-12-14T10:00:00Z"));
    const q1 = first.messages.findIndex((m) => m.content === "One");
    assert.equal(
      first.messages[q1 + 1].content,
      "Environment:\nOperating system: macOS 27.2\nDate: Monday, 14 December 2026\nTime zone: Europe/Istanbul\nWorking folder: /w",
    );
    assert.equal(first.messages.at(-1).content, TAIL_CLOSING_LINE);
    assert.equal(
      first.messages.some((m) => m.content === "Working folder: /w"),
      false,
    );

    // The same day: nothing new, and the request begins with the one before it through the note.
    rows.push(reply("A1", first.environment), user("Two"));
    const second = await send(cm, rows, at("2026-12-14T11:00:00Z"));
    assert.equal(second.environment, undefined);
    assert.deepEqual(second.messages.slice(0, q1 + 2), first.messages.slice(0, q1 + 2));
    assert.equal(notes(second.messages).length, 1);

    // Past midnight: one more, after the new message, and what was sent is untouched.
    rows.push(reply("A2"), user("Three"));
    const third = await send(cm, rows, at("2026-12-15T10:00:00Z"));
    assert.match(third.environment.date, /Tuesday, 15/);
    assert.deepEqual(third.messages.slice(0, q1 + 2), first.messages.slice(0, q1 + 2));
    assert.equal(notes(third.messages).length, 2);
    assert.match(third.messages.at(-2).content, /Tuesday, 15/);
  });

  test(`${name}: a failed reply's note is sent again, and a cut-off one's stays`, async () => {
    n = 0;
    const cm = make();
    const env = at("2026-12-14T10:00:00Z").values;
    const failed = [user("One"), reply("", env, { status: "error" }), user("Two")];
    const again = await send(cm, failed, at("2026-12-14T11:00:00Z"), { cutOff: () => false });
    assert.deepEqual(again.environment, env);
    const kept = await send(
      cm,
      [user("One"), reply("Half", env, { status: "error" }), user("Two")],
      at("2026-12-14T11:00:00Z"),
      { cutOff: () => true },
    );
    assert.equal(kept.environment, undefined);
    assert.equal(notes(kept.messages).length, 1);
  });
}

test("a field switched off leaves old notes too, and none is added for it; all off sends none", async () => {
  n = 0;
  const cm = new ContextManager();
  const rows = [user("One"), reply("A1", at("2026-12-14T10:00:00Z").values), user("Two")];
  const fewer = await send(cm, rows, at("2026-12-14T11:00:00Z", ["date", "zone", "folder"]));
  assert.equal(fewer.environment, undefined);
  assert.equal(notes(fewer.messages).length, 1);
  assert.equal(
    fewer.messages.some((m) => m.content.includes("Operating system")),
    false,
  );
  const none = await send(cm, rows, at("2026-12-14T11:00:00Z", []));
  assert.equal(none.environment, undefined);
  assert.equal(notes(none.messages).length, 0);
});

test("a folder the chat has no longer is said to be none, once", async () => {
  n = 0;
  const cm = new ContextManager();
  const rows = [user("One"), reply("A1", at("2026-12-14T10:00:00Z").values), user("Two")];
  const gone = await send(cm, rows, at("2026-12-14T11:00:00Z", fields, null));
  assert.equal(gone.environment.folder, "none");
  rows.push(reply("A2", gone.environment), user("Three"));
  const next = await send(cm, rows, at("2026-12-14T12:00:00Z", fields, null));
  assert.equal(next.environment, undefined);
});

test("without the feature nothing changes: the folder block stays and old notes are not sent", async () => {
  n = 0;
  const cm = new ContextManager();
  const rows = [user("One"), reply("A1", at("2026-12-14T10:00:00Z").values), user("Two")];
  const off = await send(cm, rows, undefined);
  assert.equal(notes(off.messages).length, 0);
  assert.ok(off.messages.some((m) => m.content === "Working folder: /w"));
});

test("after a fold the note in force is there once, ahead of the kept messages, on this turn and the next", async () => {
  n = 0;
  const cm = new ContextManager({ contextWindow: 8_000 });
  const small = { ...route, contextWindow: 8_000 };
  const env = at("2026-12-14T10:00:00Z").values;
  const rows = [user("One"), reply("A1", env)];
  for (let i = 0; i < 12; i++) rows.push(user(`Q${i} ${"x".repeat(2_000)}`), reply(`R${i}`));
  rows.push(user("Last"));
  const prepare = (messages, compactedThrough, summary) =>
    cm.prepare({
      messages: modelHistory(messages),
      route: small,
      chatId: "c",
      compactor: { compact: async () => "summary" },
      environment: at("2026-12-14T11:00:00Z"),
      compactedThrough,
      summary,
    });
  const folded = await prepare(rows);
  assert.ok(folded.compactedThrough);
  assert.equal(notes(folded.messages).length, 1);
  assert.equal(folded.environment, undefined);
  rows.push(reply("Done"), user("After"));
  const after = await prepare(rows, folded.compactedThrough, folded.summary);
  assert.equal(notes(after.messages).length, 1);
  const at1 = after.messages.findIndex((m) => m.content.startsWith("Environment:\n"));
  assert.ok(at1 < after.messages.findIndex((m) => m.role === "user"));
});

const routeOf = (provider, more = {}) => ({
  id: `${provider}:m`,
  provider,
  model: "m",
  contextWindow: 200_000,
  ...more,
});
function world(t, script, routes = [routeOf("codex"), routeOf("openrouter")]) {
  const dir = mkdtempSync(join(tmpdir(), "jai-env-"));
  const clock = { now: new Date("2026-12-14T10:00:00Z") };
  const requests = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes,
    retriever: null,
    toolRegistry: createMacTools({ workspaceRoot: join(dir, "w") }),
    turnClock: () => clock.now,
    systemFacts: () => facts,
    transport: {
      async run(request) {
        requests.push(request);
        return script(requests.length - 1, request);
      },
    },
  });
  t.after(async () => {
    await engine.whenIdle();
    await engine.shutdown();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat();
  const replies = () => engine.getChat(chat.id).messages.filter((m) => m.role === "assistant");
  const send = (text, route = "codex:m") => engine.send(chat.id, text, route).catch(() => {});
  return { engine, requests, clock, send, replies };
}
const sentNotes = (request) => notes(request.messages).map((m) => m.content);

test("no note until the setting names fields; then each reply keeps what its request added", async (t) => {
  const { engine, requests, clock, send, replies } = world(t, async () => "ok");
  await send("one");
  assert.equal(sentNotes(requests[0]).length, 0);
  assert.equal(replies()[0].metrics.env, undefined);
  assert.throws(() => engine.setSetting("environment", ["weather"]), /Invalid setting/);
  engine.setSetting("environment", ["date", "zone"]);
  await send("two");
  await send("three");
  clock.now = new Date("2026-12-15T10:00:00Z");
  await send("four");
  assert.deepEqual(
    replies().map((m) => m.metrics.env?.date),
    [undefined, "Monday, 14 December 2026", undefined, "Tuesday, 15 December 2026"],
  );
  const through = requests[1].messages.findIndex((m) => m.content.startsWith("Environment:")) + 1;
  for (const next of [requests[2], requests[3]])
    assert.deepEqual(next.messages.slice(0, through), requests[1].messages.slice(0, through));
  assert.equal(sentNotes(requests[3]).length, 2);
});

test("a reply that failed after it began keeps its note, and another route's attempt sends the same values", async (t) => {
  const { engine, requests, send, replies } = world(t, async (turn, { onDelta }) => {
    if (turn === 0) {
      onDelta("Half");
      throw new Error("Service failed (503)");
    }
    return "ok";
  });
  engine.setSetting("environment", ["date", "time"]);
  await send("one");
  assert.equal(replies()[0].status, "error");
  assert.equal(replies()[0].metrics.env.time, "13:00");
  await send("two", "openrouter:m");
  assert.equal(sentNotes(requests.at(-1)).length, 1);
});

test("a managed session is sent no note and keeps none", async (t) => {
  const { engine, requests, send, replies } = world(t, async () => "ok", [
    routeOf("antigravity", { managedSession: true }),
  ]);
  engine.setSetting("environment", ["date"]);
  await send("one", "antigravity:m");
  assert.equal(sentNotes(requests[0]).length, 0);
  assert.equal(replies()[0].metrics.env, undefined);
});

test("the tools' words leave the date to the note that carries it, and stay the same from day to day", async (t) => {
  const listed = [];
  const { engine, clock, send } = world(t, async (_turn, { tools }) => {
    listed.push(JSON.stringify(tools.definitions));
    return "ok";
  });
  await send("one");
  assert.match(listed[0], /today there is Monday 14 December 2026/);
  engine.setSetting("environment", ["date"]);
  await send("two");
  clock.now = new Date("2026-12-15T10:00:00Z");
  await send("three");
  assert.doesNotMatch(listed[1], /[Tt]oday (is|there is)/);
  assert.match(listed[1], /The Mac's time zone is /);
  assert.equal(listed[2], listed[1]);
  engine.setSetting("environment", ["zone"]);
  await send("four");
  assert.match(listed[3], /today there is Tuesday 15 December 2026/);
});
