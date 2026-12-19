import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ASK_LABEL,
  ASK_NEEDS_ACCESS,
  TRAY_ICON_ALONE,
  TRAY_ICON_CONTAINED,
  createGhostTray,
  trayItems,
} from "../src/ghost-tray.ts";

function setup() {
  const state = { ghost: false, visible: true, screen: true };
  const log = [];
  const trays = [];
  const tray = createGhostTray({
    image: (file) => file,
    create: (image) => {
      const made = {
        image,
        tip: "",
        menu: null,
        destroyed: false,
        setImage(next) {
          this.image = next;
        },
        setToolTip(tip) {
          this.tip = tip;
        },
        setContextMenu(menu) {
          this.menu = menu;
        },
        destroy() {
          this.destroyed = true;
        },
        isDestroyed() {
          return this.destroyed;
        },
      };
      trays.push(made);
      return made;
    },
    menu: (items) => items,
    ghost: () => state.ghost,
    onTop: () => state.onTop === true,
    windowVisible: () => state.visible,
    screenReady: () => state.screen,
    askScreen: () => log.push("ask"),
    toggleGhost: () => log.push("ghost"),
    toggleOnTop: () => log.push("onTop"),
    openWindow: () => log.push("open"),
    hideWindow: () => log.push("hide"),
    openSettings: () => log.push("settings"),
    quit: () => log.push("quit"),
  });
  return { tray, trays, state, log };
}

test("the icon is the bird in a square while Ghost mode is off and the bird alone while it is on, with the tooltip", () => {
  const { tray, trays, state } = setup();
  tray.show();
  assert.equal(trays[0].image, TRAY_ICON_CONTAINED);
  assert.equal(trays[0].tip, "JAI");
  state.ghost = true;
  tray.refresh();
  assert.equal(trays[0].image, TRAY_ICON_ALONE);
  assert.equal(trays[0].tip, "JAI, Ghost Mode on");
  assert.equal(trays.length, 1, "one icon");
  assert.match(TRAY_ICON_ALONE, /Template\.png$/);
  assert.match(TRAY_ICON_CONTAINED, /Template\.png$/);
});

test("the menu: Ask About This Screen in a group of its own, Ghost Mode (checked when on, with ⇧⌘J), Keep JAI on Top (off by default), Open JAI (and Hide JAI while shown), Settings…, Quit JAI", () => {
  const { tray, trays, state, log } = setup();
  state.ghost = true;
  state.visible = false;
  tray.show();
  const items = trays[0].menu;
  assert.deepEqual(
    items.map((item) => item.label ?? item.type),
    [
      "Ask About This Screen",
      "separator",
      "Ghost Mode",
      "Keep JAI on Top",
      "Open JAI",
      "separator",
      "Settings…",
      "separator",
      "Quit JAI",
    ],
  );
  assert.deepEqual(
    [items[2].type, items[2].checked, items[2].accelerator],
    ["checkbox", true, "CmdOrCtrl+Shift+J"],
  );
  assert.deepEqual([items[3].type, items[3].checked], ["checkbox", false], "off by default");
  for (const item of items) item.click?.();
  assert.deepEqual(log, ["ask", "ghost", "onTop", "open", "settings", "quit"]);
  state.visible = true;
  state.onTop = true;
  tray.refresh();
  assert.equal(trays[0].menu[3].checked, true);
  assert.deepEqual(
    trays[0].menu.slice(4, 6).map((item) => item.label),
    ["Open JAI", "Hide JAI"],
  );
  trays[0].menu[5].click();
  assert.equal(log.at(-1), "hide");
});

test("the Ask item has no second line while Screen Recording is on, and says what is missing while it is off; it is never dimmed", () => {
  const { tray, trays, state, log } = setup();
  tray.show();
  assert.equal("sublabel" in trays[0].menu[0], false);
  state.screen = false;
  tray.refresh();
  const ask = trays[0].menu[0];
  assert.equal(ask.label, "Ask About This Screen");
  assert.equal(ask.sublabel, "Needs Screen Recording");
  assert.equal(
    ask.enabled,
    undefined,
    "not dimmed: choosing it opens JAI with the way to turn it on",
  );
  ask.click();
  assert.deepEqual(log, ["ask"]);
  // Granted later (a reopen): the line goes at the next refresh.
  state.screen = true;
  tray.refresh();
  assert.equal("sublabel" in trays[0].menu[0], false);
});

test("the words of the item and of its second line are the composer's and the boards'", () => {
  const words = readFileSync(
    new URL("../renderer/src/mac/ScreenCapture.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(words.includes(`export const SCREEN_ASK = "${ASK_LABEL}"`));
  assert.ok(words.includes(`export const SCREEN_NEEDS = "${ASK_NEEDS_ACCESS}"`));
});

test("the icon is shown once and kept: showing again refreshes it, nothing hides it, only quitting destroys it", () => {
  const { tray, trays } = setup();
  tray.refresh();
  assert.equal(tray.shown(), false, "refreshing without an icon makes none");
  tray.show();
  tray.show();
  assert.equal(trays.length, 1, "showing twice makes one icon");
  assert.equal(typeof tray.hide, "undefined", "there is no way to take it away while JAI runs");
  assert.equal(tray.shown(), true);
  tray.destroy();
  assert.equal(trays[0].destroyed, true);
  assert.equal(tray.shown(), false);
  tray.destroy();
});

test("trayItems reads the mode and the window each time it is built", () => {
  const items = trayItems({
    ghost: () => false,
    onTop: () => true,
    windowVisible: () => true,
    screenReady: () => true,
    askScreen() {},
    toggleGhost() {},
    toggleOnTop() {},
    openWindow() {},
    hideWindow() {},
    openSettings() {},
    quit() {},
  });
  assert.equal(items[2].checked, false);
  assert.equal(items[3].checked, true);
  assert.deepEqual(
    items.slice(4, 6).map((item) => item.label),
    ["Open JAI", "Hide JAI"],
  );
});
