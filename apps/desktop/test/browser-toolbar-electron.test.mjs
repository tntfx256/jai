import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { load } from "./fixtures/renderer-load.mjs";
import { buildCss } from "../renderer/bundle.mjs";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The Browser pane's toolbar, laid out for real: the pane's own markup in the inspector's own boxes (.ws-inspector-dock, then
// .ws-inspector-body), with the stylesheet the app is built with, in an Electron window that is never shown. A DOM library does not lay
// out or read container queries, so it cannot say whether Forward gives its place to the address field at the narrowest pane; this can.
const { BrowserPane } = await load("BrowserPane");
await stopEsbuild();
const h = React.createElement;

const base = {
  tabs: [{ id: "t", title: "example.com" }],
  active: "t",
  address: {
    url: "https://example.com/docs/a/long/path/to/a/page",
    canBack: true,
    canForward: true,
  },
  page: "page",
  menu: { onNative() {} },
};
const app = { slotRef: () => {}, stageA: true };

/** The pages: each is the pane in a dock of `width` pixels, the width of the inspector's panel (its minimum is 240). */
const pages = {
  // The narrowest pane, as the app draws it (no pointer, which is a later stage) and as the boards do (with it).
  "pane-240": { width: 240, pane: { native: app } },
  "pane-240-pointer": { width: 240, pane: { native: { ...app, stageA: false } } },
  // Either side of the edge: the toolbar is 4 px narrower than the dock.
  "pane-259": { width: 259, pane: { native: app } },
  "pane-260": { width: 260, pane: { native: app } },
  "pane-260-pointer": { width: 260, pane: { native: { ...app, stageA: false } } },
  "pane-420": { width: 420, pane: { native: app } },
  // "+" after the tabs, outside their scroll, and alone when there is no tab: the strip's long tabs do not push it out of the row.
  "plus-alone-240": { width: 240, pane: { native: app, tabs: [], newTab: { onNew() {} } } },
  "plus-tabs-240": {
    width: 240,
    pane: {
      native: app,
      newTab: { onNew() {} },
      tabs: [
        {
          id: "a",
          title: "A page with a title that is much too long for this pane",
          working: { own: true },
        },
        { id: "b", title: "Another page with a long title" },
      ],
      active: "a",
    },
  },
};

// Shared tabs: the tab with an agent's mark at the three widths of the boards (the narrowest pane, the usual one, and a wide one), with the
// most tabs a pane lists (the person's and three agents'): the mark, the globe, the title and the × are all inside the tab, whatever the
// width, light and dark. The names are the longest the boards draw.
const four = (extra = {}) => [
  { id: "you", title: "Ferry fares to Büyükada" },
  { id: "a", title: "Compare train and ferry times", working: { own: true }, ...extra },
  { id: "b", title: "Plans and pricing" },
  { id: "c", title: "Changelog" },
];
const markPages = {};
for (const [width, name] of [
  [240, "240"],
  [420, "420"],
  [640, "wide"],
]) {
  for (const theme of ["light", "dark"]) {
    markPages[`mark-${name}-${theme}`] = {
      width,
      theme,
      pane: { native: app, tabs: four(), active: "a" },
    };
    markPages[`mark-named-${name}-${theme}`] = {
      width,
      theme,
      pane: {
        native: app,
        tabs: four({ working: { name: "Read every pricing page and summarise the differences" } }),
        active: "a",
      },
    };
  }
}
// The mark on a tab that is not the one on show, at 240 (where it is 64 px wide), at 420, and at 448, where the others are about 98 px
// wide: just over the 96 px under which a tab that is not on show has no ×.
for (const theme of ["light", "dark"])
  for (const width of [240, 420, 448])
    markPages[`mark-plain-${width}-${theme}`] = {
      width,
      theme,
      pane: { native: app, tabs: four(), active: "you" },
    };
// The same with the pointer on one of the others: at 420 it is under 96 px and has no × still, at 448 it has one.
for (const theme of ["light", "dark"])
  for (const width of [420, 448])
    markPages[`mark-hover-${width}-${theme}`] = {
      width,
      theme,
      pane: { native: app, tabs: four(), active: "you", tabPreview: { hover: "b" } },
    };
Object.assign(pages, markPages);

test(
  'the toolbar against real Electron: Forward gives its place at the narrowest pane and returns when there is room, ⋯ ends the address row, "+" sits after the tabs',
  { skip: skipReason, timeout: 240_000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "jai-browser-toolbar-"));
    try {
      const cssDir = join(dir, "css");
      mkdirSync(cssDir);
      writeFileSync(join(dir, "renderer.css"), await buildCss(cssDir));
      for (const [name, { width, theme, pane }] of Object.entries(pages))
        writeFileSync(
          join(dir, name + ".html"),
          `<!doctype html><html data-theme="${theme ?? "light"}"><head><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"></head>` +
            `<body class="desktop-app" style="margin:0"><div class="ws-inspector-dock" style="width:${width}px;height:600px">` +
            `<section class="ws-inspector-body" data-flush>${renderToStaticMarkup(h(BrowserPane, { ...base, ...pane }))}</section></div></body></html>`,
        );
      const { result, err } = await runElectron({
        main: join(root, "test", "fixtures", "browser-toolbar-main.cjs"),
        env: {
          JAI_TOOLBAR_PAGES: dir,
          JAI_TOOLBAR_NAMES: JSON.stringify(Object.keys(pages)),
        },
        timeoutMs: 200_000,
      });
      assert.equal(result.error, undefined, `${result.error}\n${err}`);
      assert.deepEqual(result.consoleErrors, []);
      const at = result.pages;
      const row = ["Back", "Forward", "Reload", "field", "More"];
      const withPointer = ["Back", "Forward", "Reload", "field", "Point at an Element", "More"];
      // In every pane and every width: the row is in the same order, ⋯ ends it and is inside it, and nothing is pushed out of the row. Forward
      // is in the page even when it is not drawn (the style rule hides it), so the menu bar's Forward and the tests find it.
      for (const [name, page] of Object.entries(at)) {
        assert.deepEqual(page.labels, name.endsWith("pointer") ? withPointer : row, name);
        assert.equal(page.moreIsLast, true, `${name}: ⋯ is the last control of the address row`);
        assert.equal(page.moreInside, true, `${name}: ⋯ is inside the row`);
        assert.equal(page.rowOverflows, false, `${name}: the row holds everything`);
      }
      // The toolbar is 4 px narrower than the dock (the dock's right padding), and the row has 8 px of padding at each side.
      assert.deepEqual(
        [at["pane-240"].toolbarWidth, at["pane-240"].rowContentWidth],
        [236, 220],
        "the narrowest pane's toolbar",
      );
      // At the narrowest pane Forward is not drawn, with and without the pointer, and the field has what it needs for the site name.
      for (const name of ["pane-240", "pane-240-pointer", "pane-259"]) {
        assert.equal(at[name].forwardDisplay, "none", `${name}: Forward is not drawn`);
        assert.equal(at[name].forwardWidth, 0, `${name}: and takes no room`);
      }
      assert.ok(at["pane-240"].fieldWidth >= 120, `the field is ${at["pane-240"].fieldWidth} px`);
      assert.ok(
        at["pane-240-pointer"].fieldWidth >= 90,
        `with the pointer: ${at["pane-240-pointer"].fieldWidth} px`,
      );
      // It returns from a 260 px pane (a toolbar of 256), where the field still has about what it had at 240 with the pointer.
      for (const name of ["pane-260", "pane-260-pointer", "pane-420"]) {
        assert.notEqual(at[name].forwardDisplay, "none", `${name}: Forward is drawn`);
        assert.equal(at[name].forwardWidth, 28, `${name}: at its own width`);
      }
      assert.ok(at["pane-260-pointer"].fieldWidth >= 80, `${at["pane-260-pointer"].fieldWidth} px`);
      assert.ok(at["pane-420"].fieldWidth > 250, `${at["pane-420"].fieldWidth} px`);
      // "+" is in the tab row, after the tabs, at its own size, however many tabs there are and however long their titles.
      assert.equal(at["plus-alone-240"].tabs, 0);
      for (const name of ["plus-alone-240", "plus-tabs-240"]) {
        assert.deepEqual(
          [at[name].newTab.width, at[name].newTab.insideRow, at[name].newTab.afterTabs],
          [28, true, true],
          name,
        );
      }
      // Shared tabs, at 240, 420 and wide, light and dark, with the most tabs a pane lists: in every tab the globe is 14 px and the globe and
      // × are inside it; in the one with the agent's mark the 7 px mark follows the title and comes before ×, inside the tab, and the title
      // has the room it has in a tab with no mark (the strip scrolls when the tabs do not fit, as at 240). The mark reads at 4.5:1 or more
      // against the tab it is on, selected or not (the text accent, not the fill: the fill is 2.7:1 on the tab on show in dark).
      const markNames = Object.keys(at).filter((name) => name.startsWith("mark"));
      assert.equal(markNames.length, 22);
      for (const name of markNames) {
        const tabs = at[name].tabInfo;
        assert.equal(tabs.length, 4, name);
        const working = tabs[1];
        for (const tab of tabs) {
          assert.deepEqual(
            [tab.globeWidth, tab.globeInside, tab.closeWidth === 0 || tab.closeInside],
            [14, true, true],
            name,
          );
          assert.equal(tab.markInside === false, false, `${name}: a mark is inside its tab`);
        }
        assert.deepEqual(
          [working.markInside, working.markAfterTitle, working.markBeforeClose, working.markSize],
          [true, true, true, [7, 7]],
          name,
        );
        assert.ok(working.markContrast >= 4.5, `${name}: the mark is ${working.markContrast}:1`);
        assert.equal(tabs.filter((tab) => tab.markInside !== null).length, 1, `${name}: one mark`);
        // The × is never squeezed: it is 18 px wide, or it is not there. The tab on show always has one; another has one only under the
        // pointer or the keyboard, and only over 96 px (under it there is no room beside its title). The title or the mark is whole in a tab
        // that has the mark.
        for (const tab of tabs) {
          const there = tab.selected || (tab.hovered && tab.width >= 96);
          assert.equal(tab.closeWidth, there ? 18 : 0, `${name}: a ${tab.width} px tab's ×`);
        }
        assert.ok(working.titleWidth >= 12 || working.markInside, `${name}: the title or the mark`);
        if (working.selected) {
          assert.ok(working.width >= 130, `${name}: the tab on show is ${working.width} px`);
          assert.ok(working.titleWidth >= 58, `${name}: its title is ${working.titleWidth} px`);
        }
        // Wide: every tab reads, and nothing scrolls. 420: four tabs fit. 240: they do not, and the strip scrolls, not the pane.
        assert.equal(working.scrolls, name.includes("-240-") || name.includes("240-"), name);
      }
      // Just over 96 px: the × is there under the pointer (the query measures the content box, 14 px less than the tab).
      for (const theme of ["light", "dark"]) {
        const others = at[`mark-hover-448-${theme}`].tabInfo.filter((tab) => !tab.selected);
        assert.ok(
          others.every((tab) => tab.width > 96 && tab.width < 104),
          `${theme}: ${others.map((tab) => tab.width)}`,
        );
        assert.deepEqual(
          others.map((tab) => tab.closeWidth),
          [0, 18, 0],
          theme,
        );
      }
      for (const name of markNames.filter((name) => name.includes("wide")))
        assert.ok(
          at[name].tabInfo[1].titleWidth >= 58 && at[name].tabInfo[0].titleWidth >= 58,
          name,
        );
      assert.equal(at["plus-tabs-240"].tabs, 2);
      assert.equal(at["pane-420"].newTab, null, 'no "+" where the person\'s tab is listed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
