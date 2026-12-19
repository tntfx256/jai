import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { emptyThemeStore, installTheme, parseTheme, serializeThemeStore } from "@tntfx/jai-theme";
import {
  bootstrapAppearance,
  eraseThemeAppearance,
  getThemeAppearance,
  initializeAppearance,
  saveThemeAppearance,
  setAppearance,
} from "../../src/ui/appearance.ts";

const forest = parseTheme(
  readFileSync(new URL("../../../../examples/themes/forest.jaitheme", import.meta.url), "utf8"),
);
const ocean = parseTheme(
  readFileSync(new URL("../../../../examples/themes/ocean.jaitheme", import.meta.url), "utf8"),
);

test("mobile prepaint loads the one durable record, settings commits atomically, mode/OS preferences remain independent", () => {
  const saved = new Map([
    ["themes.json", serializeThemeStore(installTheme(emptyThemeStore(), forest))],
    ["jai-appearance", "dark"],
  ]);
  const styles = new Map();
  const root = {
    dataset: {},
    style: {
      removeProperty: (key) => styles.delete(key),
      setProperty: (key, value) => styles.set(key, value),
    },
  };
  const queries = new Map();
  let quota = false;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => saved.get(key) ?? null,
      removeItem: (key) => saved.delete(key),
      setItem: (key, value) => {
        if (quota) throw new Error("quota");
        saved.set(key, value);
      },
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { documentElement: root },
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    value: (query) => {
      if (!queries.has(query))
        queries.set(query, Object.assign(new EventTarget(), { matches: false }));
      return queries.get(query);
    },
  });
  bootstrapAppearance();
  assert.equal(styles.get("--accent"), "#86efac");
  initializeAppearance();
  let state = getThemeAppearance();
  assert.equal(state.store.activeId, forest.id);
  quota = true;
  const before = saved.get("themes.json");
  assert.throws(
    () => saveThemeAppearance(installTheme(state.store, ocean)),
    /previous selection is unchanged/,
  );
  assert.equal(saved.get("themes.json"), before);
  assert.equal(getThemeAppearance().store.activeId, forest.id);
  assert.equal(styles.get("--accent"), "#86efac");
  quota = false;
  state = saveThemeAppearance(installTheme(getThemeAppearance().store, ocean));
  assert.equal(state.store.activeId, ocean.id);
  assert.equal(saved.get("jai-appearance"), "dark");
  assert.equal(styles.get("--accent"), "#67e8f9");
  setAppearance("light");
  assert.equal(styles.get("--accent"), "#155e75");
  const contrast = queries.get("(prefers-contrast: more)");
  contrast.matches = true;
  contrast.dispatchEvent(new Event("change"));
  assert.equal(styles.size, 0);
  assert.equal(getThemeAppearance().store.activeId, ocean.id);
  contrast.matches = false;
  contrast.dispatchEvent(new Event("change"));
  assert.equal(styles.get("--accent"), "#155e75");
  setAppearance("system");
  const media = queries.get("(prefers-color-scheme: dark)");
  media.matches = true;
  media.dispatchEvent(new Event("change"));
  assert.equal(styles.get("--accent"), "#67e8f9");
  eraseThemeAppearance();
  assert.equal(saved.has("themes.json"), false);
  assert.equal(getThemeAppearance().store.activeId, null);
  assert.equal(styles.size, 0);
});

test("mobile prepaint bundle runs as a classic head script before app.css", async () => {
  const { build } = await import("esbuild");
  const { bundleOptions, root: mobileRoot } = await import("../../scripts/bundle.mjs");
  const { join } = await import("node:path");
  const built = await build(
    bundleOptions(
      { appearance: join(mobileRoot, "src/ui/appearance-bootstrap.ts") },
      {},
      { write: false },
    ),
  );
  const script = built.outputFiles.find((file) => file.path.endsWith("/appearance.js"));
  assert.ok(script);
  const html = readFileSync(new URL("../../src/app/index.html", import.meta.url), "utf8");
  assert.ok(html.indexOf('src="appearance.js"') < html.indexOf('href="app.css"'));
  const styles = new Map();
  const root = {
    dataset: {},
    style: {
      removeProperty: (key) => styles.delete(key),
      setProperty: (key, value) => styles.set(key, value),
    },
  };
  new Function("document", "localStorage", "matchMedia", script.text)(
    { documentElement: root },
    {
      getItem: (key) =>
        key === "themes.json"
          ? serializeThemeStore(installTheme(emptyThemeStore(), forest))
          : "light",
    },
    () => ({ matches: false }),
  );
  assert.equal(root.dataset.theme, "light");
  assert.equal(styles.get("--accent"), "#166534");
});
