import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { contrastRatio } from "@tntfx/jai-theme";
import { buildCss, bundle } from "../renderer/bundle.mjs";
import { electronAvailable, root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// Exercise the real compiled selectors against actual Chromium-rendered control backgrounds.
test(
  "destructive action contrast, held microphone and visible keyboard focus in real Electron",
  { skip: electronAvailable ? false : skipReason, timeout: 90000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "jai-theme-controls-"));
    try {
      await mkdir(join(dir, "css"));
      const script = await bundle(`
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { Button } from "@jai/ui/components/ui/button";
      import { CodeView } from "./src/mac/CodeView";
      import { emptyThemeStore, installTheme } from "@tntfx/jai-theme";
      import { applyThemePalette, watchThemeAccessibility } from "@jai/ui/lib/theme-appearance";
      const custom = {
        id: "test/contrast", name: "Contrast", publisher: "Test", version: "1.0.0",
        schemaVersion: "1.0", license: "MIT", licenseText: "Synthetic test",
        colors: {dark: {statusRed: "#b3b3b3"}}
      };
      const store = installTheme(emptyThemeStore(), custom, {allowWarnings:true});
      const root = createRoot(document.getElementById("root"));
      const render = () => flushSync(() => root.render(<div style={{background:'var(--raise)', padding:24}}>
        <Button id="danger" variant="destructive">Remove</Button>
        <button id="mic" className="ws-mic" data-held="true">Microphone</button>
        <div id="gutter" className="fp-gutter">1</div>
        <div style={{height:120}}><CodeView text="const value = 1;" name="fixture.ts" /></div>
      </div>));
      render();
      let currentMode = "dark", imported = false;
      globalThis.applyPalette = (mode, useTheme, accessibility) => {
        currentMode = mode; imported = useTheme;
        applyThemePalette(document.documentElement, imported ? store : emptyThemeStore(), mode, accessibility);
      };
      watchThemeAccessibility(() => applyThemePalette(document.documentElement, imported ? store : emptyThemeStore(), currentMode));
      globalThis.colors = (id) => {const e=id==="editorGutter" ? document.querySelector(".cm-gutters") : document.getElementById(id); const c=getComputedStyle(e); return {color:c.color, background:c.backgroundColor, outline:c.outlineColor, outlineWidth:c.outlineWidth, outlineStyle:c.outlineStyle}};
    `);
      await writeFile(join(dir, "theme.js"), script);
      await writeFile(join(dir, "renderer.css"), await buildCss(join(dir, "css")));
      await writeFile(
        join(dir, "index.html"),
        '<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script src="theme.js"></script></body></html>',
      );
      const { result } = await runElectron({
        main: join(root, "test/fixtures/theme-controls-main.cjs"),
        env: { JAI_THEME_PAGE: dir },
      });
      assert.equal(result.error, undefined);
      const hex = (css) => {
        const values = css.match(/\d+(?:\.\d+)?/g).map(Number);
        assert.equal(values.length, 3, `expected opaque computed color, received ${css}`);
        return "#" + values.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
      };
      for (const row of result.cases) {
        for (const control of [row.normal, row.hover, row.mic]) {
          assert.ok(
            contrastRatio(hex(control.color), hex(control.background)) >= 4.5,
            JSON.stringify(row),
          );
        }
        for (const gutter of [row.gutter, row.editorGutter]) {
          const foreground = gutter.color.startsWith("rgba(") ? gutter.color : hex(gutter.color);
          assert.ok(contrastRatio(foreground, hex(gutter.background)) >= 4.5, JSON.stringify(row));
        }
        assert.equal(row.focus.outlineStyle, "solid");
        assert.ok(parseFloat(row.focus.outlineWidth) >= 2);
      }
      assert.equal(result.keyboard.active, "danger");
      assert.equal(result.keyboard.focus.outlineStyle, "solid");
      assert.equal(result.accessible.themeId, null);
      assert.equal(result.restored.themeId, "test/contrast");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
