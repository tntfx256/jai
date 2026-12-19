/**
 * The Calendar pane's dates and layout (docs/planner-plan.md, part 3): which days a Day, Week or Month shows, moving in time, their titles,
 * and how events that overlap share a column. A day is a "YYYY-MM-DD" string and is counted in UTC, so no clock change can move it; plain
 * `Date`, no date library. Weeks start on Monday, as the boards draw them.
 */
import { addDays, daysBetween, utcOf } from "@jai/engine/zoned-time";
import type { PlannerView } from "./Planner";

const iso = (instant: number) => new Date(instant).toISOString().slice(0, 10);

export const addDay = addDays;
/** How many days from `from` to `to`, both counted. */
export const dayCount = (from: string, to: string) => daysBetween(from, to) + 1;
/** Monday 0 to Sunday 6. */
const weekIndex = (day: string) => (new Date(utcOf(day)).getUTCDay() + 6) % 7;
export const mondayOf = (day: string) => addDay(day, -weekIndex(day));

/** The first and last day a view shows around `day`. A month is always six weeks: 42 cells from the Monday on or before the 1st. */
export function rangeOf(view: PlannerView, day: string): { from: string; to: string } {
  if (view === "day") return { from: day, to: day };
  const from = mondayOf(view === "week" ? day : `${day.slice(0, 8)}01`);
  return { from, to: addDay(from, view === "week" ? 6 : 41) };
}

/** The day one step before or after: a day, a week, or a month (the same date, or the month's last when it is shorter). */
export function moveDay(view: PlannerView, day: string, by: -1 | 1): string {
  if (view !== "month") return addDay(day, by * (view === "week" ? 7 : 1));
  const [y, m, d] = day.split("-").map(Number);
  const last = new Date(Date.UTC(y, m - 1 + by + 1, 0));
  return iso(Date.UTC(last.getUTCFullYear(), last.getUTCMonth(), Math.min(d, last.getUTCDate())));
}

/** A typed time as HH:MM: "9", "930", "9:30" and "09.30" are read, and "9:30 pm" or "12 a.m."; null for anything else. */
export function clockOf(typed: string): string | null {
  const [, h, m = "00", half] =
    /^(\d{1,2}?)(?:[:.]?(\d{2}))?(?:\s*([ap])\.?m\.?)?$/i.exec(typed.trim()) ?? [];
  if (h === undefined || Number(m) > 59) return null;
  // With am or pm the hours are 1 to 12, and 12 is the start of its half.
  if (half ? Number(h) < 1 || Number(h) > 12 : Number(h) > 23) return null;
  const hour = half ? (Number(h) % 12) + (half.toLowerCase() === "p" ? 12 : 0) : Number(h);
  return `${String(hour).padStart(2, "0")}:${m}`;
}

/** A day as the calendar picker holds it, at this Mac's midnight; undefined for anything but "YYYY-MM-DD". */
export function pickedDate(day: string): Date | undefined {
  const [, y, m, d] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day) ?? [];
  return y ? new Date(Number(y), Number(m) - 1, Number(d)) : undefined;
}
/** The "YYYY-MM-DD" of a day picked there. */
export const pickedDay = (date: Date) =>
  [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((n) => String(n).padStart(2, "0"))
    .join("-");

const english = (day: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat("en-US", { timeZone: "UTC", ...options }).format(utcOf(day));
const monthDay = (day: string) => english(day, { month: "long", day: "numeric" });

/** The title for what is shown, in full. */
export function titleOf(view: PlannerView, day: string): string {
  if (view === "day")
    return english(day, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  if (view === "month") return english(day, { month: "long", year: "numeric" });
  const { from, to } = rangeOf("week", day);
  if (from.slice(0, 7) === to.slice(0, 7))
    return `${monthDay(from)} – ${Number(to.slice(8))}, ${to.slice(0, 4)}`;
  if (from.slice(0, 4) === to.slice(0, 4))
    return `${monthDay(from)} – ${monthDay(to)}, ${to.slice(0, 4)}`;
  return `${monthDay(from)}, ${from.slice(0, 4)} – ${monthDay(to)}, ${to.slice(0, 4)}`;
}

/** The hours a time grid draws: 8 to 20, widened to whatever is earlier or later. Times are minutes after midnight. */
export function hoursOf(events: readonly { start?: number; end?: number }[]) {
  let from = 8;
  let to = 20;
  for (const e of events) {
    if (e.start === undefined) continue;
    from = Math.min(from, Math.floor(e.start / 60));
    to = Math.max(to, Math.ceil((e.end ?? e.start) / 60), Math.floor(e.start / 60) + 1);
  }
  return { from: Math.max(0, from), to: Math.min(24, to) };
}

/** The shortest an event is taken to be when placing it, so one of a few minutes still has room for its title. */
const MIN_MINUTES = 20;

/**
 * Side by side for events that overlap: each gets a lane, and `lanes` says how many its group of overlapping events uses. In the order
 * given back, `lanes` 1 means the whole column.
 */
export function laneOut<T extends { id: string; start?: number; end?: number }>(
  events: readonly T[],
): Map<string, { lane: number; lanes: number }> {
  const out = new Map<string, { lane: number; lanes: number }>();
  const timed = events
    .filter((e) => e.start !== undefined)
    .map((e) => ({
      id: e.id,
      start: e.start!,
      end: Math.max(e.end ?? e.start!, e.start! + MIN_MINUTES),
    }))
    .sort((a, b) => a.start - b.start || b.end - a.end);
  let group: string[] = [];
  let ends: number[] = [];
  const close = () => {
    for (const id of group) out.get(id)!.lanes = ends.length;
    group = [];
    ends = [];
  };
  for (const e of timed) {
    if (group.length && e.start >= Math.max(...ends)) close();
    let lane = ends.findIndex((end) => end <= e.start);
    if (lane < 0) lane = ends.length;
    ends[lane] = e.end;
    group.push(e.id);
    out.set(e.id, { lane, lanes: 1 });
  }
  close();
  return out;
}
