import {
  ERROR_CODES,
  MAX_FRAME_BYTES,
  PluginRpcError,
  validateValue,
  type ErrorCode,
  type Value,
} from "@jai/plugin-api/wire-value";
export { ERROR_CODES, MAX_FRAME_BYTES, PluginRpcError, validateValue };
export type { ErrorCode, Value };
export const MAX_IN_FLIGHT = 64;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const METHOD = /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*){1,5}$/;
/** The whole sign-in: two consents of five minutes each, and a minute to trade the answers for a pass. */
export const SIGN_IN_CALL_MS = 660_000;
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
