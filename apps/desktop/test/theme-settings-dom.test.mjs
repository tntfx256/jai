import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stop } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

const { SettingsDialog, refreshThemeAppearance } = await load("SettingsDialog", "themeAppearance");
await stop();
after(() => dom.close());
const doc = dom.document;
const forest = JSON.parse(
  readFileSync(new URL("../../../examples/themes/forest.jaitheme", import.meta.url), "utf8"),
);
const ocean = JSON.parse(
  readFileSync(new URL("../../../examples/themes/ocean.jaitheme", import.meta.url), "utf8"),
);
const revisedOcean = { ...ocean, version: "1.1.0" };
const valid = {
  ...forest,
  colors: {
    light: { accent: "#166534", onAccent: "#ffffff" },
    dark: { accent: "#86efac", onAccent: "#052e16" },
  },
};
const warned = {
  ...valid,
  colors: {
    ...valid.colors,
    light: { mutedText: "#f6f6f7", accent: "#777777", onAccent: "#777777" },
  },
};
const replacement = { ...valid, version: "1.1.0" };
const button = (name) =>
  [...doc.querySelectorAll("button")].find(
    (item) => item.textContent.trim() === name || item.getAttribute("aria-label") === name,
  );
const click = async (name) => {
  await until(() => button(name), `button ${name}`);
  await dom.click(button(name));
};
async function until(check, message) {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (check()) return;
    await dom.settle(20);
  }
  assert.fail(message ?? "theme settings did not update");
}
const text = () => doc.body.textContent;

test("desktop Settings imports, warns, explicitly replaces, selects and removes themes without changing unrelated settings", async () => {
  let current = { store: { activeId: null, themes: [] }, recovered: true, revision: "initial" };
  let failSave = false;
  const files = [
    "{invalid",
    JSON.stringify(warned),
    JSON.stringify(warned),
    JSON.stringify(warned),
    JSON.stringify(replacement),
    JSON.stringify(replacement),
    JSON.stringify(ocean),
    JSON.stringify(revisedOcean),
  ];
  const writes = [];
  const values = new Map();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
    },
  });
  dom.win.jai = {
    themeRead: () => current,
    themePick: async () => files.shift() ?? null,
    themeWrite: async (next, revision) => {
      if (revision !== current.revision)
        throw new Error("Installed themes changed. Refresh Appearance and try again.");
      if (failSave)
        throw new Error("Could not save installed themes. The previous selection is unchanged.");
      writes.push(structuredClone(next));
      current = { store: next, recovered: false, revision: String(writes.length) };
      return current;
    },
    windowTheme: async () => {},
  };
  const api = {
    getSettings: async () => ({ ghostMode: false }),
    setSetting: async () => {
      throw new Error("Theme operations must not use Core settings");
    },
    providerStatus: async () => [],
    routes: async () => [],
    ghostStatus: async () => ({ shortcut: true }),
  };
  refreshThemeAppearance();
  const view = await dom.mount(
    React.createElement(SettingsDialog, { open: true, onClose() {}, api }),
  );
  try {
    assert.match(text(), /Theme unavailable\. JAI default restored\./);
    const mode = doc.querySelector('select[aria-label="Mode"]');
    assert.ok(mode, "existing NativeSelect control");
    await click("Add Theme…");
    await until(() => /Invalid JSON/.test(text()));
    await click("Choose Another File…");
    await until(() => button("Apply Anyway"));
    assert.match(text(), /Local file · publisher not verified/);
    assert.match(text(), /Low contrast/);
    assert.match(text(), /Protected colors use accessible fallbacks/);
    assert.match(text(), /License/);
    await click("Cancel");
    assert.equal(writes.length, 0);
    await click("Add Theme…");
    await click("Apply Anyway");
    await until(() => current.store.activeId === forest.id);
    assert.equal(writes.length, 1);
    assert.equal(doc.documentElement.dataset.themeId, forest.id);
    await React.act(async () => {
      mode.value = "dark";
      mode.dispatchEvent(new dom.win.Event("change", { bubbles: true }));
    });
    assert.equal(doc.documentElement.dataset.theme, "dark");
    assert.equal(current.store.activeId, forest.id);
    await click("Add Theme…");
    await until(() => /already installed/.test(text()));
    assert.equal(writes.length, 1);
    await click("Add Theme…");
    await until(() => button("Replace Theme"));
    assert.match(text(), /1\.0\.0.*1\.1\.0/);
    current = { ...current, revision: "external-change" };
    await click("Replace Theme");
    await until(() => /Installed themes changed/.test(text()));
    assert.equal(current.store.themes[0].version, "1.0.0");
    await click("Refresh themes");
    await until(() => !button("Replace Theme"));
    await click("Add Theme…");
    await click("Replace Theme");
    await until(() => current.store.themes[0]?.version === "1.1.0");
    assert.equal(current.store.themes.length, 1);
    failSave = true;
    await click("Use JAI Default");
    await until(() => /previous selection is unchanged/.test(text()));
    assert.equal(current.store.activeId, forest.id);
    assert.equal(doc.documentElement.dataset.themeId, forest.id);
    failSave = false;
    await click("Use JAI Default");
    await until(() => current.store.activeId === null);
    assert.equal(doc.documentElement.dataset.themeId, undefined);
    await click(`Use ${forest.name}`);
    await until(() => current.store.activeId === forest.id);
    await click(`Remove ${forest.name}`);
    await until(() => current.store.themes.length === 0);
    assert.equal(current.store.activeId, null);
    assert.equal(doc.documentElement.dataset.themeId, undefined);
    assert.equal(doc.documentElement.dataset.theme, "dark");
    await click("Add Theme…");
    await click("Install Theme");
    await until(() => current.store.activeId === ocean.id);
    await click("Add Theme…");
    await click("Replace Theme");
    await until(() => current.store.themes[0]?.version === revisedOcean.version);
    await React.act(async () => {
      mode.value = "light";
      mode.dispatchEvent(new dom.win.Event("change", { bubbles: true }));
    });
    assert.equal(doc.documentElement.dataset.theme, "light");
    assert.equal(current.store.activeId, ocean.id);
    await click(`Remove ${ocean.name}`);
    await until(() => current.store.themes.length === 0);
    assert.equal(doc.documentElement.dataset.theme, "light");
  } finally {
    await view.unmount();
  }
});
