import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// Pictures of a real page by the agent driver: a red screenful, 1,200 px of green, then blue. The tab is in the holder window, which is never
// shown, and then in the pane.
test(
  "a screenshot shows the page as it is, hidden or on show, at one pixel for each CSS pixel, and leaves it alone",
  { skip: skipReason, timeout: 90_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-screenshot-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 80_000,
    });
    assert.equal(r.error, undefined, r.error);
    t.diagnostic(
      `pixel ratio ${r.size.ratio}; hidden ${r.hidden.ms} ms, full ${r.full.ms} ms, shown ${r.shown.ms} ms`,
    );
    const { width, height } = r.size;
    assert.deepEqual([width, height], [1280, 800]);

    // In the hidden window: the part on screen.
    assert.equal(r.hidden.isError, undefined, r.hidden.outcome);
    assert.deepEqual(r.hidden.looks, [
      {
        width,
        height,
        at: [
          [10, "red"],
          [790, "red"],
        ],
      },
    ]);
    assert.equal(r.hidden.laidOut, 0);
    assert.equal(r.hidden.status, "loaded · the page is 1280x8000 px");

    // The whole page, in pieces; a part that is one screen high stays one screen high.
    assert.deepEqual(
      r.full.looks.map((l) => [l.width, l.height]),
      [1, 2, 3, 4, 5].map(() => [1280, 1600]),
    );
    assert.deepEqual(r.full.looks[0].at, [
      [10, "red"],
      [790, "red"],
      [810, "green"],
      [1590, "green"],
    ]);
    assert.deepEqual(r.full.looks[1].at, [
      [10, "green"],
      [790, "blue"],
      [810, "blue"],
      [1590, "blue"],
    ]);
    assert.doesNotMatch(r.full.body, /goes on for/);
    assert.equal(r.full.scrollY, 0);

    // Scrolled: what is on screen now, not the top.
    assert.equal(r.scrolled.body, "picture 1: 1900 to 2700 px from the top of the page");
    assert.deepEqual(r.scrolled.looks[0].at, [
      [10, "green"],
      [90, "green"],
      [110, "blue"],
      [790, "blue"],
    ]);
    assert.equal(r.scrolled.scrollY, 1900);

    // On show: the pane's size, and the page is never laid out anew under the person's eyes, whatever was asked.
    for (const shown of [r.shown, r.shownFull]) {
      assert.deepEqual(
        shown.looks.map((l) => [l.width, l.height]),
        [[500, 400]],
      );
      assert.deepEqual(shown.looks[0].at, [
        [10, "red"],
        [390, "red"],
      ]);
      assert.equal(shown.laidOut, 0);
    }
    assert.match(r.shownFull.outcome, /the user is looking at this tab/);
  },
);
