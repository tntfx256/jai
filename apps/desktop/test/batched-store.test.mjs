import test from "node:test";
import assert from "node:assert/strict";
import { createBatchedStore } from "../renderer/src/mac/batchedStore.ts";

const fixture = (options = {}) => {
  const loads = [];
  const store = createBatchedStore({
    batchDelay: 10,
    maxBatch: 2,
    available: () => true,
    freshFor: (value) => (value ? 1000 : 100),
    changed: (had, value) => !had || had.value !== value,
    load: (keys, settle) => loads.push({ keys, settle }),
    ...options,
  });
  return { store, loads };
};

test("requests are batched, and a pending or fresh key is not asked again", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { store, loads } = fixture();
  for (const key of ["a", "b", "a", "c"]) store.request(key);
  t.mock.timers.tick(10);
  t.mock.timers.tick(10);
  assert.deepEqual(
    loads.map((load) => load.keys),
    [["a", "b"], ["c"]],
  );
  store.request("a");
  t.mock.timers.tick(10);
  assert.equal(loads.length, 2, "pending");
  loads[0].settle(["a", "b"], (key) => (key === "a" ? "yes" : null));
  assert.equal(store.get("a"), "yes");
  assert.equal(store.get("b"), null);
  t.mock.timers.tick(200);
  store.request("a");
  store.request("b");
  t.mock.timers.tick(10);
  assert.deepEqual(loads.at(-1).keys, ["b"], "a missing answer goes stale sooner");
});

test("nothing is queued when nobody can answer, and a known answer stays", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const none = fixture({ available: () => false });
  none.store.request("a");
  t.mock.timers.tick(10);
  assert.equal(none.loads.length, 0);
  const { store, loads } = fixture();
  store.put("a", "known");
  t.mock.timers.tick(1_000_000);
  store.request("a");
  t.mock.timers.tick(10);
  assert.equal(store.get("a"), "known");
  assert.equal(loads.length, 0);
});
