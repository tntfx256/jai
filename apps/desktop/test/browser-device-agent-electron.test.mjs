import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// An agent's tab drawn as a phone (fixtures/browser-device-agent-main.cjs). Where the view goes is unit-tested in browser.test.mjs and
// what the debugger is sent in browser-cdp.test.mjs.
test(
  "against real Electron: an agent's tab drawn as a phone takes its clicks at full size and scaled, and gives the phone up with the agent",
  { skip: skipReason, timeout: 150_000 },
  async (t) => {
    const { result: r, err } = await runElectron({
      main: join(root, "test", "fixtures", "browser-device-agent-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 130_000,
    });
    assert.equal(r.error, undefined, `${r.error}\n${err}`);
    t.diagnostic(JSON.stringify(r));
    assert.deepEqual(r.hidden.page, [402, 5, true]);
    assert.equal(r.hidden.view.width > 402, true, "not on show, the view keeps the pane's size");
    assert.equal(r.hiddenClick.title, "near 1", r.hiddenClick.outcome);

    assert.deepEqual(r.shown.page, [402, 5, true]);
    assert.equal(r.shown.view.width < 402 && r.shown.view.height === 400, true, "scaled to fit");
    assert.equal(r.shownClick.isError, false, r.shownClick.outcome);
    assert.equal(r.shownClick.title, "near 2");
    assert.match(
      r.shownClick.outcome,
      /^clicked/,
      "the agent's own click is not taken as the person's",
    );

    assert.equal(r.picked, "$19 / month", "the person points at the scaled page");
    assert.equal(
      r.frameClick.title,
      "inner 5 true",
      "a frame of another site: the click, the touch and the user agent",
    );
    assert.equal(r.plainClick.isError, false, r.plainClick.outcome);
    assert.equal(r.plainClick.title, "far", r.plainClick.outcome);
    assert.match(r.plainClick.outcome, /^clicked/);
    assert.equal(r.plainClick.presses, 1);

    assert.deepEqual(r.reset.page, [420, 0, false]);
    assert.equal(r.reset.view.width, 420);

    assert.match(r.named.outcome, /^resized to Pixel 10 \(360x732\) · open the address again/);
    assert.deepEqual(r.named.page, [360, 5, false]);
    assert.deepEqual(r.tall, [
      [402, 1600],
      [402, 1600],
      [402, 1600],
      [402, 1600],
      [402, 1600],
      [402, 192],
    ]);
    assert.equal(r.off.outcome, "resized to the pane's size");
    assert.deepEqual(r.off.page, [420, 0, false]);

    assert.equal(r.released.attached, true, "the person's pointer still holds the debugger");
    assert.deepEqual(r.released.page, [420, 0, false]);
    assert.equal(r.released.device, null);

    assert.deepEqual(r.after, { attached: true, print: "native", touch: 5, reports: [] });
  },
);
