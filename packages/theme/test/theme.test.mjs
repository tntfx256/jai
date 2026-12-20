import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  activeTheme,
  builtInPalette,
  colorRoles,
  contrastRatio,
  emptyThemeStore,
  installTheme,
  opaqueThemeSurfaces,
  parseTheme,
  parseThemeStore,
  removeTheme,
  resolveTheme,
  selectTheme,
  serializeThemeStore,
  themeCssVariables,
  themeInstallStatus,
  THEME_MAX_BYTES,
  THEME_STORE_MAX_RECORDS,
} from "../src/index.ts";

const fixture = (name) =>
  readFileSync(new URL(`../../../examples/themes/${name}.jaitheme`, import.meta.url), "utf8");
const forest = parseTheme(fixture("forest"));
const ocean = parseTheme(fixture("ocean"));
const changed = (mode, palette) => ({ ...forest, colors: { [mode]: palette } });

function checkProtected(colors) {
  for (const surface of opaqueThemeSurfaces) {
    for (const role of ["text", "secondaryText", "statusRed", "statusGreen", "statusOrange"]) {
      assert.ok(contrastRatio(colors[role], colors[surface]) >= 4.5, `${role} on ${surface}`);
    }
    assert.ok(contrastRatio(colors.accent, colors[surface]) >= 3, `accent on ${surface}`);
  }
  assert.ok(contrastRatio(colors.onAccent, colors.accent) >= 4.5, "accent button label");
}

test("both shipped themes inherit the fixed palette and map only supplied or corrected properties", () => {
  for (const theme of [forest, ocean]) {
    for (const mode of ["light", "dark"]) {
      const result = resolveTheme(theme, mode);
      assert.equal(result.colors.card, builtInPalette(mode).card);
      assert.equal(result.cssVariables["--accent"], theme.colors[mode].accent);
      assert.deepEqual(result.warnings, []);
      assert.deepEqual(result.substitutions, []);
      checkProtected(result.colors);
    }
  }
  assert.deepEqual(resolveTheme(null, "light").cssVariables, {});
  for (const mode of ["light", "dark"]) checkProtected(resolveTheme(null, mode).colors);
});

test("destructive control fills keep AA contrast on the actual opaque tint in both modes", () => {
  for (const mode of ["light", "dark"]) {
    for (const theme of [
      null,
      forest,
      ocean,
      changed(mode, { statusRed: mode === "dark" ? "#b3b3b3" : "#555555" }),
    ]) {
      const resolved = resolveTheme(theme, mode);
      for (const background of Object.values(resolved.controlCssVariables)) {
        assert.match(background, /^#[0-9a-f]{6}$/);
        assert.ok(
          contrastRatio(resolved.colors.statusRed, background) >= 4.5,
          `${mode}: ${resolved.colors.statusRed} over ${background}`,
        );
      }
    }
  }
  const repro = resolveTheme(changed("dark", { statusRed: "#b3b3b3" }), "dark");
  assert.equal(repro.colors.statusRed, "#b3b3b3");
  assert.ok(
    contrastRatio(repro.colors.statusRed, repro.controlCssVariables["--destructive-hover-fill"]) >=
      4.5,
  );
});

test("protected role failures are substituted and advisory terminal choices stay intact", () => {
  for (const mode of ["light", "dark"]) {
    const input = changed(mode, {
      accent: "#777777",
      onAccent: "#777777",
      text: "#777777",
      secondaryText: "#777777",
      card: "#777777",
      page: "#000000",
      ground: "#ffffff",
      hover: "#777777",
      selection: "#777777",
      statusRed: "#777777",
      statusGreen: "#777777",
      statusOrange: "#777777",
      terminalBlack: builtInPalette(mode).card,
    });
    const resolved = resolveTheme(input, mode);
    checkProtected(resolved.colors);
    assert.ok(resolved.substitutions.length);
    assert.ok(resolved.substitutions.every((issue) => issue.ratio < issue.required));
    assert.equal(resolved.colors.terminalBlack, builtInPalette(mode).card);
    assert.ok(
      resolved.warnings.some((issue) => issue.foreground === "terminalBlack" && issue.ratio === 1),
    );
  }
});

test("theme records are normalized, file policy rejects malformed or executable data", () => {
  const valid = (overrides) => JSON.stringify({ ...forest, ...overrides });
  assert.equal(
    parseTheme(valid({ colors: { dark: { accent: "#AABBCC" } } })).colors.dark.accent,
    "#aabbcc",
  );
  assert.throws(() => parseTheme(valid({ schemaVersion: "2.0" })), /format/);
  assert.throws(() => parseTheme(valid({ id: "../unsafe" })), /id must/);
  assert.throws(() => parseTheme(valid({ version: "1.00.0" })), /semantic version/);
  assert.throws(() => parseTheme(valid({ licenseText: "" })), /licenseText/);
  assert.throws(() => parseTheme(valid({ name: "abc\n" })), /control character/);
  assert.throws(
    () => parseTheme(valid({ colors: { light: { text: "url(https://example.invalid)" } } })),
    /colors.light.text/,
  );
  assert.throws(() => parseTheme(valid({ colors: { dark: { accent: "#abc" } } })), /six-digit/);
  assert.throws(
    () => parseTheme(valid({ colors: { dark: { background: "#ffffff" } } })),
    /unsupported|not a supported/,
  );
  assert.throws(() => parseTheme(valid({ css: "body { display:none }" })), /theme.css/);
  assert.throws(() => parseTheme(valid({ colors: { auto: {} } })), /colors.auto/);
  assert.throws(() => parseTheme(valid({ colors: { light: [] } })), /object/);
  assert.throws(() => parseTheme(valid({ colors: null })), /object/);
  assert.throws(
    () => parseTheme(`{"id":"x/y",${fixture("forest").trimStart().slice(1)}`),
    /Duplicate JSON key: id/,
  );
  assert.throws(
    () => parseTheme('{"color":{"accent":"#ffffff","\\u0061ccent":"#000000"}}'),
    /Duplicate JSON key: accent/,
  );
  assert.throws(() => parseTheme('{"colors":{"dark":{"__proto__":"#000000"}}}'), /format/);
  assert.throws(() => parseTheme("["), /Invalid JSON/);
  assert.throws(() => parseTheme("🎨".repeat(THEME_MAX_BYTES / 2)), /byte limit/);
  // A direct JS caller can't bypass validation by passing a hand-built record to the resolver.
  assert.throws(
    () => resolveTheme(changed("dark", { accent: "url(https://example.invalid)" }), "dark"),
    /six-digit/,
  );
});

test("single-document store install, explicit replace, select/remove and warning confirmation", () => {
  let store = emptyThemeStore();
  store = installTheme(store, forest);
  assert.equal(activeTheme(store)?.id, forest.id);
  assert.equal(themeInstallStatus(store, forest), "installed");
  assert.deepEqual(installTheme(store, forest), store);
  const reordered = {
    ...forest,
    colors: {
      dark: Object.fromEntries(Object.entries(forest.colors.dark).reverse()),
      light: forest.colors.light,
    },
  };
  assert.equal(themeInstallStatus(store, reordered), "installed");
  const replace = { ...forest, version: "0.9.0" };
  assert.equal(themeInstallStatus(store, replace), "replace");
  assert.throws(() => installTheme(store, replace), /confirm Replace/);
  store = installTheme(store, replace, { replace: true });
  assert.equal(activeTheme(store)?.version, "0.9.0");
  assert.equal(store.themes.length, 1);
  store = installTheme(store, ocean);
  assert.equal(activeTheme(store)?.id, ocean.id);
  store = removeTheme(store, forest.id);
  assert.equal(activeTheme(store)?.id, ocean.id);
  store = removeTheme(store, ocean.id);
  assert.deepEqual(store, emptyThemeStore());
  const warning = changed("light", { mutedText: builtInPalette("light").card });
  assert.throws(() => installTheme(store, warning), /contrast warnings/);
  store = installTheme(store, warning, { allowWarnings: true });
  store = selectTheme(store, null);
  assert.throws(() => selectTheme(store, warning.id), /contrast warnings/);
  store = selectTheme(store, warning.id, { allowWarnings: true });
  assert.equal(activeTheme(store)?.id, warning.id);
  assert.throws(() => selectTheme(store, "missing/theme"), /unavailable/);
  assert.deepEqual(parseThemeStore(serializeThemeStore(store)), { store, recovered: false });
  assert.throws(
    () =>
      serializeThemeStore({
        activeId: null,
        themes: Array.from({ length: THEME_STORE_MAX_RECORDS + 1 }, (_, i) => ({
          ...forest,
          id: `example/theme-${i}`,
        })),
      }),
    /up to 100/,
  );
});

test("corrupt, duplicate, unsupported and missing theme storage cannot affect default selection", () => {
  assert.deepEqual(parseThemeStore(null), { store: emptyThemeStore(), recovered: false });
  for (const bad of [
    "",
    "{",
    '{"activeId":null,"activeId":"something","themes":[]}',
    JSON.stringify({ activeId: "missing/theme", themes: [forest] }),
    JSON.stringify({ activeId: null, themes: [forest, forest] }),
    JSON.stringify({ activeId: null, themes: [{ ...forest, schemaVersion: "2.0" }] }),
    JSON.stringify({ activeId: null, themes: [forest], arbitrary: true }),
  ]) {
    assert.deepEqual(parseThemeStore(bad), { store: emptyThemeStore(), recovered: true });
  }
});

test("schema and css-mapping keys match the runtime vocabulary", () => {
  const schema = JSON.parse(readFileSync(new URL("../schema.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(schema.$defs.palette.properties), [...colorRoles]);
  assert.equal(new Set(Object.values(themeCssVariables)).size, colorRoles.length);
});

test("a custom hover/selection cannot erase secondary text or focus contrast", () => {
  const palette = changed("dark", {
    ...Object.fromEntries(opaqueThemeSurfaces.map((surface) => [surface, "#141415"])),
    text: "#ffffff",
    secondaryText: "#888888",
    accent: "#757575",
    onAccent: "#ffffff",
    hover: "#757575",
    selection: "#141415",
  });
  const result = resolveTheme(palette, "dark");
  assert.ok(
    result.substitutions.some(
      (entry) =>
        entry.background === "hover" &&
        (entry.foreground === "accent" || entry.foreground === "secondaryText"),
    ),
  );
  assert.notEqual(result.colors.hover, "#757575");
});

test("imported link colors warn when sent-message inset contrast is below AA", () => {
  const resolved = resolveTheme(changed("dark", { link: "#999999" }), "dark");
  assert.equal(resolved.colors.link, "#999999");
  assert.ok(contrastRatio(resolved.colors.link, resolved.colors.card) >= 4.5);
  assert.ok(contrastRatio(resolved.colors.link, resolved.colors.inset) < 4.5);
  assert.ok(
    resolved.warnings.some(
      (warning) => warning.foreground === "link" && warning.background === "inset",
    ),
  );
});
