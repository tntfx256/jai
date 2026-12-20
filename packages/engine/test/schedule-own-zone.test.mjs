import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// A schedule's own time zone (src/schedule-cron.ts, src/schedules.ts, src/tools/schedules.ts): its cron and once time are read there,
// so it keeps its wall time across both zones' daylight saving changes. The Mac is in New York, which changes its clocks on dates other
// than London's and Istanbul's (Istanbul doesn't change them at all).
process.env.TZ = "America/New_York";
const { FixtureChatEngine } = await import("./fixtures/engine.mjs");
const { createMacTools } = await import("../../core/src/mac-tools.ts");
const { nextTimes, dueTimes, localStamp, wallInstant, wallParts, zoneName } =
  await import("../src/schedule-cron.ts");
const { cleanScheduleInput, triggerWords } = await import("../src/schedules.ts");

const route = { id: "test:fixture", provider: "test", model: "fixture" };
const iso = (dates) => dates.map((d) => d.toISOString().slice(0, 16));
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("Timed out");
    await delay(5);
  }
};

function setup(t, run = async () => "Done.") {
  const dir = mkdtempSync(join(tmpdir(), "jai-schedule-own-zone-"));
  const toolRegistry = createMacTools({ workspaceRoot: dir });
  let now = new Date("2026-12-08T13:00:00Z");
  let turn = 0;
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry,
    transport: { run: (request) => run(++turn, request.tools) },
    scheduleClock: () => now,
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    await toolRegistry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, set: (date) => (now = date) };
}
const stored = (engine, id) =>
  engine.db.prepare("SELECT trigger, checked_at FROM schedules WHERE id=?").get(id);

test("09:00 in Istanbul stays 09:00 there when New York changes its clocks; the converted cron drifts an hour", () => {
  const from = new Date("2027-03-12T12:00:00Z");
  assert.deepEqual(iso(nextTimes("0 9 * * *", from, 4, "Europe/Istanbul")), [
    "2027-03-13T06:00",
    "2027-03-14T06:00",
    "2027-03-15T06:00",
    "2027-03-16T06:00",
  ]);
  // The same time converted into the Mac's zone in winter (01:00 EST): an hour early from 15 March, after New York moves to EDT at
  // 02:00 on the 14th.
  assert.deepEqual(iso(nextTimes("0 1 * * *", from, 3)), [
    "2027-03-13T06:00",
    "2027-03-14T06:00",
    "2027-03-15T05:00",
  ]);
});

test("daylight saving in the schedule's own zone: a skipped time isn't due that day, a repeated one is due once", () => {
  // London: 28 March 2027 has no 01:30; 31 October 2027 has two.
  assert.deepEqual(
    iso(nextTimes("30 1 * * *", new Date("2027-03-27T00:00:00Z"), 3, "Europe/London")),
    ["2027-03-27T01:30", "2027-03-29T00:30", "2027-03-30T00:30"],
  );
  assert.deepEqual(
    iso(nextTimes("30 1 * * *", new Date("2027-10-30T00:00:00Z"), 3, "Europe/London")),
    ["2027-10-30T00:30", "2027-10-31T00:30", "2027-11-01T01:30"],
  );
  // Checks every 30 seconds through London's fall-back night find each quarter hour once, the repeated hour's second pass not at all.
  let from = new Date("2027-10-30T23:00:00Z");
  const found = [];
  for (let i = 0; i < 4 * 120; i++) {
    const to = new Date(from.getTime() + 30_000);
    found.push(...dueTimes("*/15 * * * *", from, to, 20, "Europe/London").times);
    from = to;
  }
  const keys = found.map((d) => d.getTime());
  assert.equal(new Set(keys).size, keys.length);
  // 23:00 GMT on the 30th is 00:00 BST: 00:15 to 01:45 BST, then 01:00 to 01:59 GMT is the repeat, then 02:00 and on.
  assert.equal(iso(found)[0], "2027-10-30T23:15");
  assert.ok(!iso(found).includes("2027-10-31T01:15"), "the second 01:15 is not new time");
  assert.ok(iso(found).includes("2027-10-31T02:00"));
});

test("zone names, wall times and stamps", () => {
  assert.equal(zoneName("europe/istanbul"), "Europe/Istanbul");
  assert.equal(zoneName(" UTC "), "UTC");
  // An alias the zone list may not hold is kept as given: it names the same zone.
  assert.equal(zoneName("Asia/Kolkata"), "Asia/Kolkata");
  assert.throws(
    () => zoneName("Mars/Olympus"),
    /isn't a time zone: give an IANA name like Europe\/Istanbul/,
  );
  assert.throws(() => zoneName(""), /isn't a time zone/);
  assert.equal(
    wallInstant("2026-12-24T09:00", "America/Los_Angeles").toISOString(),
    "2026-12-24T17:00:00.000Z",
  );
  // No zone: the Mac's, as new Date() reads it.
  assert.equal(wallInstant("2026-12-24T09:00").getTime(), new Date("2026-12-24T09:00").getTime());
  // London's fall-back 01:30: its first pass; its spring-forward 01:30, as the clocks before the change read it.
  assert.equal(
    wallInstant("2027-10-31T01:30", "Europe/London").toISOString(),
    "2027-10-31T00:30:00.000Z",
  );
  assert.equal(
    wallInstant("2027-03-28T01:30", "Europe/London").toISOString(),
    "2027-03-28T01:30:00.000Z",
  );
  assert.equal(wallInstant("2026-12-24T09:00+03:00", "Europe/London"), null);
  assert.equal(wallInstant("2026-02-30T09:00", "Europe/London"), null);
  const at = new Date("2026-12-24T06:00:00Z");
  assert.equal(localStamp(at, "Europe/Istanbul"), "2026-12-24T09:00+03:00");
  assert.equal(localStamp(at), "2026-12-24T01:00-05:00");
  assert.deepEqual(wallParts(at, "Europe/Istanbul"), { date: "2026-12-24", time: "09:00" });
});

test("a trigger's zone: checked, left out when none, kept by a change that doesn't name one, dropped from email", () => {
  const time = (trigger, base) =>
    cleanScheduleInput({ name: "Brief", task: "Brief me.", trigger }, base).trigger;
  assert.deepEqual(time({ kind: "time", cron: "0 9 * * 1", timeZone: "europe/istanbul" }), {
    kind: "time",
    cron: "0 9 * * 1",
    timeZone: "Europe/Istanbul",
  });
  for (const timeZone of ["", null, undefined, "  "])
    assert.deepEqual(time({ kind: "time", cron: "0 9 * * 1", timeZone }), {
      kind: "time",
      cron: "0 9 * * 1",
    });
  assert.throws(
    () => time({ kind: "time", cron: "0 9 * * 1", timeZone: "Nowhere" }),
    /isn't a time zone/,
  );
  assert.deepEqual(time({ kind: "email", from: "a@b.c", timeZone: "Europe/Istanbul" }), {
    kind: "email",
    from: "a@b.c",
  });
  const base = cleanScheduleInput({
    name: "Brief",
    task: "Brief me.",
    trigger: { kind: "time", cron: "0 9 * * 1", timeZone: "Europe/Istanbul" },
  });
  assert.equal(time({ kind: "time", cron: "0 10 * * 1" }, base).timeZone, "Europe/Istanbul");
  assert.equal(time({ kind: "time", cron: "0 10 * * 1", timeZone: "" }, base).timeZone, undefined);
  // A once time given as wall time is read in its zone.
  assert.deepEqual(
    time({ kind: "once", at: "2026-12-24T09:00", timeZone: "America/Los_Angeles" }),
    { kind: "once", at: "2026-12-24T17:00:00.000Z", timeZone: "America/Los_Angeles" },
  );
  // A kind switch keeps the zone too.
  assert.equal(time({ kind: "once", at: "2026-12-24T09:00" }, base).at, "2026-12-24T06:00:00.000Z");
  assert.equal(time({ kind: "once", at: "2026-12-24T09:00" }, base).timeZone, "Europe/Istanbul");
  // Milliseconds or a space are wall time in the zone; a date that doesn't exist, or 24:00, is refused, not read in the Mac's zone.
  const ny = (at) => time({ kind: "once", at, timeZone: "America/New_York" }).at;
  assert.equal(ny("2026-12-24T09:00:00.000"), "2026-12-24T14:00:00.000Z");
  assert.equal(ny("2026-12-24 09:00"), "2026-12-24T14:00:00.000Z");
  assert.equal(ny("2026-12-24T09:00:00.000Z"), "2026-12-24T09:00:00.000Z");
  for (const bad of ["2026-02-30T09:00", "2026-12-24T24:00", "tomorrow"])
    assert.throws(() => ny(bad), /needs a date and time like 2026-12-24T09:00/, bad);
  assert.equal(zoneName("asia/kolkata"), "Asia/Kolkata");
  assert.equal(
    triggerWords({ kind: "time", cron: "0 9 * * 1-5", timeZone: "Europe/Istanbul" }),
    "Weekdays at 09:00, Istanbul time",
  );
  assert.equal(
    triggerWords({ kind: "once", at: "2026-12-24T17:00:00.000Z", timeZone: "America/Los_Angeles" }),
    "Once, 24 Dec 2026, 09:00, Los Angeles time",
  );
  assert.equal(triggerWords({ kind: "time", cron: "0 9 * * 1-5" }), "Weekdays at 09:00");
});

test("a zoned schedule comes due at its own 09:00, and a schedule saved without a zone is written as it was", async (t) => {
  const { engine, set } = setup(t);
  const s = engine.schedules.create({
    name: "Istanbul brief",
    task: "Brief me.",
    trigger: { kind: "time", cron: "0 9 * * *", timeZone: "Europe/Istanbul" },
  });
  assert.equal(s.words, "Every day at 09:00, Istanbul time");
  assert.equal(s.next, "2026-12-09T06:00:00.000Z");
  set(new Date("2026-12-09T06:00:20Z"));
  engine.schedules.check();
  await until(() => engine.schedules.get(s.id).runs[0]?.state === "done");
  assert.equal(engine.schedules.get(s.id).runs[0].dueAt, "2026-12-09T06:00:00.000Z");

  // A schedule from before zones: saved again unchanged (the editor sends "" for This Mac), it keeps its row and starts nothing over.
  const old = engine.schedules.create({
    name: "Old",
    task: "Old task.",
    trigger: { kind: "time", cron: "0 9 * * 1-5" },
  });
  const was = stored(engine, old.id);
  assert.equal(was.trigger, '{"kind":"time","cron":"0 9 * * 1-5"}');
  set(new Date("2026-12-10T12:00:00Z"));
  engine.schedules.update(old.id, {
    name: "Old",
    task: "Old task.",
    trigger: { kind: "time", cron: "0 9 * * 1-5", timeZone: "" },
  });
  assert.deepEqual(stored(engine, old.id), was);
  engine.schedules.setEnabled(old.id, true);
  assert.deepEqual(stored(engine, old.id), was);
  // A zone is a new trigger: it counts from now.
  engine.schedules.update(old.id, {
    trigger: { kind: "time", cron: "0 9 * * 1-5", timeZone: "Europe/Istanbul" },
  });
  assert.equal(stored(engine, old.id).checked_at, "2026-12-10T12:00:00.000Z");
});

test("the tools take a zone, and tell runs in the schedule's zone and the time now in the Mac's", async (t) => {
  const results = [];
  const { engine } = setup(t, async (turn, tools) => {
    const call = async (name, args) => {
      const r = await tools.call({ id: `${name}-${turn}`, name, arguments: args });
      return r.isError ? { error: r.content } : JSON.parse(r.content);
    };
    if (turn === 1) {
      results.push(
        await call("schedule_create", {
          name: "Weekly",
          message: "Plan the week.",
          trigger: { kind: "time", cron: "0 9 * * 1", timeZone: "Europe/Istanbul" },
        }),
      );
      return "Card.";
    }
    if (turn === 3) results.push(await call("schedule_list", {}));
    if (turn === 4)
      results.push(
        await call("schedule_create", {
          name: "Bad",
          message: "x",
          trigger: { kind: "time", cron: "0 9 * * 1", timeZone: "Atlantis/Lost" },
        }),
      );
    return "ok";
  });
  const chat = engine.createChat("Plans");
  await engine.send(chat.id, "Every Monday at 9:00 Istanbul time, plan my week.");
  const [created] = results;
  assert.equal(created.timeZone, "America/New_York");
  assert.equal(created.now, "2026-12-08T08:00-05:00");
  assert.deepEqual(created.runs, [
    "2026-12-14T09:00+03:00",
    "2026-12-21T09:00+03:00",
    "2026-12-28T09:00+03:00",
  ]);
  engine.answerDecision(engine.getChat(chat.id).decision.id, 0);
  await engine.whenIdle();
  await engine.send(chat.id, "List them.");
  const [listed] = results[1];
  assert.deepEqual(listed.trigger, {
    kind: "time",
    cron: "0 9 * * 1",
    timeZone: "Europe/Istanbul",
  });
  assert.equal(listed.when, "Mondays at 09:00, Istanbul time");
  assert.equal(listed.next, "2026-12-14T09:00+03:00");
  await engine.send(chat.id, "And a bad one.");
  assert.match(results[2].error, /"Atlantis\/Lost" isn't a time zone/);
});
