import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { electronAvailable, root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// THE PRODUCTION-SHAPE GATE of browser stage C2 (2026-11-27, Electron 45.5.0, macOS).
//
// WHAT THIS TEST PROVES: an agent's view can be driven while no one sees it, in the HIDDEN-WINDOW shape: the view lives in a never-shown
// 1280x800 window and is re-parented into the main window while shown. Under the real Electron (fixtures/browser-gate-main.cjs) the
// viewport is 1280x800; rAF and timers tick; clicks by coordinates, insertText and keys land; PageDown grows the lazy list; a click
// queued first, then show, resize and hide with a click after each, all land; the AX tree, and the page as the real renderer renders it
// (refs included), are the same before, while shown and scaled, and after.
//
// WHAT THIS TEST DOES NOT PROVE:
//   - It does not show that the production shape (a child view of the main window, created hidden with no bounds, as main.ts does
//     today) fails. The same battery runs on that shape too and it passes every check here; the test asserts nothing about it.
//   - The hidden-window shape was CHOSEN on the builder's earlier observation, made in a few real runs that took the OS keyboard (and so
//     interrupted a person; those runs were stopped and the code removed): in a shown or hidden child view every navigation took the
//     keyboard from the main window's composer, and the first PageDown was sometimes ignored. Never committed, and not reproducible
//     by this test. In the hidden-window shape the keyboard stayed with the composer in those runs.
//   - The plan's check "insertText and keys land while the main window's composer has real OS focus" is NOT verified. Focus is
//     emulated: the composer's page is made to believe it is focused (Emulation.setFocusEmulationEnabled) and each step checks that it
//     still has page focus on its textarea and its text. That cannot see which NSView the OS would deliver a key to, and it passes in
//     both shapes.
//
// The agent views are therefore built for the hidden-window shape (the manager change in PR 2): `createView` puts agent views in a
// hidden holder window and moves them into the main window only while the pane shows them.
//
// Facts the later items depend on:
//   - A hidden child view has no size until a device-metrics override gives it one (1280x800 works).
//   - Input.dispatchMouseEvent takes coordinates in the SCALED view space once Emulation.setDeviceMetricsOverride has a `scale`
//     (the page stays 1280x800; a click at layout (x, y) is sent at (x * scale, y * scale)). A scale change between mousePressed and
//     mouseReleased sends the release somewhere else (the control: unserializedClickLands is false), so scale changes and a click's
//     three events must share one queue. The queue here finishes the first click before the first scale change, so no click overlaps a
//     scale change in this test: the hazard is shown by the control, by design, not tested concurrently.
//   - A navigation in a view that is shown (in the main window) took the keyboard in the same real runs; handing it back on the
//     contents' focus, did-navigate, did-finish-load and did-stop-loading events returned it within about 10 ms. Not re-verified: PR 3,
//     and the hand-back must apply only to navigations the agent starts.
//   - A WebContents with no committed page does not answer CDP commands (Page.enable hangs): load a page, about:blank at least, before
//     attaching.
//   - No Runtime.enable is needed for any of it.

test(
  "production-shape gate: an agent view can be driven without taking the user's keyboard",
  { skip: skipReason, timeout: 240_000 },
  async (t) => {
    assert.ok(electronAvailable);
    const { result } = await runElectron({
      main: join(root, "test", "fixtures", "browser-gate-main.cjs"),
      bundles: { "browser.cjs": "src/browser.ts", "snapshot.cjs": "src/browser-snapshot.ts" },
      timeoutMs: 220_000,
    });
    assert.equal(result.error, undefined, result.error);
    t.diagnostic("child-view shape (not used): " + JSON.stringify(result.childView));
    t.diagnostic("hidden-window shape: " + JSON.stringify(result.hiddenWindow));

    const shape = result.hiddenWindow;
    assert.equal(shape.shape, "hidden-window");
    // The page has its size and runs while no one can see it.
    assert.deepEqual([shape.hidden.width, shape.hidden.height], [1280, 800]);
    assert.ok(shape.hidden.raf >= 20, `rAF ticks: ${shape.hidden.raf}`);
    assert.ok(shape.hidden.timers >= 10, `timer ticks: ${shape.hidden.timers}`);
    assert.ok(shape.axNodes > 10, `AX nodes: ${shape.axNodes}`);
    // Input lands.
    assert.equal(shape.clickLands, true);
    assert.equal(shape.insertTextLands, true);
    assert.equal(shape.keyLands, true);
    assert.ok(
      shape.lazy.afterEach[0] > shape.lazy.before,
      `PageDown grows the list: ${JSON.stringify(shape.lazy)}`,
    );
    // Show, resize and hide with clicks queued around them: all four land, the page keeps its size under the scale, and the tree (refs
    // included) is what it was.
    assert.equal(shape.pendingClicks, 4);
    assert.deepEqual([shape.shown.width, shape.shown.height], [1280, 800]);
    assert.ok(shape.shown.raf >= 20, `rAF ticks while shown: ${shape.shown.raf}`);
    assert.equal(shape.refsAndSnapshotUnchanged, true);
    // Rendered by the real renderer, refs included: unchanged while shown and scaled, and afterwards.
    assert.equal(shape.renderedUnchanged, true);
    assert.match(shape.rendered, /\[1 button "Target"\]/);
    // The control: without one queue, a scale change mid-click misses.
    assert.equal(shape.unserializedClickLands, false);
    assert.ok(Object.keys(shape.focus).length >= 7, JSON.stringify(shape.focus));
    for (const [step, state] of Object.entries(shape.focus))
      assert.equal(state, "kept", `the composer's focus after ${step}`);
  },
);
