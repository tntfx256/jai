import assert from "node:assert/strict";
import test from "node:test";
import {
  makeFrame,
  validateFrame,
  validateValue,
  MAX_FRAME_BYTES,
  MAX_IN_FLIGHT,
} from "../src/wire.ts";
import { RpcPeer } from "../src/rpc.ts";

const identity = { session: "fixture-session", generation: 1 };
const text = (value) => typeof value === "string";
const method = { args: text, result: text, event: text };
function pair() {
  const make = () => {
    const messages = new Set();
    const closes = new Set();
    return {
      messages,
      closes,
      sent: [],
      onMessage(listener) {
        messages.add(listener);
        return () => messages.delete(listener);
      },
      onClose(listener) {
        closes.add(listener);
        return () => closes.delete(listener);
      },
      receive(value) {
        for (const fn of messages) fn(value);
      },
      close() {
        for (const fn of closes) fn();
      },
    };
  };
  const left = make();
  const right = make();
  for (const [from, to] of [
    [left, right],
    [right, left],
  ]) {
    from.send = (frame) => {
      from.sent.push(frame);
      queueMicrotask(() => to.receive(structuredClone(frame)));
    };
  }
  return [left, right];
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("wire checks exact envelopes, limits, functions, prototypes, sparse data and generations", () => {
  const frame = makeFrame(identity, {
    kind: "request",
    id: 1,
    method: "model.send",
    args: "hello",
    handle: null,
  });
  assert.deepEqual(validateFrame(frame, identity), frame);
  for (const invalid of [
    { ...frame, extra: 1 },
    { ...frame, generation: 2 },
    { ...frame, id: 0 },
    { ...frame, method: "model" },
    { ...frame, handle: {} },
    { ...frame, args: Buffer.from("secret") },
    { ...frame, args: () => {} },
    { ...frame, args: new Map() },
    // eslint-disable-next-line no-sparse-arrays -- Exercise rejection of an actual array hole.
    { ...frame, args: [, 1] },
    {
      ...frame,
      args: {
        get value() {
          throw Error("must not evaluate");
        },
      },
    },
    { ...frame, args: JSON.parse('{"__proto__":{}}') },
    { ...frame, args: "x".repeat(MAX_FRAME_BYTES + 1) },
  ])
    assert.throws(() => validateFrame(invalid, identity));
  const loop = {};
  loop.loop = loop;
  assert.equal(validateValue(loop), false);
  let deep = null;
  for (let i = 0; i < 40; i++) deep = { deep };
  assert.equal(validateValue(deep), false);
});

test("two peers make reverse calls and stream events with acknowledgment before proceeding", async () => {
  const [a, b] = pair();
  const events = [];
  let proceed;
  let child;
  const host = new RpcPeer({
    transport: a,
    identity,
    outbound: new Map([["model.send", method]]),
    inbound: new Map([
      [
        "host.read",
        {
          ...method,
          run: (value, invocation) => {
            assert.equal(invocation.handle, "read-grant");
            return `read:${value}`;
          },
        },
      ],
    ]),
    onProtocolFault: () => assert.fail("host protocol"),
  });
  child = new RpcPeer({
    transport: b,
    identity,
    outbound: new Map([["host.read", method]]),
    inbound: new Map([
      [
        "model.send",
        {
          ...method,
          run: async (value, { emit }) => {
            const read = await child.call("host.read", value, { handle: "read-grant" });
            await emit(read);
            await emit("second");
            return "complete";
          },
        },
      ],
    ]),
    onProtocolFault: () => assert.fail("child protocol"),
  });
  const call = host.call("model.send", "hello", {
    onEvent: (value) => {
      events.push(value);
      if (events.length === 1)
        return new Promise((resolve) => {
          proceed = resolve;
        });
    },
  });
  await flush();
  assert.deepEqual(events, ["read:hello"]);
  proceed();
  assert.equal(await call, "complete");
  assert.deepEqual(events, ["read:hello", "second"]);
  host.close();
  child.close();
});

test("cancellation and connection loss make a started mutation uncertain and never replay it", async () => {
  const [a, b] = pair();
  let starts = 0;
  const write = { ...method, mutates: true };
  const host = new RpcPeer({
    transport: a,
    identity,
    outbound: new Map([["state.write", write]]),
    inbound: new Map(),
    onProtocolFault: () => {},
  });
  const child = new RpcPeer({
    transport: b,
    identity,
    outbound: new Map(),
    inbound: new Map([
      [
        "state.write",
        {
          ...write,
          run: (_value, { signal }) => {
            starts++;
            return new Promise((resolve) =>
              signal.addEventListener("abort", () => resolve("late"), { once: true }),
            );
          },
        },
      ],
    ]),
    onProtocolFault: () => {},
  });
  const stop = new AbortController();
  const result = host.call("state.write", "data", { signal: stop.signal });
  await flush();
  stop.abort();
  await assert.rejects(result, { code: "OUTCOME_UNKNOWN" });
  await flush();
  assert.equal(starts, 1);
  const next = host.call("state.write", "second");
  await flush();
  host.close();
  await assert.rejects(next, { code: "OUTCOME_UNKNOWN" });
  assert.equal(starts, 2);
  child.close();
});

test("misordered events, unknown request IDs and foreign generation terminate the peer", async () => {
  for (const payload of [
    { kind: "event", id: 1, sequence: 2, value: "skip" },
    { kind: "result", id: 999, value: "other" },
    { kind: "result", id: 1, value: "wrong generation", generation: 2 },
  ]) {
    const [a] = pair();
    let faults = 0;
    const peer = new RpcPeer({
      transport: a,
      identity,
      outbound: new Map([["model.send", method]]),
      inbound: new Map(),
      onProtocolFault: () => faults++,
    });
    const result = peer.call("model.send", "hello", { onEvent: () => assert.fail("bad event") });
    a.receive({ ...identity, version: 1, ...payload });
    await assert.rejects(result, { code: "CAPABILITY_UNAVAILABLE" });
    assert.equal(faults, 1);
  }
});

test("pending calls are bounded, undeclared methods refuse access and arbitrary error text never crosses the wire", async () => {
  const [a, b] = pair();
  const host = new RpcPeer({
    transport: a,
    identity,
    outbound: new Map([
      ["model.send", method],
      ["host.unknown", method],
      ["host.error", method],
    ]),
    inbound: new Map(),
    onProtocolFault: () => {},
  });
  const child = new RpcPeer({
    transport: b,
    identity,
    outbound: new Map(),
    inbound: new Map([
      ["model.send", { ...method, run: () => new Promise(() => {}) }],
      [
        "host.error",
        {
          ...method,
          run: () => {
            throw Error("secret-path");
          },
        },
      ],
    ]),
    onProtocolFault: () => {},
  });
  await assert.rejects(host.call("host.unknown", "hello"), { code: "PERMISSION_DENIED" });
  await assert.rejects(host.call("host.error", "hello"), { code: "INTERNAL_ERROR" });
  assert.ok(b.sent.every((frame) => !JSON.stringify(frame).includes("secret-path")));
  const pending = Array.from({ length: MAX_IN_FLIGHT }, () => host.call("model.send", "hello"));
  const settled = Promise.allSettled(pending);
  await assert.rejects(host.call("model.send", "hello"), { code: "BUSY" });
  host.close();
  child.close();
  assert.ok((await settled).every(({ status }) => status === "rejected"));
});
