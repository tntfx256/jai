import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { emptyThemeStore, installTheme, parseTheme } from "@tntfx/jai-theme";
import { applyThemePalette } from "@jai/ui/lib/theme-appearance";
import { bundle, rendererShell } from "../renderer/bundle.mjs";

const theme = parseTheme(
  readFileSync(new URL("../../../examples/themes/forest.jaitheme", import.meta.url), "utf8"),
);
function fakeRoot() {
  const styles = new Map();
  return {
    dataset: {},
    style: {
      removeProperty: (name) => styles.delete(name),
      setProperty: (name, value) => styles.set(name, value),
    },
    styles,
  };
}

test("a selection updates shared variables, mode and native pane revision; forced colors/reset removes overrides", () => {
  const root = fakeRoot();
  let store = installTheme(emptyThemeStore(), theme);
  applyThemePalette(root, store, "light", false);
  assert.equal(root.styles.get("--accent"), "#166534");
  assert.equal(root.dataset.themeId, theme.id);
  applyThemePalette(root, store, "dark", false);
  assert.equal(root.styles.get("--accent"), "#86efac");
  assert.equal(root.styles.get("--on"), "#052e16");
  const revision = root.dataset.themeRevision;
  const replacement = { ...theme, colors: { dark: { link: "#a5f3fc" } } };
  store = installTheme(store, replacement, { replace: true });
  applyThemePalette(root, store, "dark", false);
  assert.equal(root.styles.get("--accent"), "#5cb5ff");
  assert.equal(root.styles.get("--on"), "#000000");
  assert.equal(root.styles.get("--link"), "#a5f3fc");
  assert.notEqual(root.dataset.themeRevision, revision);
  applyThemePalette(root, store, "dark", true);
  assert.equal(root.styles.size, 0);
  assert.equal(root.dataset.themeId, undefined);
  applyThemePalette(root, store, "dark", false);
  assert.equal(root.styles.get("--link"), "#a5f3fc");
  applyThemePalette(root, emptyThemeStore(), "light", false);
  assert.equal(root.styles.size, 0);
  assert.equal(root.dataset.theme, "light");
});

test("the shipped prepaint script is a classic script placed after CSP and before stylesheet", async () => {
  const source = await bundle(
    'import { bootstrapThemeAppearance } from "./src/mac/themeAppearance"; bootstrapThemeAppearance();',
  );
  const root = fakeRoot();
  // The bootstrap reads the existing mode and one host snapshot; no UI is mounted to paint the palette.
  new Function("document", "window", "localStorage", "matchMedia", source)(
    { documentElement: root },
    {
      jai: {
        themeRead: () => ({
          store: installTheme(emptyThemeStore(), theme),
          recovered: false,
          revision: "fixture",
        }),
      },
    },
    { getItem: () => "dark" },
    () => ({ matches: false }),
  );
  assert.equal(root.styles.get("--accent"), "#86efac");
  assert.equal(root.dataset.theme, "dark");
  const page = rendererShell(
    "<head><!--styles--></head><body><!--scripts--></body>",
    undefined,
    '<script src="appearance.js"></script>',
  );
  assert.ok(page.indexOf("Content-Security-Policy") < page.indexOf("appearance.js"));
  assert.ok(page.indexOf("appearance.js") < page.indexOf("renderer.css"));
});
