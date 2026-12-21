import type { RuntimeValue } from "./runtime.ts";

export type WireRecord = Record<string, RuntimeValue>;
export const record = (value: unknown): value is WireRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const text = (value: unknown): value is string => typeof value === "string";
export const number = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
export const id = (value: unknown): value is string =>
  text(value) && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
export const texts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(text);
export const ids = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= 128 && value.every(id);
export const exact = (value: unknown, keys: string[]): value is WireRecord =>
  record(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
export const optional = (value: unknown, check: (value: unknown) => boolean) =>
  value === undefined || check(value);

/** Ordinary DTO construction omits optional undefined fields, while rejecting callbacks and native data. */
export function toWire(value: unknown): RuntimeValue {
  function visit(input: unknown, depth: number, active: Set<object>): RuntimeValue {
    if (depth > 32) throw new Error("Plugin value is nested too deeply");
    if (input === null || text(input) || number(input) || typeof input === "boolean") return input;
    if (typeof input !== "object" || active.has(input))
      throw new Error("Plugin value is not serializable");
    if (
      Object.getPrototypeOf(input) !==
        (Array.isArray(input) ? Array.prototype : Object.prototype) &&
      Object.getPrototypeOf(input) !== null
    )
      throw new Error("Plugin value is not plain data");
    active.add(input);
    try {
      if (Array.isArray(input)) return input.map((item) => visit(item, depth + 1, active));
      const entries: [string, RuntimeValue][] = [];
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(input))) {
        if (["__proto__", "prototype", "constructor"].includes(key) || !("value" in descriptor))
          throw new Error("Plugin value contains an unsupported field");
        if (descriptor.enumerable && descriptor.value !== undefined)
          entries.push([key, visit(descriptor.value, depth + 1, active)]);
      }
      return Object.fromEntries(entries);
    } finally {
      active.delete(input);
    }
  }
  return visit(value, 0, new Set());
}
