import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The Mac's time zone as the schedule tools tell it to a model (src/tools/schedules.ts, src/schedules.ts): named on every turn, the zone
// the cron is computed in, and the times they return local with their offset. Read in Istanbul, a zone that is not UTC; some tests
// move the process to Honolulu or New York, as a Mac changing zone while JAI runs, and put it back.
process.env.TZ = "Europe/Istanbul";
const { FixtureChatEngine } = await import("./fixtures/engine.mjs");
const { createMacTools } = await import("../../core/src/mac-tools.ts");
const { nextTimes, localStamp, localDay } = await import("../src/schedule-cron.ts");

const route = { id: "test:fixture", provider: "test", model: "fixture" };
const triggerWords = (definitions) =>
  definitions.find((d) => d.name === "schedule_create").inputSchema.properties.trigger.description;
const inZone = (date, timeZone) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
const withZone = async (t, zone, fn) => {
  const was = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => (process.env.TZ = was));
  return fn();
};

function setup(t, script, clock = new Date(2026, 11, 8, 8, 0)) {
  const dir = mkdtempSync(join(tmpdir(), "jai-schedule-zone-"));
  const toolRegistry = createMacTools({ workspaceRoot: dir });
  let turn = 0;
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry,
    transport: { run: async ({ tools }) => script(++turn, tools) },
    scheduleClock: () => clock,
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    await toolRegistry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, toolRegistry };
}
const call = async (tools, name, args) => {
  const result = await tools.call({ id: `${name}-${Math.random()}`, name, arguments: args });
  assert.equal(result.isError, false, result.content);
  return JSON.parse(result.content);
};

test("the trigger names the zone the cron is computed in, read when the turn lists its tools", (t) => {
  const registry = createMacTools({ workspaceRoot: tmpdir() });
  t.after(() => registry.shutdown());
  const words = (name) =>
    registry
      .snapshot()
      .find((b) => b.definition.name === name)
      .definitionFor("chat").inputSchema.properties.trigger.description;
  const now = new Date();
  for (const name of ["schedule_create", "schedule_change"]) {
    assert.match(
      words(name),
      new RegExp(
        `The Mac's time zone is Europe/Istanbul \\(UTC\\+03:00; today there is ${localDay(now)}\\)\\.`,
      ),
      name,
    );
    assert.match(
      words(name),
      /set it when the user gives a time in another zone \(UTC included\) and write the cron or at in that zone's own time/,
    );
    assert.match(
      words(name),
      /Leave timeZone out for a time with no zone or in the user's own time: it is then Europe\/Istanbul, and follows the Mac if it moves/,
    );
    assert.doesNotMatch(words(name), /moves an hour/);
  }
  // The zone named is the one nextTimes computes in: Monday 09:00 there.
  const [monday] = nextTimes("0 9 * * 1", new Date(2026, 11, 8, 8, 0), 1);
  assert.equal(inZone(monday, "Europe/Istanbul"), "Monday 09:00");
  // The same tools, after the Mac moved: no restart, no new registry.
  return withZone(t, "Pacific/Honolulu", () => {
    assert.match(words("schedule_create"), /The Mac's time zone is Pacific\/Honolulu \(UTC-10:00;/);
    assert.doesNotMatch(words("schedule_create"), /Istanbul \(UTC|then Europe\/Istanbul/);
    const [there] = nextTimes("0 9 * * 1", new Date(), 1);
    assert.equal(inZone(there, "Pacific/Honolulu"), "Monday 09:00");
  });
});

test("each turn of a chat is told the zone as it is then", async (t) => {
  const told = [];
  const { engine } = setup(t, async (_turn, tools) => {
    told.push(triggerWords(tools.definitions));
    return "ok";
  });
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "What zone am I in?");
  await withZone(t, "Pacific/Honolulu", () => engine.send(chat.id, "And now?"));
  assert.match(told[0], /The Mac's time zone is Europe\/Istanbul \(UTC\+03:00;/);
  assert.match(told[1], /The Mac's time zone is Pacific\/Honolulu \(UTC-10:00;/);
});

test("a card's result gives the time now and the first runs, local with their offset and the zone apart; schedule_list's next likewise", async (t) => {
  const results = [];
  let list;
  const { engine } = setup(t, async (turn, tools) => {
    if (turn === 1) {
      results.push(
        await call(tools, "schedule_create", {
          name: "Weekly",
          message: "Plan the week.",
          trigger: { kind: "time", cron: "0 9 * * 1" },
        }),
      );
      return "Card.";
    }
    if (turn === 3) {
      list = await call(tools, "schedule_list", {});
      results.push(
        await call(tools, "schedule_change", {
          id: list[0].id,
          trigger: { kind: "once", at: "2026-12-24T09:00" },
        }),
      );
    }
    return "ok";
  });
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "Every Monday at 9:00 Istanbul time, plan my week.");
  const [created] = results;
  assert.equal(created.state, "waiting");
  assert.equal(created.timeZone, "Europe/Istanbul");
  assert.equal(created.now, "2026-12-08T08:00+03:00");
  assert.deepEqual(created.runs, [
    "2026-12-14T09:00+03:00",
    "2026-12-21T09:00+03:00",
    "2026-12-28T09:00+03:00",
  ]);
  engine.answerDecision(engine.getChat(chat.id).decision.id, 0);
  await engine.whenIdle();
  await engine.send(chat.id, "Make it once, on Christmas Eve.");
  // schedule_list: next as the same instant nextTimes gives, told local; the UI's list() keeps its ISO time.
  assert.equal(list[0].next, "2026-12-14T09:00+03:00");
  const [first] = nextTimes("0 9 * * 1", new Date(2026, 11, 8, 8, 0), 1);
  // A stamp parses back to its instant as it is.
  assert.equal(Date.parse(list[0].next), first.getTime());
  assert.equal(engine.schedules.list()[0].next, first.toISOString());
  assert.deepEqual(results[1].runs, ["2026-12-24T09:00+03:00"]);
});

test("times are told with the offset of their own date, across a daylight saving change", (t) =>
  withZone(t, "America/New_York", () => {
    const runs = nextTimes("0 9 * * *", new Date(2027, 2, 13, 0, 0), 2).map(localStamp);
    assert.deepEqual(runs, ["2027-03-13T09:00-05:00", "2027-03-14T09:00-04:00"]);
  }));

test("an email trigger has no runs, and a paused schedule none to come", async (t) => {
  const results = [];
  const { engine } = setup(t, async (turn, tools) => {
    if (turn === 1)
      results.push(
        await call(tools, "schedule_create", {
          name: "Invoices",
          message: "File the invoice.",
          trigger: { kind: "email", from: "billing@hetzner.com" },
        }),
      );
    if (turn === 3) {
      const [s] = await call(tools, "schedule_list", {});
      results.push(await call(tools, "schedule_change", { id: s.id, enabled: false }));
    }
    return "ok";
  });
  engine.schedules.create({
    name: "Weekly",
    task: "Plan the week.",
    trigger: { kind: "time", cron: "0 9 * * 1" },
  });
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "File Hetzner invoices.");
  assert.equal("runs" in results[0], false);
  assert.equal(results[0].timeZone, "Europe/Istanbul");
  engine.answerDecision(engine.getChat(chat.id).decision.id, 1);
  await engine.whenIdle();
  await engine.send(chat.id, "Pause the weekly one.");
  assert.deepEqual(results[1].runs, []);
});

test("a once trigger is told local, in another zone's offset is taken, and what schedule_list gives goes back to schedule_change", async (t) => {
  const results = [];
  let list;
  const { engine } = setup(t, async (turn, tools) => {
    if (turn === 1)
      results.push(
        await call(tools, "schedule_create", {
          name: "New York call",
          message: "Join the call.",
          // 09:00 in New York on Christmas Eve, as the trigger's words say to write it.
          trigger: { kind: "once", at: "2026-12-24T09:00-05:00" },
        }),
      );
    if (turn === 3) {
      list = await call(tools, "schedule_list", {});
      results.push(
        await call(tools, "schedule_change", {
          id: list[0].id,
          name: "Call",
          trigger: list[0].trigger,
        }),
      );
    }
    return "ok";
  });
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "Remind me to join the 9:00 New York call on Christmas Eve.");
  assert.deepEqual(results[0].runs, ["2026-12-24T17:00+03:00"]);
  engine.answerDecision(engine.getChat(chat.id).decision.id, 0);
  await engine.whenIdle();
  await engine.send(chat.id, "Call it just Call.");
  // Local like next, not UTC: no "Z" beside a local time.
  assert.deepEqual(list[0].trigger, { kind: "once", at: "2026-12-24T17:00+03:00" });
  assert.equal(list[0].next, "2026-12-24T17:00+03:00");
  assert.deepEqual(results[1].runs, ["2026-12-24T17:00+03:00"]);
  engine.answerDecision(engine.getChat(chat.id).decision.id, 0);
  await engine.whenIdle();
  const [saved] = engine.schedules.list();
  assert.equal(saved.name, "Call");
  assert.deepEqual(
    saved.trigger,
    { kind: "once", at: "2026-12-24T14:00:00.000Z" },
    "the same instant",
  );
});

test("schedule_runs tells a run's times local with the offset; the app's runs keep UTC", async (t) => {
  let runs;
  const { engine } = setup(t, async (_turn, tools) => {
    if (tools.definitions.some((d) => d.name === "schedule_runs")) {
      const [s] = await call(tools, "schedule_list", {});
      runs = await call(tools, "schedule_runs", { id: s.id });
    }
    return "ok";
  });
  const s = engine.schedules.create({
    name: "Weekly",
    task: "Plan the week.",
    trigger: { kind: "time", cron: "0 9 * * 1" },
  });
  engine.schedules.runNow(s.id);
  const run = () => engine.schedules.get(s.id).runs[0];
  const end = Date.now() + 3000;
  while (run().state !== "done") {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await engine.send(engine.schedules.chatOf(s.id), "How did it go?");
  const [told] = runs;
  const app = run();
  assert.equal(told.due, "2026-12-08T08:00+03:00");
  assert.equal(app.dueAt, "2026-12-08T05:00:00.000Z");
  for (const [local, utc] of [
    [told.due, app.dueAt],
    [told.started, app.startedAt],
    [told.ended, app.endedAt],
  ]) {
    assert.match(local, /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d)?\+03:00$/);
    assert.match(utc, /Z$/);
    assert.equal(Date.parse(local), Math.floor(Date.parse(utc) / 1000) * 1000);
  }
});
