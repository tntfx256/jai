/**
 * Days and time zones, for the engine, the main process and the renderer, in plain `Date` and `Intl`: no date library and nothing of
 * Node's. A day is a "YYYY-MM-DD" string; an instant is milliseconds since the epoch; a "wall" time is a zone's clock reading written
 * as the UTC milliseconds of the same fields, so arithmetic on it is plain UTC arithmetic. A day can be 23 or 25 hours long.
 */

/** The Mac's own zone. */
export const macZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const formats = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string) {
  let found = formats.get(zone);
  if (!found) {
    found = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formats.set(zone, found);
  }
  return found;
}

/** A zone name Intl knows. */
export function validZone(zone: string): boolean {
  try {
    formatter(zone);
    return true;
  } catch {
    return false;
  }
}

/** A zone as Intl spells it; null for one it doesn't know. */
export function canonicalZone(zone: string): string | null {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** A zone's wall time at an instant, to the second. */
export function wallAt(at: number, zone: string): number {
  const p: Record<string, number> = {};
  for (const { type, value } of formatter(zone).formatToParts(at)) p[type] = Number(value);
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour! % 24, p.minute!, p.second!);
}

/** The zone's offset from UTC at an instant, in milliseconds (wall minus instant). */
export const offsetAt = (at: number, zone: string) =>
  wallAt(at, zone) - (at - (((at % 1000) + 1000) % 1000));

// A wall time the zone skips or repeats is read two ways, and they differ on purpose.

/**
 * The Planner's reading of a wall time: one instant, by two passes of the offset. East of UTC a repeated time is its later pass and a
 * skipped one is the hour after the gap; west of UTC a repeated time is its first pass and a skipped one is the hour before the gap.
 */
function instantOfWall(wall: number, zone: string): number {
  const first = wall - offsetAt(wall, zone);
  return wall - offsetAt(first, zone);
}

/**
 * A schedule's reading: the instants a wall time names, earliest first — none in a spring-forward gap, two in a fall-back repeat.
 * `before` and `after` are the zone's offsets either side of it; when they are the same the wall time has one instant.
 */
export function instantsOf(wall: number, zone: string, before: number, after: number): number[] {
  if (before === after) return [wall - before];
  const out = new Set<number>();
  for (const offset of [before, after]) {
    const at = wall - offset;
    if (offsetAt(at, zone) === offset) out.add(at);
  }
  return [...out].sort((a, b) => a - b);
}

/** A day as the instant its date starts in UTC. */
export const utcOf = (day: string) => Date.parse(`${day}T00:00:00Z`);
const dayAt = (utc: number) => new Date(utc).toISOString().slice(0, 10);

/** Whether this is a date that exists, written "YYYY-MM-DD". */
export const isDay = (value: unknown): value is string =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(utcOf(value)) &&
  dayAt(utcOf(value)) === value;

/** The day n days after (or before) this one. */
export const addDays = (day: string, n: number) => dayAt(utcOf(day) + n * 86_400_000);

/** How many days from `from` to `to` (negative when to is earlier). */
export const daysBetween = (from: string, to: string) =>
  Math.round((utcOf(to) - utcOf(from)) / 86_400_000);

/** The days from..to, one string each, 400 at most. */
export function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let day = from; daysBetween(day, to) >= 0 && out.length < 400; day = addDays(day, 1))
    out.push(day);
  return out;
}

/** The instant a day starts in a zone. */
export const startOfDay = (day: string, zone: string): number => instantOfWall(utcOf(day), zone);

/** The day an instant falls on in a zone. */
export const dayOf = (instant: number, zone: string): string => dayAt(wallAt(instant, zone));

/** Minutes after midnight in the zone. */
export function minutesOf(instant: number, zone: string): number {
  const wall = new Date(wallAt(instant, zone));
  return wall.getUTCHours() * 60 + wall.getUTCMinutes();
}

/** Minutes after midnight as "HH:MM". The end of a day, 1440, is "24:00". */
export const hhmm = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** The time an instant shows on a zone's clock, "HH:MM". */
export const clockAt = (instant: number, zone: string) => hhmm(minutesOf(instant, zone));

/** The instant of a date and time with no offset ("2026-12-12T09:30:00.0000000"), read in a zone. */
export function instantOf(local: string, zone: string): number {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(local);
  if (!match) return NaN;
  const wall = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4] ?? "00"}Z`);
  return Number.isFinite(wall) ? instantOfWall(wall, zone) : NaN;
}

/** The span of the days from..to (inclusive) in a zone: [start, end). */
export const spanOf = (from: string, to: string, zone: string) => ({
  start: startOfDay(from, zone),
  end: startOfDay(addDays(to, 1), zone),
});

/** Today in a zone. */
export const today = (zone: string, now: number = Date.now()) => dayOf(now, zone);
