import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React, { act } from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// Settings > Appearance as a person uses it (docs/design/ghost-mode.md): the Ghost mode switch is a saved setting, the shortcut is ⇧⌘J
// and cannot be changed, and what is changed elsewhere (the shortcut, the View menu, the menu bar icon) shows here. The menu bar icon is always
// there (docs/design/fullscreen-overlay.md), so Appearance has no switch for it.
// The Theme row keeps its choice in localStorage, which this DOM does not have.
const storage = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
});
const { SettingsDialog } = await load("SettingsDialog");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const { click, settle } = dom;
const doc = dom.document;

function fake({ settings = {}, shortcut = true, failSave = false } = {}) {
  const f = {
    settings: { ghostMode: false, ...settings },
    saved: [],
    listeners: new Set(),
    status: new Set(),
  };
  f.api = {
    providerStatus: async () => [],
    getSettings: async () => ({ ...f.settings }),
    setSetting: async (key, value) => {
      if (failSave) throw new Error("no");
      f.saved.push([key, value]);
      f.settings = { ...f.settings, [key]: value };
      return { ...f.settings };
    },
    ghostStatus: async () => ({ shortcut }),
    onSettingsChanged: (cb) => (f.listeners.add(cb), () => f.listeners.delete(cb)),
    onGhostStatus: (cb) => (f.status.add(cb), () => f.status.delete(cb)),
    routes: async () => [],
  };
  f.push = (next) => {
    f.settings = { ...f.settings, ...next };
    for (const cb of f.listeners) cb({ ...f.settings });
  };
  return f;
}
const open = async (f) => {
  const view = await dom.mount(
    React.createElement(SettingsDialog, { open: true, onClose() {}, api: f.api }),
  );
  await settle(20);
  return view;
};
const sw = (label) => doc.querySelector(`[role="switch"][aria-label="${label}"]`);

test("Appearance is the first section and the one Settings opens on; it has Theme and Ghost mode with its fixed shortcut, and no menu bar switch", async () => {
  const view = await open(fake());
  assert.equal(
    doc.querySelector(".settings-nav button").textContent.trim(),
    "Appearance",
    "first in the list",
  );
  assert.equal(
    doc.querySelector(".settings-nav [aria-current=page]").textContent.trim(),
    "Appearance",
  );
  assert.ok(doc.body.textContent.includes("Theme"));
  assert.equal(sw("Ghost mode").getAttribute("aria-checked"), "false");
  assert.equal(sw("Show in menu bar"), null, "the icon is always there: nothing turns it off");
  assert.equal(doc.querySelectorAll('[role="switch"]').length, 1);
  const keys = doc.querySelector('[aria-label="Shortcut ⇧⌘J"]');
  assert.ok(keys, "the shortcut is shown as read-only keycaps");
  assert.equal(
    doc.querySelector('[aria-label="Ghost mode shortcut"] button'),
    null,
    "nothing to change it with",
  );
  assert.ok(
    doc.body.textContent.includes("pauses its macOS notifications"),
    "the 2c hint, not revision 1's",
  );
  assert.equal(doc.body.textContent.includes("Not hidden: notifications"), false);
  assert.equal(doc.body.textContent.includes("Another app has"), false);
  await view.unmount();
});

test("turning Ghost mode on saves that setting and no other", async () => {
  const f = fake();
  const view = await open(f);
  await click(sw("Ghost mode"));
  await settle(10);
  assert.deepEqual(f.saved, [["ghostMode", true]]);
  assert.equal(sw("Ghost mode").getAttribute("aria-checked"), "true");
  await view.unmount();
});

test("a switch changed elsewhere (⇧⌘J, the View menu, the menu bar icon) changes here while Settings is open", async () => {
  const f = fake();
  const view = await open(f);
  await act(async () => f.push({ ghostMode: true }));
  await settle(10);
  assert.equal(sw("Ghost mode").getAttribute("aria-checked"), "true");
  await act(async () => f.push({ ghostMode: false }));
  await settle(10);
  assert.equal(sw("Ghost mode").getAttribute("aria-checked"), "false");
  await view.unmount();
  assert.equal(f.listeners.size, 0, "unsubscribed when Settings goes");
});

test("when another app holds ⇧⌘J, Settings says so under the keys, and says no more once it is free", async () => {
  const f = fake({ shortcut: false });
  const view = await open(f);
  assert.ok(
    doc.body.textContent.includes("Another app has ⇧⌘J, so it works only while JAI is in front."),
  );
  await act(async () => {
    for (const cb of f.status) cb({ shortcut: true });
  });
  await settle(10);
  assert.equal(doc.body.textContent.includes("Another app has"), false);
  await view.unmount();
});

test("a switch that could not be saved keeps its state and says so; a failed load disables it", async () => {
  const view = await open(fake({ failSave: true }));
  await click(sw("Ghost mode"));
  await settle(10);
  assert.equal(sw("Ghost mode").getAttribute("aria-checked"), "false");
  assert.ok(doc.body.textContent.includes("Couldn’t save that choice."));
  await view.unmount();
  const broken = fake();
  broken.api.getSettings = async () => {
    throw new Error("no");
  };
  const second = await open(broken);
  assert.equal(
    sw("Ghost mode").hasAttribute("disabled") ||
      sw("Ghost mode").getAttribute("aria-disabled") === "true",
    true,
  );
  assert.ok(doc.body.textContent.includes("Couldn’t load this setting."));
  await second.unmount();
});
