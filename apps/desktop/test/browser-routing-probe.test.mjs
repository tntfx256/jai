import assert from "node:assert/strict";
import test from "node:test";
import { ARM_CLICK, CLICK_RECEIVED, ARM_MOVE, MOVE_RECEIVED } from "../src/browser-page.ts";

const arm = Function(`return (${ARM_MOVE})`)();
const read = Function(`return (${MOVE_RECEIVED})`)();

function fixture() {
  const listeners = new Map();
  const window = {
    performance: { timeOrigin: 1000, now: () => 500 },
    Date: { now: () => 1500 },
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type) => listeners.delete(type),
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const document = { defaultView: window };
  const node = {
    nodeType: 1,
    isConnected: true,
    ownerDocument: document,
    getRootNode: () => document,
  };
  const emit = (extra) =>
    listeners.get("pointermove")?.({
      isTrusted: true,
      timeStamp: 1500,
      clientX: 10,
      clientY: 20,
      buttons: 0,
      composedPath: () => [node],
      currentTarget: window,
      ...extra,
    });
  return { node, window, emit };
}

test("move probe accepts only a trusted matching future-stamped event in the intended element", () => {
  for (const [extra, expected] of [
    [{}, { received: true, ambiguous: false }],
    [{ isTrusted: false }, { received: false, ambiguous: false }],
    [{ timeStamp: 400 }, { received: false, ambiguous: true }],
    [{ clientX: 100 }, { received: false, ambiguous: true }],
    [{ composedPath: () => [] }, { received: false, ambiguous: true }],
  ]) {
    const { node, emit } = fixture();
    assert.equal(arm.call(node, 2500, 10, 20), true);
    emit(extra);
    assert.deepEqual(read.call(node, 2500, true), expected);
  }
});

test("a wall clock corrected since the page loaded moves the expected event time, not its tolerance", () => {
  // "corrected" is how far the wall clock is from the page's own, which still counts from the clock at load.
  for (const corrected of [50, -50, 3_600_000]) {
    for (const [late, expected] of [
      [0, { received: true, ambiguous: false }],
      [5, { received: false, ambiguous: true }],
    ]) {
      const { node, window, emit } = fixture();
      window.Date.now = () => 1500 + corrected;
      const stamp = 2500 + corrected;
      assert.equal(arm.call(node, stamp, 10, 20), true);
      // Chromium turns the stamp into an event time with the corrected clock; the page reads it against its old origin.
      emit({ timeStamp: stamp - corrected - 1000 + late });
      assert.deepEqual(read.call(node, stamp, true), expected, `${corrected} ms, ${late} ms late`);
    }
  }
});

test("a past timestamp or another attempt cannot satisfy or consume the current proof", () => {
  const { node, window, emit } = fixture();
  assert.equal(arm.call(node, 2500, 10, 20), true);
  assert.equal(arm.call(node, 2400, 10, 20), false);
  assert.deepEqual(read.call(node, 2400, true), { received: false, ambiguous: true });
  window.performance.now = () => 1500;
  emit({});
  assert.deepEqual(read.call(node, 2500, true), { received: false, ambiguous: true });
});

test("an unused press probe expires and removes its window listeners", () => {
  const { node, window, emit } = fixture();
  let expire;
  const listeners = new Set();
  window.addEventListener = (type) => listeners.add(type);
  window.removeEventListener = (type) => listeners.delete(type);
  window.setTimeout = (callback) => {
    expire = callback;
    return 1;
  };
  const armClick = Function(`return (${ARM_CLICK})`)();
  const readClick = Function(`return (${CLICK_RECEIVED})`)();
  assert.equal(armClick.call(node, 2500), true);
  assert.deepEqual([...listeners], ["pointerdown", "mousedown"]);
  expire();
  assert.equal(listeners.size, 0);
  assert.deepEqual(readClick.call(node, 2500), { received: false });
  emit({});
});
