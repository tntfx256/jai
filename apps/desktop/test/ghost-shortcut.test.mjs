import test from "node:test";
import assert from "node:assert/strict";
import { GHOST_ACCELERATOR, createGhostShortcut, singleToggle } from "../src/ghost-shortcut.ts";

test("the shortcut is ⇧⌘J, one fixed accelerator", () => {
  assert.equal(GHOST_ACCELERATOR, "CommandOrControl+Shift+J");
});

test("registered: the key calls the toggle; unregistered at quit, and it says so to Settings", () => {
  const calls = [];
  const registry = new Map();
  const changes = [];
  const shortcut = createGhostShortcut({
    globalShortcut: {
      register: (key, callback) => (registry.set(key, callback), true),
      unregister: (key) => registry.delete(key),
    },
    toggle: () => calls.push("toggle"),
    changed: () => changes.push(shortcut.registered()),
  });
  assert.equal(shortcut.register(), true);
  assert.equal(shortcut.registered(), true);
  registry.get(GHOST_ACCELERATOR)();
  assert.deepEqual(calls, ["toggle"]);
  shortcut.unregister();
  assert.equal(registry.size, 0);
  assert.equal(shortcut.registered(), false);
  assert.deepEqual(changes, [true, false]);
});

test("another app holds the keys: register says false (it fails without a sound), nothing is kept, and a throw is the same", () => {
  for (const register of [
    () => false,
    () => {
      throw new Error("no");
    },
  ]) {
    let unregistered = 0;
    const shortcut = createGhostShortcut({
      globalShortcut: { register, unregister: () => unregistered++ },
      toggle() {},
    });
    assert.equal(shortcut.register(), false);
    assert.equal(shortcut.registered(), false);
    shortcut.unregister();
    assert.equal(unregistered, 0, "nothing to give back");
  }
});

test("one press answered twice (the global shortcut and the menu's key) toggles once; a later press toggles again", () => {
  let now = 1000;
  const calls = [];
  const press = singleToggle(
    () => calls.push(now),
    400,
    () => now,
  );
  assert.equal(press(), true);
  now += 5;
  assert.equal(press(), false, "the same press, answered twice");
  assert.deepEqual(calls, [1000]);
  now += 500;
  assert.equal(press(), true);
  assert.deepEqual(calls, [1000, 1505]);
});
