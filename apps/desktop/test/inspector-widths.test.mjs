import test from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import { load } from "./fixtures/renderer-load.mjs";

const { readInspectorWidths, saveInspectorWidth, inspectorWidthsKey } =
  await load("inspectorWidths");
await stopEsbuild();

const memory = (initial) => {
  const items = new Map(initial === undefined ? [] : [[inspectorWidthsKey, initial]]);
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, value),
    read: () => JSON.parse(items.get(inspectorWidthsKey)),
  };
};

test("widths kept by chat: read back in the order set, whole pixels, the same width not rewritten", () => {
  const store = memory();
  const widths = readInspectorWidths(store);
  saveInspectorWidth(widths, "a", 401.6, store);
  saveInspectorWidth(widths, "b", 320, store);
  saveInspectorWidth(widths, "a", 380, store);
  assert.deepEqual(store.read(), { b: 320, a: 380 });
  assert.deepEqual(
    [...readInspectorWidths(store)],
    [
      ["b", 320],
      ["a", 380],
    ],
  );
  let writes = 0;
  const counting = { ...store, setItem: (key, value) => (writes++, store.setItem(key, value)) };
  saveInspectorWidth(widths, "a", 380.2, counting);
  assert.equal(writes, 0);
});

test("past the limit the chats resized longest ago go; no chat, no width or a bad one is not kept", () => {
  const store = memory();
  const widths = readInspectorWidths(store);
  for (const id of ["a", "b", "c", "d"]) saveInspectorWidth(widths, id, 300, store, 3);
  assert.deepEqual(Object.keys(store.read()), ["b", "c", "d"]);
  for (const [id, px] of [
    ["", 300],
    ["e", 0],
    ["e", -5],
    ["e", Number.NaN],
  ])
    saveInspectorWidth(widths, id, px, store, 3);
  assert.deepEqual(Object.keys(store.read()), ["b", "c", "d"]);
});

test("anything unreadable is no widths, and a storage that throws is not fatal", () => {
  for (const text of ["not json", "[1,2]", "null", '{"a":"wide","b":-1,"c":320}'])
    assert.deepEqual(
      [...readInspectorWidths(memory(text))],
      text.includes('"c"') ? [["c", 320]] : [],
    );
  const broken = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("denied");
    },
  };
  const widths = readInspectorWidths(broken);
  assert.equal(widths.size, 0);
  saveInspectorWidth(widths, "a", 300, broken);
  assert.equal(widths.get("a"), 300);
});
