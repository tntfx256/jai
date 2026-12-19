import test from "node:test";
import assert from "node:assert/strict";
import { admitted } from "../src/admission.ts";

// What the engine keeps of a router's admission: only routes it was given, `current` against `current` and `saved` against `saved`.

const route = (id) => ({ id, provider: "test", model: id });
const [a, b, older, foreign] = ["a", "b", "older", "foreign"].map(route);
const facts = { chat: {}, defaults: {}, useDefault: true, keys: false };
const slotAnswering = (answer) => ({ id: "fake", version: 1, admit: () => answer });

test("a router's admission passes whole when it only narrows what it was given", () => {
  const slot = slotAnswering({ current: [b], saved: [older], effort: "high" });
  assert.deepEqual(admitted(slot, null, [a, b], [older], facts), {
    current: [b],
    saved: [older],
    effort: "high",
  });
});

test("a route the router adds is dropped, from the list it was added to", () => {
  const slot = slotAnswering({
    current: [a, foreign, older],
    saved: [older, a, foreign],
    effort: undefined,
  });
  assert.deepEqual(admitted(slot, null, [a, b], [older], facts), {
    current: [a],
    saved: [older],
    effort: undefined,
  });
});

test("the router is given the plan, the routes and the facts as they are", () => {
  const seen = [];
  const slot = {
    id: "fake",
    version: 1,
    admit: (...args) => {
      seen.push(args);
      return { current: [], saved: [], effort: "low" };
    },
  };
  const plan = { profile: "light", tier: "fast", effort: "medium", why: "w" };
  admitted(slot, plan, [a], [b], facts);
  assert.deepEqual(seen, [[plan, [a], [b], facts]]);
});
