import test, { after } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import { load } from "./fixtures/renderer-load.mjs";

// The editor's time zone (SchedulesHost.tsx, docs/design/schedules.md "A time zone per schedule"): This Mac is "", a zone of its own is
// sent with the trigger, a one-time schedule opens and saves at the same instant, and the next runs are told in this Mac's time.
process.env.TZ = "Europe/Istanbul";
const { editorFrom, editorView, triggerFrom } = await load("SchedulesHost");
after(() => stopEsbuild());

const now = new Date("2026-12-10T10:00:00Z");
const base = (trigger) =>
  editorFrom({ name: "Standup", task: "Notes.", trigger }, { route: "automatic" });

test("This Mac sends an empty zone, so a saved schedule loses one it had; another zone goes with the trigger", () => {
  const mac = base({ kind: "time", cron: "0 9 * * 1-5" });
  assert.equal(mac.timeZone, "");
  assert.deepEqual(triggerFrom(mac, now), { kind: "time", cron: "0 9 * * 1-5", timeZone: "" });
  const ny = base({ kind: "time", cron: "0 9 * * 1-5", timeZone: "America/New_York" });
  assert.equal(ny.timeZone, "America/New_York");
  assert.deepEqual(triggerFrom(ny, now), {
    kind: "time",
    cron: "0 9 * * 1-5",
    timeZone: "America/New_York",
  });
});

test("a one-time schedule in another zone opens at its own wall time and saves at the same instant", () => {
  const at = "2026-12-24T14:00:00.000Z"; // 09:00 in New York, 17:00 here.
  const value = base({ kind: "once", at, timeZone: "America/New_York" });
  assert.equal(value.repeat, "Once");
  assert.equal(value.date, "2026-12-24");
  assert.equal(value.time, "09:00");
  assert.deepEqual(triggerFrom(value, now), { kind: "once", at, timeZone: "America/New_York" });
  // Switched to This Mac, the same wall time is read here.
  assert.equal(triggerFrom({ ...value, timeZone: "" }, now).at, "2026-12-24T06:00:00.000Z");
});

test("the next runs are in this Mac's time, labelled when the schedule has a zone; the menu lists This Mac and the zones", () => {
  const ny = editorView(base({ kind: "time", cron: "0 9 * * 1-5", timeZone: "America/New_York" }), {
    now,
  });
  assert.equal(ny.nextHere, true);
  // Thursday 13:00 here: New York's 09:00 is 17:00 here, today, tomorrow and Monday.
  assert.deepEqual(ny.next, ["Today 17:00", "Tomorrow 17:00", "Mon 14 Dec 17:00"]);
  assert.equal(ny.macZone, "Europe/Istanbul");
  assert.ok(ny.zones.includes("America/New_York") && ny.zones.includes("UTC"));
  const mac = editorView(base({ kind: "time", cron: "0 9 * * 1-5" }), { now });
  assert.equal(mac.nextHere, false);
  assert.deepEqual(mac.next, ["Tomorrow 09:00", "Mon 14 Dec 09:00", "Tue 15 Dec 09:00"]);
});
