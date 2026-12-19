import test from "node:test";
import assert from "node:assert/strict";

const { canonicalZone, clockAt, hhmm, instantOf, isDay, startOfDay, validZone } =
  await import("../src/zoned-time.ts");
const { nextTimes, wallInstant } = await import("../src/schedule-cron.ts");

const at = (time) => new Date(time).toISOString().slice(0, 16);

test("a skipped or repeated wall time: the Planner's reading and a schedule's stay as they were", () => {
  // [zone, wall time, Planner, a schedule's once]
  for (const [zone, wall, planner, schedule] of [
    ["Europe/Berlin", "2026-03-29T02:30", "2026-03-29T01:30", "2026-03-29T01:30"],
    ["Europe/Berlin", "2026-10-25T02:30", "2026-10-25T01:30", "2026-10-25T00:30"],
    ["America/New_York", "2026-03-08T02:30", "2026-03-08T06:30", "2026-03-08T07:30"],
    ["America/New_York", "2026-11-01T01:30", "2026-11-01T05:30", "2026-11-01T05:30"],
  ]) {
    assert.equal(at(instantOf(`${wall}:00`, zone)), planner, `${zone} ${wall}`);
    assert.equal(at(wallInstant(wall, zone)), schedule, `${zone} ${wall}`);
  }
  // A cron skips the time the clocks skip.
  assert.equal(
    at(nextTimes("30 2 * * *", new Date("2026-03-28T18:00:00Z"), 1, "Europe/Berlin")[0]),
    "2026-03-30T00:30",
  );
  assert.equal(at(startOfDay("2026-03-29", "Europe/Berlin")), "2026-03-28T23:00");
});

test("days, zones and clocks", () => {
  assert.ok(isDay("2028-02-29"));
  for (const not of ["2026-02-29", "2026-02-31", "2026-13-01", "2026-12-32", "2026-1-01", 5])
    assert.equal(isDay(not), false, String(not));
  assert.ok(validZone("Europe/Istanbul"));
  assert.equal(validZone("Mars/Base"), false);
  assert.equal(canonicalZone("europe/istanbul"), "Europe/Istanbul");
  assert.equal(canonicalZone(""), null);
  assert.equal(hhmm(24 * 60), "24:00");
  assert.equal(clockAt(Date.parse("2026-12-24T21:05:00Z"), "Europe/Istanbul"), "00:05");
});
