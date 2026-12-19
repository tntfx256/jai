import test, { after } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// The Calendar pane's dates and layout (renderer/src/mac/plannerDates.ts): the six-week month, moving in time, titles, the hours a grid
// draws and how overlapping events share a column.
const { rangeOf, moveDay, titleOf, hoursOf, laneOut, dayCount, addDay } =
  await load("plannerDates");
await stopEsbuild();
after(() => dom.close());

const month = (day) => rangeOf("month", day);

test("a month is always six weeks from a Monday: one that starts on a Monday, a short February, a year's end", () => {
  // June 2026 starts on a Monday: the first cell is the 1st.
  assert.deepEqual(month("2026-06-17"), { from: "2026-06-01", to: "2026-07-12" });
  // December 2026 starts on a Tuesday (the board's month).
  assert.deepEqual(month("2026-12-11"), { from: "2026-11-30", to: "2027-01-10" });
  // February 2027 is exactly four weeks from a Monday, and still draws six.
  assert.deepEqual(month("2027-02-14"), { from: "2027-02-01", to: "2027-03-14" });
  // One that starts on a Sunday reaches back six days.
  assert.deepEqual(month("2026-11-30"), { from: "2026-10-26", to: "2026-12-06" });
  for (let day = "2026-01-15"; day < "2029-01-01"; day = addDay(day, 31)) {
    const { from, to } = month(day);
    assert.equal(dayCount(from, to), 42, day);
    assert.equal(new Date(`${from}T00:00:00Z`).getUTCDay(), 1, day);
    assert.ok(from <= `${day.slice(0, 8)}01` && to >= `${day.slice(0, 8)}28`, day);
  }
});

test("a week runs Monday to Sunday, a day is itself", () => {
  assert.deepEqual(rangeOf("week", "2026-12-13"), { from: "2026-12-07", to: "2026-12-13" });
  assert.deepEqual(rangeOf("week", "2026-12-07"), { from: "2026-12-07", to: "2026-12-13" });
  assert.deepEqual(rangeOf("day", "2026-12-07"), { from: "2026-12-07", to: "2026-12-07" });
});

test("moving steps a day, a week or a month, across the year, and a long month's end stays in the short one", () => {
  assert.equal(moveDay("day", "2026-12-31", 1), "2027-01-01");
  assert.equal(moveDay("week", "2027-01-01", -1), "2026-12-25");
  assert.equal(moveDay("month", "2026-12-11", 1), "2027-01-11");
  assert.equal(moveDay("month", "2027-01-11", -1), "2026-12-11");
  assert.equal(moveDay("month", "2027-01-31", 1), "2027-02-28");
  assert.equal(moveDay("month", "2028-03-31", -1), "2028-02-29");
});

test("titles as the boards write them, with the month or year named twice only when the week crosses it", () => {
  assert.equal(titleOf("day", "2026-12-11"), "Friday, December 11, 2026");
  assert.equal(titleOf("week", "2026-12-11"), "December 7 – 13, 2026");
  assert.equal(titleOf("week", "2026-12-01"), "November 30 – December 6, 2026");
  assert.equal(titleOf("week", "2027-01-01"), "December 28, 2026 – January 3, 2027");
  assert.equal(titleOf("month", "2026-12-11"), "December 2026");
});

test("a grid draws 8 to 20, wider for an earlier or later event, never past the day", () => {
  assert.deepEqual(hoursOf([]), { from: 8, to: 20 });
  assert.deepEqual(hoursOf([{ start: 6 * 60 + 30, end: 7 * 60 }, { end: 0 }]), {
    from: 6,
    to: 20,
  });
  assert.deepEqual(hoursOf([{ start: 22 * 60, end: 24 * 60 }]), { from: 8, to: 24 });
  assert.deepEqual(hoursOf([{ start: 23 * 60 + 50, end: 23 * 60 + 50 }]), { from: 8, to: 24 });
});

test("events that overlap share the column side by side; ones that only touch do not", () => {
  const ev = (id, start, end) => ({ id, start: start * 60, end: end * 60 });
  const lanes = laneOut([
    ev("a", 9, 11),
    ev("b", 10, 12),
    ev("c", 11, 12),
    ev("d", 12, 13),
    ev("e", 14, 15),
    ev("f", 14, 15),
    ev("g", 14.5, 16),
    { id: "allday" },
  ]);
  // a, b, c are one group: c takes a's lane once a ended.
  assert.deepEqual(lanes.get("a"), { lane: 0, lanes: 2 });
  assert.deepEqual(lanes.get("b"), { lane: 1, lanes: 2 });
  assert.deepEqual(lanes.get("c"), { lane: 0, lanes: 2 });
  assert.deepEqual(lanes.get("d"), { lane: 0, lanes: 1 });
  assert.equal(lanes.get("e").lanes, 3);
  assert.deepEqual(new Set(["e", "f", "g"].map((id) => lanes.get(id).lane)), new Set([0, 1, 2]));
  assert.ok(!lanes.has("allday"));
});
