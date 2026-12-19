import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// Settings > Prompt as a person uses it (docs/design/settings-prompt.md): which facts go with their messages, what the model gets, and
// their own instructions, saved as they are typed.
// Appearance, which Settings opens on, keeps its theme in localStorage, which this DOM does not have.
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => null, setItem() {} },
});
const { SettingsDialog } = await load("SettingsDialog");
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const { click, settle, type } = dom;
const doc = dom.document;

function fake({ ownInstructions = "", failSave = false } = {}) {
  const saved = [];
  const api = {
    providerStatus: async () => [],
    getSettings: async () => ({}),
    routes: async () => [],
    setSetting: async (key, value) => {
      if (failSave) throw new Error("no");
      saved.push([key, value]);
      return {};
    },
    promptStatus: async () => ({
      on: ["os", "date"],
      values: { os: "macOS 27.2", date: "Monday, 14 December 2026", shell: "bash" },
      ownInstructions,
    }),
  };
  return { api, saved };
}
const open = async (f) => {
  const view = await dom.mount(
    React.createElement(SettingsDialog, { open: true, onClose() {}, api: f.api }),
  );
  await settle(20);
  const nav = [...doc.querySelectorAll(".settings-nav button")].find(
    (button) => button.textContent.trim() === "Prompt",
  );
  await click(nav);
  await settle(20);
  return view;
};
const sw = (label) => doc.querySelector(`[role="switch"][aria-label="${label}"]`);
const note = () => doc.querySelector("pre.prompt-note").textContent;
const box = () => doc.querySelector("textarea");

test("each switch saves the fields that are on, in their fixed order, and the note follows", async () => {
  const f = fake();
  const view = await open(f);
  assert.equal(
    note(),
    "Environment:\nOperating system: macOS 27.2\nDate: Monday, 14 December 2026",
  );
  await click(sw("Shell"));
  await click(sw("Operating system"));
  await settle(10);
  assert.deepEqual(f.saved, [
    ["environment", ["os", "date", "shell"]],
    ["environment", ["date", "shell"]],
  ]);
  assert.equal(note(), "Environment:\nDate: Monday, 14 December 2026\nShell: bash");
  await click(sw("Date"));
  await click(sw("Shell"));
  await settle(10);
  assert.equal(note(), "Nothing.");
  await view.unmount();
});

test("what is typed is saved as it is typed, so quitting loses nothing, and not when too long", async () => {
  const f = fake({ ownInstructions: "Before." });
  const view = await open(f);
  assert.equal(box().value, "Before.");
  await type(box(), "Be brief.");
  assert.deepEqual(f.saved, [["ownInstructions", "Be brief."]]);
  await type(box(), "x".repeat(8001));
  assert.equal(f.saved.length, 1);
  assert.match(doc.body.textContent, /Too long to save\./);
  await type(box(), "  ");
  assert.deepEqual(f.saved.at(-1), ["ownInstructions", null]);
  await view.unmount();
});

test("a save that fails says so and puts the switch back", async () => {
  const view = await open(fake({ failSave: true }));
  await click(sw("Operating system"));
  await settle(10);
  assert.equal(sw("Operating system").getAttribute("aria-checked"), "true");
  assert.match(doc.querySelector('[role="alert"]').textContent, /Couldn’t save that choice/);
  await view.unmount();
});
