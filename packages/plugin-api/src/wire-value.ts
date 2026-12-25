/**
 * The values that cross the plugin process boundary, their check and the error of a refused call. One copy: JAI and a plugin both
 * recognise the error by its class.
 */
/** Serializable values only. The runtime wire never transfers a native handle or executable code. */
export type Value = null | boolean | number | string | Value[] | { [key: string]: Value };
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_DEPTH = 32;
const MAX_NODES = 100_000;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
export const ERROR_CODES = [
  "INVALID_ARGUMENT",
  "PERMISSION_DENIED",
  "CAPABILITY_UNAVAILABLE",
  "BUSY",
  "CANCELLED",
  "TIMED_OUT",
  "OUTCOME_UNKNOWN",
  "INTERNAL_ERROR",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
export class PluginRpcError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(code);
    this.name = "PluginRpcError";
    this.code = code;
  }
}

/** Reject accessors, native objects, cycles, sparse arrays, oversized nesting and unsafe keys before serializing. */
export function validateValue(input: unknown): input is Value {
  let count = 0;
  let bytes = 0;
  const active = new Set<object>();
  const charge = (size: number) => (bytes += size) <= MAX_FRAME_BYTES;
  const visit = (value: unknown, depth: number): boolean => {
    if (++count > MAX_NODES || depth > MAX_DEPTH || !charge(4)) return false;
    if (value === null || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value === "string") return charge(Buffer.byteLength(value));
    if (typeof value !== "object" || active.has(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    const array = Array.isArray(value);
    if (
      array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
    )
      return false;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (array && value.length !== keys.length - 1) return false;
    active.add(value);
    for (const key of keys) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || RESERVED.has(key) || !charge(Buffer.byteLength(key)))
        return false;
      if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) return false;
      const descriptor = descriptors[key];
      if (!descriptor.enumerable || !("value" in descriptor) || !visit(descriptor.value, depth + 1))
        return false;
    }
    active.delete(value);
    return true;
  };
  return visit(input, 0);
}
