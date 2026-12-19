import test from "node:test";
import assert from "node:assert/strict";

// Cron for schedules (src/schedule-cron.ts), read in New York time so daylight saving can be tested.
process.env.TZ = "America/New_York";
const { parseCron, nextTimes, dueTimes, describeCron, repeatToCron, cronToRepeat } =
  await import("../src/schedule-cron.ts");

const local = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);
const show = (dates) =>
  dates.map(
    (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`,
  );

test("fields: lists, ranges, steps, names and Sunday as 7", () => {
  const spec = parseCron("*/15 9-17/4 1,15 jan-mar MON-fri");
  assert.deepEqual([...spec.minutes], [0, 15, 30, 45]);
  assert.deepEqual([...spec.hours], [9, 13, 17]);
  assert.deepEqual([...spec.days], [1, 15]);
  assert.deepEqual([...spec.months], [1, 2, 3]);
  assert.deepEqual([...spec.weekdays], [1, 2, 3, 4, 5]);
  assert.deepEqual([...parseCron("0 0 * * 7").weekdays], [0]);
  assert.deepEqual([...parseCron("5/20 * * * *").minutes], [5, 25, 45]);
  assert.equal(parseCron("@daily").source, "@daily");
});

test("a bad cron says what's wrong", () => {
  assert.throws(() => parseCron("* * * *"), /five fields/);
  assert.throws(() => parseCron("75 * * * *"), /Minute 75 is out of range \(0–59\)/);
  assert.throws(() => parseCron("0 9 * * mon-"), /isn't a range/);
  assert.throws(() => parseCron("0 9 * * 5-1"), /runs backwards/);
  assert.throws(() => parseCron("*/0 * * * *"), /above 0/);
  assert.throws(() => parseCron("0 9 x * *"), /isn't a number/);
  assert.throws(() => parseCron("0 0 30 2 *"), /never comes due/);
});

test("next times, strictly after, to the minute", () => {
  const from = local(2026, 12, 8, 9, 0);
  assert.deepEqual(show(nextTimes("0 9 * * 1-5", from, 3)), [
    "2026-12-09 09:00",
    "2026-12-10 09:00",
    "2026-12-11 09:00",
  ]);
  assert.deepEqual(show(nextTimes("0 9 * * 1-5", local(2026, 12, 11, 9, 0, 30), 1)), [
    "2026-12-14 09:00",
  ]);
  assert.deepEqual(show(nextTimes("0 0 29 2 *", from, 1)), ["2028-02-29 00:00"]);
});

test("both day fields restricted: either matches", () => {
  // The 1st of the month or any Monday.
  assert.deepEqual(show(nextTimes("0 8 1 * 1", local(2026, 12, 25), 3)), [
    "2026-12-28 08:00",
    "2027-01-01 08:00",
    "2027-01-04 08:00",
  ]);
});

test("spring forward: a time that doesn't exist is skipped that day", () => {
  // 2027-03-14 02:00 → 03:00 in New York.
  assert.deepEqual(show(nextTimes("30 2 * * *", local(2027, 3, 13, 3, 0), 2)), [
    "2027-03-15 02:30",
    "2027-03-16 02:30",
  ]);
  assert.deepEqual(show(nextTimes("0 * * * *", local(2027, 3, 14, 0, 30), 3)), [
    "2027-03-14 01:00",
    "2027-03-14 03:00",
    "2027-03-14 04:00",
  ]);
});

test("fall back: a time in the repeated hour is due once", () => {
  // 2027-11-07 02:00 → 01:00 in New York; 01:30 happens twice.
  const times = nextTimes("30 1 * * *", local(2027, 11, 6, 12, 0), 2);
  assert.deepEqual(show(times), ["2027-11-07 01:30", "2027-11-08 01:30"]);
  const hourly = nextTimes("*/30 * * * *", local(2027, 11, 7, 0, 45), 4);
  assert.deepEqual(show(hourly), [
    "2027-11-07 01:00",
    "2027-11-07 01:30",
    "2027-11-07 02:00",
    "2027-11-07 02:30",
  ]);
});

test("due times in a window keep the newest and count the rest", () => {
  const { times, earlier } = dueTimes(
    "0 * * * *",
    local(2026, 12, 8, 0, 0),
    local(2026, 12, 8, 23, 59),
    5,
  );
  assert.deepEqual(show(times), [
    "2026-12-08 19:00",
    "2026-12-08 20:00",
    "2026-12-08 21:00",
    "2026-12-08 22:00",
    "2026-12-08 23:00",
  ]);
  assert.equal(earlier, 18);
  const none = dueTimes("0 9 * * *", local(2026, 12, 8, 9, 0), local(2026, 12, 8, 10, 0));
  assert.deepEqual(none, { times: [], earlier: 0 });
  const edge = dueTimes("0 9 * * *", local(2026, 12, 8, 8, 0), local(2026, 12, 8, 9, 0));
  assert.deepEqual(show(edge.times), ["2026-12-08 09:00"]);
});

test("words", () => {
  assert.equal(describeCron("0 9 * * 1-5"), "Weekdays at 09:00");
  assert.equal(describeCron("30 8 * * *"), "Every day at 08:30");
  assert.equal(describeCron("0 10 * * sat,sun"), "Weekends at 10:00");
  assert.equal(describeCron("0 10 * * 4,1"), "Mondays and Thursdays at 10:00");
  assert.equal(describeCron("0 9,17 * * *"), "Every day at 09:00 and 17:00");
  assert.equal(describeCron("15 * * * *"), "Every hour at :15");
  assert.equal(describeCron("*/10 * * * *"), "Every 10 minutes");
  assert.equal(describeCron("0 9 1 * *"), "The 1st of every month at 09:00");
  assert.equal(describeCron("0 9 22 * *"), "The 22nd of every month at 09:00");
  assert.equal(describeCron("0 9 8 3 *"), "Every 8 March at 09:00");
  assert.equal(describeCron("0 9 1 * 1"), "Cron 0 9 1 * 1");
  assert.equal(describeCron("nonsense"), "Cron nonsense");
});

test("the Repeat menu round-trips through cron", () => {
  const cases = [
    [{ kind: "daily", time: "08:30" }, "30 8 * * *"],
    [{ kind: "weekdays", time: "09:00" }, "0 9 * * 1-5"],
    [{ kind: "weekly", days: [4, 1], time: "10:00" }, "0 10 * * 1,4"],
    [{ kind: "monthly", day: 1, time: "09:00" }, "0 9 1 * *"],
    [{ kind: "hourly", minute: 15 }, "15 * * * *"],
  ];
  for (const [repeat, cron] of cases) {
    assert.equal(repeatToCron(repeat), cron);
    const back = cronToRepeat(cron);
    assert.equal(repeatToCron(back), cron);
  }
  assert.deepEqual(cronToRepeat("0 9 1 * 1"), { kind: "cron", cron: "0 9 1 * 1" });
  assert.throws(() => repeatToCron({ kind: "daily", time: "9:00" }), /isn't a time/);
  assert.throws(
    () => repeatToCron({ kind: "weekly", days: [], time: "09:00" }),
    /at least one day/,
  );
});

test("checks every 30 seconds through a fall-back night find a time in the repeated hour once", () => {
  for (const cron of ["30 1 * * *", "*/15 * * * *"]) {
    let from = local(2027, 11, 6, 23, 0);
    const found = [];
    for (let i = 0; i < 4 * 120; i++) {
      const to = new Date(from.getTime() + 30_000);
      found.push(...dueTimes(cron, from, to).times);
      from = to;
    }
    const keys = found.map((d) => d.getTime());
    assert.equal(new Set(keys).size, keys.length, `${cron}: no time twice`);
    if (cron === "30 1 * * *") assert.equal(found.length, 1);
    // Four real hours from 23:00 EDT end at 02:00 EST: 23:15 to 01:45 on the first pass, then 02:00. The second pass through 01:xx is
    // not new time.
    else assert.equal(found.length, 3 + 4 + 4 + 1);
  }
});
