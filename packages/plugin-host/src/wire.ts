/** Serializable values only. The runtime wire never transfers a native handle or executable code. */
export type Value = null | boolean | number | string | Value[] | { [key: string]: Value };
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const MAX_IN_FLIGHT = 64;
const MAX_DEPTH = 32;
const MAX_NODES = 100_000;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const METHOD = /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*){1,5}$/;
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
/** A little over the five minutes the browser has for a sign-in, so the plugin can still trade the answer for its pass. */
export const SIGN_IN_CALL_MS = 360_000;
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

export type Identity = { session: string; generation: number };
type Envelope = Identity & { id: number; version: 1 };
export type Frame = Envelope &
  (
    | { kind: "request"; method: string; handle: string | null; args: Value }
    | { kind: "result"; value: Value }
    | { kind: "error"; code: ErrorCode }
    | { kind: "cancel" }
    | { kind: "event"; sequence: number; value: Value }
    | { kind: "ack"; sequence: number }
  );
type Payload = Frame extends infer F
  ? F extends Frame
    ? Omit<F, keyof Identity | "version">
    : never
  : never;
const fields = {
  request: ["method", "handle", "args"],
  result: ["value"],
  error: ["code"],
  cancel: [],
  event: ["sequence", "value"],
  ack: ["sequence"],
} as const;
const base = ["session", "generation", "version", "id", "kind"];
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;
export function validIdentity(identity: Identity): boolean {
  return (
    typeof identity.session === "string" &&
    ID.test(identity.session) &&
    positive(identity.generation)
  );
}
export function validateFrame(input: unknown, identity: Identity): Frame {
  if (!validateValue(input) || !input || typeof input !== "object" || Array.isArray(input))
    throw new PluginRpcError("INVALID_ARGUMENT");
  const kind = input.kind;
  if (typeof kind !== "string" || !Object.hasOwn(fields, kind))
    throw new PluginRpcError("INVALID_ARGUMENT");
  const expected = base.concat(fields[kind as keyof typeof fields]);
  if (
    Object.keys(input).length !== expected.length ||
    !expected.every((key) => Object.hasOwn(input, key)) ||
    input.version !== 1 ||
    input.session !== identity.session ||
    input.generation !== identity.generation ||
    !positive(input.id)
  )
    throw new PluginRpcError("INVALID_ARGUMENT");
  if (
    kind === "request" &&
    (typeof input.method !== "string" ||
      !METHOD.test(input.method) ||
      (input.handle !== null && (typeof input.handle !== "string" || !ID.test(input.handle))))
  )
    throw new PluginRpcError("INVALID_ARGUMENT");
  if (kind === "error" && !ERROR_CODES.includes(input.code as ErrorCode))
    throw new PluginRpcError("INVALID_ARGUMENT");
  if ((kind === "event" || kind === "ack") && !positive(input.sequence))
    throw new PluginRpcError("INVALID_ARGUMENT");
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_FRAME_BYTES)
    throw new PluginRpcError("INVALID_ARGUMENT");
  return input as Frame;
}

export function makeFrame(identity: Identity, payload: Payload): Frame {
  return validateFrame({ ...identity, version: 1, ...payload }, identity);
}
