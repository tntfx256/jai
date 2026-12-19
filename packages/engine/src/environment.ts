/** What the environment note says this turn (plugin-api environment.ts): the values of the fields that are on. */
import os from "node:os";
import type { EnvironmentField, EnvironmentValues } from "@jai/plugin-api/environment";

/** What the host knows better than Node does: the macOS version, the person's language, their zone. */
export interface SystemFacts {
  os?: string;
  /** A locale tag, as `en-TR`. */
  locale?: string;
  zone?: string;
}

const parts = (now: Date, timeZone: string, options: Intl.DateTimeFormatOptions) =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone, ...options })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );

function localeName(tag: string): string {
  const { language, region } = new Intl.Locale(tag);
  const name = new Intl.DisplayNames(["en"], { type: "language" }).of(language) ?? language;
  const place = region && new Intl.DisplayNames(["en"], { type: "region" }).of(region);
  return place ? `${name}, ${place}` : name;
}

export function environmentValues(
  fields: readonly EnvironmentField[],
  {
    now,
    facts,
    folder,
    canRun,
  }: { now: Date; facts: SystemFacts; folder: string | null; canRun: boolean },
): EnvironmentValues {
  const zone = facts.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const read: Record<EnvironmentField, () => string | null> = {
    os: () => facts.os ?? `${os.type()} ${os.release()}`,
    date: () => {
      const day = parts(now, zone, {
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      });
      return `${day.weekday}, ${day.day} ${day.month} ${day.year}`;
    },
    zone: () => zone,
    // The Bash tool runs /bin/bash (the bash plugin), whatever the person's own shell is.
    shell: () => (canRun ? "bash" : null),
    folder: () => folder,
    time: () => {
      const clock = parts(now, zone, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
      return `${clock.hour}:${clock.minute}`;
    },
    locale: () => localeName(facts.locale ?? Intl.DateTimeFormat().resolvedOptions().locale),
  };
  const values: EnvironmentValues = {};
  for (const field of fields) {
    const value = read[field]();
    if (value) values[field] = value;
  }
  return values;
}
