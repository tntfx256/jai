import test from "node:test";
import assert from "node:assert/strict";
import { load } from "./fixtures/renderer-load.mjs";

const { filesColumns } = await load("filesRules.ts");

test("side by side, the toggle starts the tree's header, or the preview's once the tree is hidden", () => {
  assert.deepEqual(filesColumns(true, false, false), { tree: true, view: true, toggle: "tree" });
  assert.deepEqual(filesColumns(true, true, false), { tree: false, view: true, toggle: "view" });
  assert.deepEqual(filesColumns(true, true, true), { tree: false, view: true, toggle: "view" });
});

test("a narrow pane shows one column, has no toggle and ignores a hidden tree", () => {
  for (const hidden of [false, true]) {
    assert.deepEqual(filesColumns(false, hidden, false), { tree: true, view: false, toggle: null });
    assert.deepEqual(filesColumns(false, hidden, true), { tree: false, view: true, toggle: null });
  }
});
