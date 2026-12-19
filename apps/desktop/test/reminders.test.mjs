// Apple Reminders over a fake helper (docs/reminders-plan.md): invented reminders only, and nothing here runs the real binary.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlanner } from "@jai/accounts/planner";
import { createPlannerCache } from "@jai/accounts/planner-cache";
import { plannerTools } from "@jai/engine/tools/planner";
import { createReminders, parseAnswer, resetReminders } from "../src/reminders.ts";

const zone = "Europe/Istanbul";
const lists = [
  { id: "L1", name: "Reminders", account: "iCloud" },
  { id: "L2", name: "Shopping", account: "On My Mac" },
];
const reminder = (id, extra = {}) => ({
  id,
  list: "L1",
  title: id,
  notes: "",
  due: "2026-12-25",
  done: false,
  repeats: false,
  ...extra,
});

function fake({
  access = "fullAccess",
  on = true,
  off = [],
  reminders = [reminder("Renew card")],
} = {}) {
  const state = {
    access,
    reminders,
    calls: [],
    prefs: on === null ? null : { on, off },
    fail: false,
  };
  const helper = async (args) => {
    state.calls.push(args.join(" "));
    if (state.fail) throw new Error("spawn failed");
    if (args[0] === "request") {
      if (state.access === "notDetermined") state.access = "fullAccess";
      return JSON.stringify({ type: "status", status: state.access });
    }
    if (args[0] === "status" || state.access !== "fullAccess")
      return JSON.stringify({ type: "status", status: state.access });
    const done = args.includes("--done");
    return JSON.stringify({
      type: "list",
      lists,
      reminders: state.reminders.filter((r) => done || !r.done),
    });
  };
  let resets = 0;
  const source = createReminders({
    helper,
    settings: { get: () => state.prefs, set: (next) => void (state.prefs = next) },
    reset: async () => Boolean(++resets),
  });
  return { source, state, resets: () => resets };
}

function planner(source, t) {
  const dir = mkdtempSync(join(tmpdir(), "reminders-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return createPlanner({
    google: { list: async () => [], getUrl: async () => assert.fail("no account") },
    microsoft: { list: async () => [], get: async () => assert.fail("no account") },
    cache: createPlannerCache({ dir }),
    reminders: source,
    zone: () => zone,
    now: () => Date.parse("2026-12-14T09:00:00Z"),
  });
}
const signal = new AbortController().signal;

test("a reminder in an iCloud list is in todo_read, marked read only, and the result says Reminders was searched", async (t) => {
  const { source } = fake();
  const out = await planner(source, t).capability().todos({}, signal);
  assert.match(
    out.text,
    /open \| Renew card \| due 2026-12-25 \| Reminders \(Apple Reminders\) \| JAI only reads it/,
  );
  assert.match(out.text, /Apple Reminders: searched \(2 lists\)\./);
  assert.doesNotMatch(out.text, /No todo list is connected/);
  assert.equal(JSON.parse(out.record).todos.length, 1);
});

test("every way it isn't searched is said in the result", async (t) => {
  const said = async (options, input = {}) =>
    (await planner(fake(options).source, t).capability().todos(input, signal)).text;
  assert.match(await said({ on: false }), /not searched: not connected \(Settings > Accounts\)\./);
  assert.match(await said({ on: null }), /not searched: not connected/);
  assert.match(await said({ access: "denied" }), /not searched: macOS access is off\./);
  assert.match(await said({ off: ["L1", "L2"] }), /not searched: every list is switched off/);
  assert.match(
    await said({ off: ["L2"] }),
    /searched \(1 list\)\. Not searched, switched off in Settings > Accounts: Shopping\./,
  );
  assert.match(
    await said({}, { account: "someone@example.test" }),
    /not searched: left out by the account asked for\./,
  );
  const broken = fake();
  broken.state.fail = true;
  const text = (await planner(broken.source, t).capability().todos({}, signal)).text;
  assert.match(text, /not searched: reading it failed\./);
  assert.doesNotMatch(text, /Not read:/);
  for (const [why, words] of [
    ["source", /not available in a run from source/],
    ["unavailable", /not available on this Mac/],
  ]) {
    const source = createReminders({
      helper: null,
      why,
      settings: { get: () => ({ on: true, off: [] }), set: () => {} },
      reset: async () => false,
    });
    assert.match((await planner(source, t).capability().todos({}, signal)).text, words);
    assert.deepEqual(await source.overview(), { state: why, lists: [] });
  }
});

test("a result too long for a turn still says whether Reminders was searched", async (t) => {
  const many = Array.from({ length: 300 }, (_, i) => reminder(`r${i}`, { title: "x".repeat(120) }));
  const sent = async (options) => {
    const { source } = fake(options);
    const out = await plannerTools.todo_read.execute(
      {},
      { planner: planner(source, t).capability(), signal },
    );
    return out.content;
  };
  const cut = await sent({ reminders: many });
  assert.match(cut, /\[Cut to fit/);
  assert.match(cut, /Apple Reminders: searched \(2 lists\)\./);
});

test("with Reminders alone and unreadable, nothing is not said to be nothing to do", async (t) => {
  const { source } = fake({ access: "denied" });
  const out = await planner(source, t).capability().todos({}, signal);
  assert.match(out.text, /No todo list could be read\./);
  assert.doesNotMatch(out.text, /Nothing to do/);
});

test("account: Apple Reminders reads only those, and a list switched off gives no rows", async (t) => {
  const { source } = fake({
    off: ["L2"],
    reminders: [reminder("Kept"), reminder("Milk", { list: "L2" })],
  });
  const read = await planner(source, t).readTodos({ account: "apple reminders" });
  assert.deepEqual(
    read.todos.map((row) => row.title),
    ["Kept"],
  );
});

test("two overdue reminders that are alike stay two rows", async (t) => {
  const { source } = fake({
    reminders: [
      reminder("a", { title: "Pay", due: "2026-12-01" }),
      reminder("b", { title: "Pay", due: "2026-12-02" }),
    ],
  });
  const card = await planner(source, t).card("todo_read", {});
  assert.equal(card.todos.length, 2);
  // Nothing to add to: the pane and the card leave their add row out.
  assert.equal(card.noList, true);
  assert.ok(card.todos.every((row) => row.readOnly === "reminders" && !row.copies));
  assert.equal(card.none, false);
});

test("one reminder asked for by id gives its notes; a list of them does not", async (t) => {
  const { source } = fake({ reminders: [reminder("Call", { notes: "bring the form" })] });
  const plan = planner(source, t);
  const all = await plan.capability().todos({}, signal);
  assert.doesNotMatch(all.text, /bring the form/);
  const [key] = JSON.parse(all.record).todos;
  assert.match(
    (await plan.capability().todos({ todo: key }, signal)).text,
    /notes: bring the form/,
  );
});

test("a change or a delete is refused, and the helper is never asked to make one", async (t) => {
  const { source, state } = fake();
  const plan = planner(source, t);
  const read = await plan.readTodos({});
  const { key } = read.todos[0];
  for (const op of [
    { op: "todo.change", key, fields: { done: true } },
    { op: "todo.delete", key },
  ])
    await assert.rejects(plan.write(op), /JAI only reads Apple Reminders/);
  // A new one there is refused for what it is, not as an account that isn't connected.
  await assert.rejects(
    plan.write({ op: "todo.create", title: "Buy milk", account: "Apple Reminders" }),
    /JAI only reads Apple Reminders/,
  );
  assert.deepEqual([...new Set(state.calls)], ["list"]);
});

test("connect asks macOS and turns reading on; disconnect turns it off and takes the grant back", async () => {
  const { source, state, resets } = fake({ access: "notDetermined", on: false });
  assert.equal((await source.overview()).state, "off");
  const connected = await source.connect();
  assert.equal(connected.state, "connected");
  assert.deepEqual(
    connected.lists.map((l) => [l.name, l.account, l.on]),
    [
      ["Reminders", "iCloud", true],
      ["Shopping", "On My Mac", true],
    ],
  );
  source.setList("L2", false);
  assert.deepEqual(state.prefs, { on: true, off: ["L2"] });
  assert.equal((await source.overview()).lists[1].on, false);
  assert.throws(() => source.setList("", true), /Unknown list/);
  assert.deepEqual(await source.disconnect(), { revoked: true });
  assert.equal(resets(), 1);
  assert.equal(state.prefs.on, false);
  assert.equal((await source.read()).counted, false);
});

test("a refusal by macOS shows as denied and leaves reading off", async () => {
  const { source, state } = fake({ access: "denied", on: false });
  assert.equal((await source.connect()).state, "denied");
  assert.equal(state.prefs.on, false);
});

test("what the helper prints is checked, and reset runs tccutil by argument list only for an installed app", async () => {
  assert.throws(() => parseAnswer("nonsense"));
  assert.throws(() => parseAnswer('{"type":"error","message":"x"}'), /no usable answer/);
  const [row] = parseAnswer(
    JSON.stringify({ type: "list", lists: [], reminders: [{ id: "x", due: "soon" }] }),
  ).reminders;
  assert.equal(row.due, "");
  const calls = [];
  const run = (file, args, _options, done) => {
    calls.push([file, ...args]);
    done(null);
  };
  assert.equal(await resetReminders(false, async () => "io.tntfx.jai.desktop", run)(), false);
  assert.equal(await resetReminders(true, async () => "-bad", run)(), false);
  assert.deepEqual(calls, []);
  assert.equal(await resetReminders(true, async () => "io.tntfx.jai.desktop", run)(), true);
  assert.deepEqual(calls, [["/usr/bin/tccutil", "reset", "Reminders", "io.tntfx.jai.desktop"]]);
});
