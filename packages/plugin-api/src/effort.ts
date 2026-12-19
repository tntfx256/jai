export type { KnownEffort, Effort } from "@tntfx/jai-core-client/types";
import type { Effort } from "@tntfx/jai-core-client/types";

const effortOrder: readonly string[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];

export function isEffort(value: unknown): value is Effort {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(value);
}

export function availableEfforts(routes: readonly { efforts?: readonly Effort[] }[]): Effort[] {
  const levels = new Set(routes.flatMap((route) => route.efforts ?? []).filter(isEffort));
  const known = effortOrder.filter((level) => levels.has(level));
  const unknown = [...levels].filter((level) => !effortOrder.includes(level)).sort();
  return [...known, ...unknown];
}

/**
 * The effort a request runs at: the one asked for when the route offers it. With none asked for: medium, else high, else the route's own
 * default, else its first level. One asked for that the route lacks falls to high, else the default, else the first level, as before. Medium is the default since 10 December 2026: on seven act-eval tasks with gpt-6.2-sol it finished all seven, as high
 * did, in 124 s against 158 s.
 */
export function resolveEffort(
  levels: readonly Effort[] = [],
  requested?: Effort,
  fallback?: Effort,
): Effort | undefined {
  if (levels.includes(requested!)) return requested;
  if (requested == null && levels.includes("medium")) return "medium";
  if (levels.includes("high")) return "high";
  if (levels.includes(fallback!)) return fallback;
  return levels[0];
}

export function matchesRoute(
  route: { id: string; legacyEfforts?: Record<string, Effort> },
  id: string,
): boolean {
  return route.id === id || Object.hasOwn(route.legacyEfforts ?? {}, id);
}
