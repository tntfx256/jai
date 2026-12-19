import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// What becomes of the person's file chooser when the frame it came from changes while their sheet is open, against real Electron and real
// pages of the local test site (see fixtures/browser-chooser-frames-main.cjs). The review's probes: a node number is only a counter of one
// process's nodes, so after the frame went to a page of another site the number that named the input in the frame named an input in that
// page, and the person's file arrived there; and a frame that died with a command in flight left the chooser marked open for good. The
// sheet is a stand-in and the debugger never stops intercepting, so no panel opens. Nothing here shows a window or takes the keyboard.
test(
  "a frame that goes to another site, is removed or is killed while the person's sheet is open gets no file and is sent no path, and the next chooser of theirs still opens",
  { skip: skipReason, timeout: 150_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-chooser-frames-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "cdp.cjs": "src/browser-cdp.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 120_000,
    });
    assert.equal(r.error, undefined, r.error);
    t.diagnostic(JSON.stringify(r));

    // The frame is a page of the third site by then, and not one input in it was given the file (nor was any path sent).
    assert.equal(r.moved.sheets, 1, "the sheet was open");
    assert.ok(
      r.moved.frames.some((url) => url.includes("chooser-trap")),
      r.moved.frames.join(" "),
    );
    assert.deepEqual(
      r.moved.log,
      [],
      "no input of the page that took the frame's place got the file",
    );
    assert.equal(r.moved.sets, 0, "no path was sent to any session");

    for (const how of ["removed", "killed", "removedAtOnce", "removedAsItCloses"]) {
      // Removed at once, the frame may be gone before the chooser is looked at: the sheet may not open at all. (With a release sent to it
      // the app died of SIGBUS here; the run would have ended with a note instead of a result.)
      if (how !== "removedAtOnce") assert.equal(r[how].first, 1, `${how}: the sheet was open`);
      assert.equal(r[how].setsFirst, 0, `${how}: no path was sent to a frame that is gone`);
      // The next chooser of theirs: not held back by the one before, and its file arrives.
      assert.equal(r[how].later, 1, `${how}: the next sheet opens`);
      assert.deepEqual(r[how].log, ["single:input:secret.txt", "single:change:secret.txt"], how);
      assert.ok(r[how].laterMs < 8_000, `${how}: ${r[how].laterMs} ms`);
    }
    assert.equal(r.interceptionOff, 0);
    assert.equal(r.nativeDialogs, 0);
  },
);
