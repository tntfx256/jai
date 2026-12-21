import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// What the real manager tells the agent's driver of the person's use of its page, against real Electron on the cross-site page of the
// local test site (see fixtures/browser-person-main.cjs). The guard against a false alarm: 200 clicks and keys the agent sends, in the
// holder window and again with the page shown in the pane (scaled), on the page's own elements and in a frame from another site, tell
// the driver nothing of the person. (A false alarm would make the next action "not done: the user used this page".) The control that
// keeps that from being vacuous: a press or a key the manager did not send is the person's, in the page and in a frame, and moving,
// scrolling, letting go and a modifier alone are not. (The keys carry the key codes the driver sends, which the page needs to report a
// key to the app at all.) Nothing here shows a window or takes the keyboard (test/fixtures/electron-background.cjs).
test(
  "200 clicks and keys of the agent's own, in the holder and in the pane, in the page and in a frame of another site, are never the person's use of the page; a press or a key that is not the agent's is",
  { skip: skipReason, timeout: 200_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-person-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "cdp.cjs": "src/browser-cdp.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 180_000,
    });
    assert.equal(r.error, undefined, r.error);
    t.diagnostic(
      `holder ${r.holder.inputs} inputs in ${r.holder.calls} calls, pane ${r.pane.inputs} in ${r.pane.calls}; control ${JSON.stringify(r.control)}`,
    );
    for (const [where, run] of [
      ["in the holder", r.holder],
      ["in the pane", r.pane],
    ]) {
      assert.ok(run.inputs >= 200, `${where}: ${run.inputs} clicks and keys were sent`);
      assert.deepEqual(
        run.events,
        [],
        `${where}: the agent's own input was told as the person's: ${JSON.stringify(r.culprits)}`,
      );
      assert.deepEqual(run.problems, [], `${where}: no call was held back or refused`);
    }
    // The control, which keeps the zero from being vacuous: the page's mouse and key events reach the manager, in the page and in a frame
    // of another site (in the frame's own coordinates), and only a press or a key of theirs is told as use. A modifier alone, moving,
    // scrolling and letting go are not, and the app's own shortcut (⌘K) is forwarded and is not.
    assert.equal(
      r.control.quiet.used,
      0,
      "moving, scrolling, a key let go, a modifier and a press let go are not use",
    );
    assert.ok(r.control.quiet.input > 0, "independent mouse or key input fences routing proof");
    assert.deepEqual(r.control.press, { input: 1, used: 1 }, "a press of theirs is");
    assert.deepEqual(r.control.key, { input: 1, used: 1 }, "a key of theirs is");
    assert.deepEqual(r.control.shortcut, { input: 0, used: 0 }, "the app's own shortcut is not");
    assert.deepEqual(r.control.forwarded, [{ key: "k", shift: false }], "it is forwarded");
    assert.deepEqual(
      r.control.frame,
      { input: 1, used: 1 },
      "a press of theirs inside a frame of another site is too, though the page reports it in the frame's own coordinates",
    );
    assert.equal(r.nativeDialogs, 0);
  },
);
