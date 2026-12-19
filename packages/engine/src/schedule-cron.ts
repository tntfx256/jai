/**
 * Cron for schedules (docs/schedules-plan.md): five fields read as wall time in a schedule's time zone (the Mac's unless it has one of
 * its own), the next times a schedule is due, and the
 * words the app shows for them. Minute, hour, day of month, month, day of week; each a `*`, a number, a range, a step or a list of
 * them, with month and day names. When both day fields are restricted, a day matches either (as Vixie cron reads it).
 *
 * Daylight saving, in that zone: a time that doesn't exist on a spring-forward day is skipped that day; a time that repeats on a
 * fall-back day is due once.
 */

import { canonicalZone, instantsOf, offsetAt, wallAt } from "./zoned-time.ts";

export type CronSpec = {
  source: string;
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  /** The day-of-month field was `*`. */
  anyDay: boolean;
  /** The day-of-week field was `*`. */
  anyWeekday: boolean;
};

/** The Repeat menu of the editor, and how each reads as cron. `time` is "HH:MM" in local time. */
export type Repeat =
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; time: string }
  | { kind: "weekly"; days: number[]; time: string }
  | { kind: "monthly"; day: number; time: string }
  | { kind: "hourly"; minute: number }
  | { kind: "cron"; cron: string };

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const MACROS: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

type Field = { label: string; min: number; max: number; names?: string[]; nameBase?: number };
const FIELDS: Field[] = [
  { label: "Minute", min: 0, max: 59 },
  { label: "Hour", min: 0, max: 23 },
  { label: "Day", min: 1, max: 31 },
  { label: "Month", min: 1, max: 12, names: MONTHS, nameBase: 1 },
  { label: "Weekday", min: 0, max: 7, names: WEEKDAYS, nameBase: 0 },
];

function value(text: string, field: Field): number {
  const lower = text.toLowerCase();
  const named = field.names?.indexOf(lower.slice(0, 3)) ?? -1;
  if (field.names && named >= 0 && /^[a-z]+$/.test(lower)) return named + (field.nameBase ?? 0);
  if (!/^\d+$/.test(text)) throw new Error(`${field.label} "${text}" isn't a number.`);
  const n = Number(text);
  if (n < field.min || n > field.max)
    throw new Error(`${field.label} ${n} is out of range (${field.min}–${field.max}).`);
  return n;
}

function parseField(text: string, field: Field): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    if (!part) throw new Error(`${field.label} has an empty item in "${text}".`);
    const [range, stepText, extra] = part.split("/");
    if (extra !== undefined) throw new Error(`${field.label} "${part}" has two steps.`);
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1)
        throw new Error(`${field.label} step "${stepText}" must be a whole number above 0.`);
      step = Number(stepText);
    }
    let from: number;
    let to: number;
    if (range === "*") {
      from = field.min;
      to = field.max;
    } else if (range.includes("-")) {
      const [a, b, more] = range.split("-");
      if (more !== undefined || !a || !b)
        throw new Error(`${field.label} range "${range}" isn't a range.`);
      from = value(a, field);
      to = value(b, field);
      if (from > to) throw new Error(`${field.label} range "${range}" runs backwards.`);
    } else {
      from = value(range, field);
      to = stepText === undefined ? from : field.max;
    }
    for (let n = from; n <= to; n += step) out.add(n);
  }
  return out;
}

/** Reads a cron expression, or throws a sentence that says what's wrong with it. */
export function parseCron(expression: string): CronSpec {
  const source = expression.trim().replace(/\s+/g, " ");
  const expanded = MACROS[source.toLowerCase()] ?? source;
  const parts = expanded.split(" ");
  if (!expanded || parts.length !== 5)
    throw new Error("Cron needs five fields: minute, hour, day, month and weekday.");
  const [minutes, hours, days, months, weekdaysRaw] = parts.map((part, i) =>
    parseField(part, FIELDS[i]!),
  ) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  const weekdays = new Set([...weekdaysRaw].map((d) => d % 7));
  const spec: CronSpec = {
    source,
    minutes,
    hours,
    days,
    months,
    weekdays,
    anyDay: parts[2] === "*",
    anyWeekday: parts[4] === "*",
  };
  if (dueAfter(spec, new Date(Date.UTC(2000, 0, 1)), "UTC").next().done)
    throw new Error("That cron never comes due (no month has that day).");
  return spec;
}

const dayMatches = (spec: CronSpec, date: number, weekday: number) => {
  const day = spec.days.has(date);
  const onWeekday = spec.weekdays.has(weekday);
  if (spec.anyDay && spec.anyWeekday) return true;
  if (spec.anyDay) return onWeekday;
  if (spec.anyWeekday) return day;
  return day || onWeekday;
};

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Eight years: every day-of-month and month pair comes round in that time, Feb 29 included. */
const HORIZON_MS = 8 * 366 * DAY;
/** Wider than any zone's offset from UTC (−12 to +14 hours). */
const SPAN_MS = 15 * 60 * MINUTE;

/**
 * The times the cron is due after `after` (to the minute), oldest first, read in `zone`'s wall time, for at most eight years. Each wall
 * time is due once: one that a spring-forward day skips is not due that day; one that a fall-back day repeats is due at its first pass
 * only, so the second pass through that hour is not new time.
 */
function* dueAfter(spec: CronSpec, after: Date, zone: string): Generator<Date> {
  const start = after.getTime();
  const limit = start + HORIZON_MS;
  const floorWall = wallAt(start, zone);
  const floor = floorWall - (((floorWall % MINUTE) + MINUTE) % MINUTE);
  const hours = [...spec.hours].sort((a, b) => a - b);
  const minutes = [...spec.minutes].sort((a, b) => a - b);
  let day = floor - (((floor % DAY) + DAY) % DAY);
  while (day - SPAN_MS <= limit) {
    const date = new Date(day);
    if (!spec.months.has(date.getUTCMonth() + 1)) {
      day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
      continue;
    }
    if (dayMatches(spec, date.getUTCDate(), date.getUTCDay())) {
      // The zone's offsets around the day: one offset all day unless it changes its clocks near it.
      const before = offsetAt(day - SPAN_MS, zone);
      const after = offsetAt(day + DAY + SPAN_MS, zone);
      for (const hour of hours)
        for (const minute of minutes) {
          const wall = day + (hour * 60 + minute) * MINUTE;
          if (wall <= floor) continue;
          // A repeated wall time is due at its first pass: once that is behind us, so is the time.
          const [at] = instantsOf(wall, zone, before, after);
          if (at === undefined || at <= start) continue;
          if (at > limit) return;
          yield new Date(at);
        }
    }
    day += DAY;
  }
}

/** The zone a schedule's times are read in: its own, or the Mac's (anything but a name, as `.map`'s index, is none). */
const zoneOf = (zone?: unknown): string => (typeof zone === "string" && zone) || localZone();

/** The next `count` times the cron is due after `after`, in `zone` (the Mac's when none). */
export function nextTimes(
  cron: string | CronSpec,
  after: Date,
  count: number,
  zone?: string | null,
): Date[] {
  const spec = typeof cron === "string" ? parseCron(cron) : cron;
  const out: Date[] = [];
  if (count < 1) return out;
  for (const at of dueAfter(spec, after, zoneOf(zone))) {
    out.push(at);
    if (out.length >= count) break;
  }
  return out;
}

/**
 * The times the cron was due in (from, to], in `zone` (the Mac's when none), oldest first, at most `limit` of the newest, and how many
 * more there were before them.
 */
export function dueTimes(
  cron: string | CronSpec,
  from: Date,
  to: Date,
  limit = 20,
  zone?: string | null,
): { times: Date[]; earlier: number } {
  const spec = typeof cron === "string" ? parseCron(cron) : cron;
  const times: Date[] = [];
  let earlier = 0;
  for (const at of dueAfter(spec, from, zoneOf(zone))) {
    if (at > to) break;
    times.push(at);
    if (times.length > limit) {
      times.shift();
      earlier++;
    }
  }
  return { times, earlier };
}

const pad = (n: number) => String(n).padStart(2, "0");
const only = (set: ReadonlySet<number>) => (set.size === 1 ? [...set][0]! : undefined);
const listWords = (words: string[]) =>
  words.length < 2 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
const sameAs = (set: ReadonlySet<number>, values: number[]) =>
  set.size === values.length && values.every((v) => set.has(v));
const ordinal = (n: number) =>
  `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

/** The cron in words, as the app shows it: "Weekdays at 09:00", "Every hour at :15". Falls back to "Cron 5 4 * * 2#1"-style text. */
export function describeCron(cron: string | CronSpec): string {
  let spec: CronSpec;
  try {
    spec = typeof cron === "string" ? parseCron(cron) : cron;
  } catch {
    return `Cron ${String(cron).trim()}`;
  }
  const minute = only(spec.minutes);
  const allMonths = spec.months.size === 12;
  const fallback = `Cron ${spec.source}`;
  if (!allMonths && !(only(spec.months) && only(spec.days) && spec.anyWeekday)) return fallback;

  // Every n minutes, or every hour at :mm.
  if (spec.hours.size === 24 && spec.anyDay && spec.anyWeekday) {
    if (minute !== undefined) return `Every hour at :${pad(minute)}`;
    const ms = [...spec.minutes].sort((a, b) => a - b);
    const step = ms[1]! - ms[0]!;
    if (ms[0] === 0 && ms.every((m, i) => m === i * step) && 60 % step === 0)
      return `Every ${step} minutes`;
    return fallback;
  }
  if (minute === undefined) return fallback;
  const hours = [...spec.hours].sort((a, b) => a - b);
  if (hours.length > 4) return fallback;
  const at = `at ${listWords(hours.map((h) => `${pad(h)}:${pad(minute)}`))}`;

  if (spec.anyDay && spec.anyWeekday) return `Every day ${at}`;
  if (spec.anyDay) {
    if (sameAs(spec.weekdays, [1, 2, 3, 4, 5])) return `Weekdays ${at}`;
    if (sameAs(spec.weekdays, [0, 6])) return `Weekends ${at}`;
    const days = [...spec.weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    return `${listWords(days.map((d) => `${DAY_NAMES[d]}s`))} ${at}`;
  }
  if (spec.anyWeekday) {
    const day = only(spec.days);
    const month = only(spec.months);
    if (day !== undefined && allMonths) return `The ${ordinal(day)} of every month ${at}`;
    if (day !== undefined && month !== undefined)
      return `Every ${day} ${MONTH_NAMES[month - 1]} ${at}`;
  }
  return fallback;
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
function clock(time: string): [number, number] {
  const match = TIME.exec(time);
  if (!match) throw new Error(`"${time}" isn't a time like 09:00.`);
  return [Number(match[1]), Number(match[2])];
}

/** The editor's Repeat choice as cron. Throws a sentence for a bad time or an empty week. */
export function repeatToCron(repeat: Repeat): string {
  switch (repeat.kind) {
    case "cron":
      return parseCron(repeat.cron).source;
    case "hourly":
      if (!Number.isInteger(repeat.minute) || repeat.minute < 0 || repeat.minute > 59)
        throw new Error("The minute must be 0–59.");
      return `${repeat.minute} * * * *`;
    default: {
      const [h, m] = clock(repeat.time);
      if (repeat.kind === "daily") return `${m} ${h} * * *`;
      if (repeat.kind === "weekdays") return `${m} ${h} * * 1-5`;
      if (repeat.kind === "monthly") {
        if (!Number.isInteger(repeat.day) || repeat.day < 1 || repeat.day > 31)
          throw new Error("The day of the month must be 1–31.");
        return `${m} ${h} ${repeat.day} * *`;
      }
      const days = [...new Set(repeat.days)].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
      if (!days.length) throw new Error("Pick at least one day of the week.");
      return `${m} ${h} * * ${days.sort((a, b) => a - b).join(",")}`;
    }
  }
}

/** The editor's Repeat choice for a cron it can show as one; anything else is Custom. */
export function cronToRepeat(cron: string): Repeat {
  let spec: CronSpec;
  try {
    spec = parseCron(cron);
  } catch {
    return { kind: "cron", cron };
  }
  const minute = only(spec.minutes);
  const hour = only(spec.hours);
  const custom: Repeat = { kind: "cron", cron: spec.source };
  if (spec.months.size !== 12 || minute === undefined) return custom;
  if (spec.hours.size === 24 && spec.anyDay && spec.anyWeekday) return { kind: "hourly", minute };
  if (hour === undefined) return custom;
  const time = `${pad(hour)}:${pad(minute)}`;
  if (spec.anyDay && spec.anyWeekday) return { kind: "daily", time };
  if (spec.anyDay && sameAs(spec.weekdays, [1, 2, 3, 4, 5])) return { kind: "weekdays", time };
  if (spec.anyDay) return { kind: "weekly", days: [...spec.weekdays].sort((a, b) => a - b), time };
  const day = only(spec.days);
  if (spec.anyWeekday && day !== undefined) return { kind: "monthly", day, time };
  return custom;
}

/**
 * The zone the times above are read in: the process's own, as the Date methods use it, asked each time so a change of the Mac's zone
 * is seen without a restart.
 */
export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The IANA zones to pick from, as this runtime knows them, with UTC. */
export function zoneList(): string[] {
  const zones = Intl.supportedValuesOf("timeZone");
  return zones.includes("UTC") ? zones : ["UTC", ...zones];
}

/**
 * A zone as given, checked: "Europe/Istanbul". Spelled as the zone list spells it when it is there; an alias the list doesn't hold
 * ("Asia/Kolkata" where it has "Asia/Calcutta") is kept as given, since both name the same zone. Throws a sentence for anything else.
 */
export function zoneName(zone: string): string {
  const given = String(zone ?? "").trim();
  const resolved = given ? canonicalZone(given) : null;
  if (resolved === null)
    throw new Error(`"${given}" isn't a time zone: give an IANA name like Europe/Istanbul.`);
  const lower = given.toLowerCase();
  return (
    zoneList().find((z) => z.toLowerCase() === lower) ??
    (resolved.toLowerCase() === lower ? resolved : aliasCase(given, resolved))
  );
}

/**
 * An alias the list doesn't hold, in the case IANA writes names ("asia/kolkata" is Asia/Kolkata): each word capitalised, if that names
 * the same zone; else as given.
 */
function aliasCase(given: string, resolved: string): string {
  const cased = given.replace(
    /(^|[/_-])([a-z])/g,
    (_, sep: string, c: string) => sep + c.toUpperCase(),
  );
  return canonicalZone(cased) === resolved ? cased : given;
}

/** A zone as a place, for the app's words: "Istanbul", "New York", "UTC". */
export function zoneCity(zone: string): string {
  return (zone.split("/").at(-1) ?? zone).replace(/_/g, " ");
}

/** "+03:00": a zone's offset from UTC at `at` (the Mac's when none; that day's, across a daylight saving change). */
export function utcOffset(at: Date, zone?: string | null): string {
  const minutes =
    typeof zone === "string" && zone
      ? Math.round(offsetAt(at.getTime(), zone) / MINUTE)
      : -at.getTimezoneOffset();
  const abs = Math.abs(minutes);
  return `${minutes < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** A zone's wall date and time at `at` (the Mac's when none): { date: "2026-12-24", time: "09:00" }, as the editor shows it. */
export function wallParts(at: Date, zone?: string | null): { date: string; time: string } {
  const wall = new Date(wallAt(at.getTime(), zoneOf(zone)));
  return {
    date: `${wall.getUTCFullYear()}-${pad(wall.getUTCMonth() + 1)}-${pad(wall.getUTCDate())}`,
    time: `${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())}`,
  };
}

const WALL = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?)?$/;

/** Whether a date and time names its own offset ("Z", "+03:00"), so it is an instant whatever the zone. */
export const hasOffset = (text: string) =>
  /(?:z|[+-]\d{2}(?::?\d{2})?)$/i.test(String(text).trim());

/**
 * The instant of a wall date and time in a zone (the Mac's when none): "2026-12-24T09:00". On a fall-back day's repeated hour, its
 * first pass; in a spring-forward gap, the time as the clocks before the change would read it (02:30 is 03:30). Null for text that
 * isn't a wall time like that (one with its own offset or Z is not).
 */
export function wallInstant(text: string, zone?: string | null): Date | null {
  const m = WALL.exec(String(text).trim());
  if (!m) return null;
  const [y, mo, d, h = 0, mi = 0, sec = 0] = m.slice(1).map((v) => Number(v ?? 0));
  const wall = Date.UTC(y!, mo! - 1, d!, h, mi, sec);
  const check = new Date(wall);
  if (check.getUTCMonth() !== mo! - 1 || check.getUTCDate() !== d! || h > 23 || mi > 59 || sec > 59)
    return null;
  const z = zoneOf(zone);
  const before = offsetAt(wall - SPAN_MS, z);
  const after = offsetAt(wall + SPAN_MS, z);
  const [first] = instantsOf(wall, z, before, after);
  return new Date(first ?? wall - before);
}

/**
 * A time as the model is told it: wall time with its offset, "2026-12-14T09:00+03:00", in `zone` (the Mac's when none). It parses
 * back to the same instant, so a copied value is a once trigger's `at`; the zone's name is told apart.
 */
export function localStamp(at: Date, zone?: string | null): string {
  const wall = new Date(wallAt(at.getTime(), zoneOf(zone)));
  const seconds = wall.getUTCSeconds() ? `:${pad(wall.getUTCSeconds())}` : "";
  return (
    `${wall.getUTCFullYear()}-${pad(wall.getUTCMonth() + 1)}-${pad(wall.getUTCDate())}` +
    `T${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())}${seconds}${utcOffset(at, zoneOf(zone))}`
  );
}

/** "Thursday 10 December 2026": a local date in words. */
export function localDay(at: Date): string {
  return `${DAY_NAMES[at.getDay()]} ${at.getDate()} ${MONTH_NAMES[at.getMonth()]} ${at.getFullYear()}`;
}
