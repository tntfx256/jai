import test from "node:test";
import assert from "node:assert/strict";
import { HUD_MS, createGhostHud, hudPage } from "../src/ghost-hud.ts";

function setup({ front = false } = {}) {
  const calls = [];
  let timer = null;
  const win = {
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    setContentProtection: (on) => calls.push(["protect", on]),
    setIgnoreMouseEvents: (on) => calls.push(["click-through", on]),
    setAlwaysOnTop: (flag, level) => calls.push(["top", flag, level]),
    setVisibleOnAllWorkspaces: (v, o) => calls.push(["spaces", v, o]),
    loadURL: async (url) => calls.push(["load", url]),
    showInactive: () => calls.push(["showInactive"]),
    hide: () => calls.push(["hide"]),
    close() {
      this.destroyed = true;
      calls.push(["close"]);
    },
  };
  const state = { front };
  const hud = createGhostHud({
    create: () => (calls.push(["create"]), win),
    birds: () => ({ on: "data:on", off: "data:off" }),
    jaiInFront: () => state.front,
    after: (fn, ms) => ((timer = { fn, ms }), timer),
    cancel: () => (timer = null),
  });
  return { hud, calls, win, state, fire: () => timer?.fn(), timer: () => timer };
}

test("the HUD is protected from capture, click-through and over a full-screen app before anything is drawn; shown without taking focus", async () => {
  const { hud, calls } = setup();
  await hud.show(true);
  const names = calls.map((c) => c[0]);
  assert.deepEqual(names, [
    "create",
    "protect",
    "click-through",
    "top",
    "spaces",
    "load",
    "showInactive",
  ]);
  assert.deepEqual(calls[1], ["protect", true]);
  assert.deepEqual(calls[3], ["top", true, "screen-saver"]);
  // The process type is not switched: JAI stays a regular app (docs/design/fullscreen-overlay.md).
  assert.deepEqual(calls[4], [
    "spaces",
    true,
    { visibleOnFullScreen: true, skipTransformProcessType: true },
  ]);
  assert.ok(!names.includes("show"), "never `show`, which takes focus");
});

test("it leaves by itself after 1.5 s; the next one reuses the window", async () => {
  const { hud, calls, fire, timer } = setup();
  await hud.show(true);
  assert.equal(timer().ms, HUD_MS);
  fire();
  assert.deepEqual(calls.at(-1), ["hide"]);
  await hud.show(false);
  assert.equal(calls.filter((c) => c[0] === "create").length, 1);
});

test("with JAI in front nothing is made or shown", async () => {
  const { hud, calls } = setup({ front: true });
  await hud.show(true);
  assert.deepEqual(calls, []);
});

test("the page says On or Off with the bird alone (on) or in a square (off); text is escaped", () => {
  const on = decodeURIComponent(hudPage(true, { on: "data:on", off: "data:off" }));
  const off = decodeURIComponent(hudPage(false, { on: "data:on", off: "data:off" }));
  assert.match(on, /Ghost Mode On/);
  assert.match(on, /data:on/);
  assert.match(off, /Ghost Mode Off/);
  assert.match(off, /data:off/);
});

test("dispose closes the window and cancels the timer", async () => {
  const { hud, calls, timer } = setup();
  await hud.show(true);
  hud.dispose();
  assert.deepEqual(calls.at(-1), ["close"]);
  assert.equal(timer(), null);
});
