import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The two corner covers against real Electron (45.5), in a window that is never shown (electron-background.cjs): the real view host makes them
// over a page view's bottom corners. What a person sees cannot be read here (nothing is shown), so what is checked is what they are made of:
// that they exist and sit above the page view, what they can and cannot reach, how each draws (its page painted offscreen and read pixel by
// pixel), and what they cost in processes and memory.
test(
  "the corner covers against real Electron: above the page, sandboxed, nothing of the browser's, drawn as the container's corner, and what they cost",
  { skip: skipReason, timeout: 150_000 },
  async (t) => {
    const { result } = await runElectron({
      main: join(root, "test", "fixtures", "browser-corners-main.cjs"),
      bundles: { "host.cjs": "src/browser-host.ts" },
      timeoutMs: 120_000,
    });
    assert.equal(result.error, undefined, result.error);

    // Two covers, over the page view, at its bottom corners (a square of radius + hairline each), and over it still after another page view.
    assert.deepEqual(result.orderAfterCorners, ["page", "cover", "cover"]);
    assert.deepEqual(result.orderAfterAnotherView, ["page", "other", "cover", "cover"]);
    assert.equal(result.sameCovers, true, "the same two views, not made again");
    assert.deepEqual(result.coverBounds, [
      { x: 19, y: 253, width: 8, height: 8 },
      { x: 313, y: 253, width: 8, height: 8 },
    ]);
    assert.deepEqual(result.coverVisible, [true, true]);
    assert.deepEqual(result.hidden, [false, false], "hidden when no page is shown");
    assert.deepEqual(result.shownAgain, [true, true]);

    // Sandboxed, no node, no preload, no script, no dialogs; muted; guarded against navigation, keys, mouse and focus.
    assert.deepEqual(result.preferences, {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
      preload: null,
      disableDialogs: true,
    });
    // Not read back (Electron lists no such preference, and a never-shown window shows no difference): what the host handed to Electron.
    assert.deepEqual(
      result.focusOnNavigation,
      [false, false],
      "a cover loaded again does not take the keyboard",
    );
    assert.equal(result.scriptAnswer.value, undefined, "no script runs in a cover");
    assert.deepEqual(result.muted, [true, true]);
    for (const [name, count] of result.listeners) assert.equal(count, 1, name);
    assert.equal(result.keyboardGivenBack, 1, "a cover that is focused gives the keyboard back");
    assert.deepEqual(result.page, { scheme: "data:text/html;charset=utf-8", csp: true });

    // Nothing of the browser's: a session of its own, in memory, that holds none of the page's cookies.
    assert.deepEqual(result.sessions, {
      ownPartition: true,
      differsFromPage: true,
      differsFromDefault: true,
      persistent: false,
    });
    assert.equal(result.cookiesInPage, 1);
    assert.equal(result.cookiesSeenByCover, 0);

    // How each draws: clear inside the arc, the hairline across it, the ground beyond (the arc is smoothed over a pixel, so a colour is
    // near, not exact), in the light theme's colours and then the dark one's, on the same two covers.
    const near = (actual, expected, by = 4) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(expected.slice(i, i + 2), 16));
      const [ar, ag, ab] = [1, 3, 5].map((i) => parseInt(actual.slice(i, i + 2), 16));
      return Math.max(Math.abs(r - ar), Math.abs(g - ag), Math.abs(b - ab)) <= by;
    };
    for (const [theme, ground, hairline] of [
      ["light", "#f6f6f7", "#ddddde"],
      ["dark", "#2f2f30", "#444445"],
    ]) {
      const arc = result[theme];
      assert.deepEqual(arc.size, [8, 8, 8, 8], theme);
      assert.deepEqual(
        arc.leftInside,
        [0, 0, 0],
        `${theme}: the page shows through inside the arc`,
      );
      assert.deepEqual(arc.rightInside, [0, 0, 0], theme);
      for (const side of ["left", "right"]) {
        assert.equal(arc[`${side}Ground`][1], 255, `${theme}: opaque outside the arc`);
        assert.equal(arc[`${side}Ground`][0], ground, `${theme}: ${side} ground`);
        assert.equal(arc[`${side}Ring`][1], 255, `${theme}: and across the hairline`);
        assert.ok(
          near(arc[`${side}Ring`][0], hairline),
          `${theme}: ${side} hairline ${arc[`${side}Ring`][0]}`,
        );
        // Where the hairline curves, a pixel on it is mostly hairline and opaque: the line does not break up.
        assert.ok(
          arc[`${side}Curve`][1] >= 200,
          `${theme}: ${side} hairline on the curve ${arc[`${side}Curve`]}`,
        );
        assert.ok(
          near(arc[`${side}Curve`][0], hairline, 14),
          `${theme}: ${side} on the curve ${arc[`${side}Curve`][0]}`,
        );
      }
    }

    // They go with the window.
    assert.deepEqual(result.afterClose, {
      childrenBefore: 2,
      children: 2,
      destroyed: [true, true],
    });
    assert.equal(result.afterCloseAsked, 2, "and are not made again");
    // The window's page zoom does not reach them (the manager scales their size and radius itself).
    assert.deepEqual(result.zoom, { window: 1.25, covers: [1, 1] });

    // The cost. Each web view is a renderer process of its own, unless one opens the other (measured: the same address, one partition, or about:blank
    // change nothing; a view opened by script in the other, through createWindow, had its opener's process: not used, it needs script in the opener),
    // so two covers add two. A redraw replaces them without leaving any behind.
    const p = result.processes;
    assert.equal(p.rendererAfter - p.rendererBefore, 2, "two renderer processes");
    assert.equal(p.distinctCoverPids, 2);
    assert.equal(p.coverPidIsPagePid, false);
    assert.equal(
      result.afterRedraw.renderers,
      p.rendererAfter,
      "no process is left behind by a redraw",
    );
    for (const kb of p.coverWorkingSetKb) assert.ok(kb < 200_000, `a cover holds ${kb} KB`);
    t.diagnostic(
      `two covers: +${p.rendererAfter - p.rendererBefore} renderer processes; working set ${p.coverWorkingSetKb.join(" and ")} KB ` +
        `(page's own: ${p.pageWorkingSetKb} KB); footprint ${p.coverFootprint.join(" and ")}`,
    );
  },
);
