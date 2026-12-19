import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The person's file chooser in an agent's tab, against real Electron and real pages of the local test site (see
// fixtures/browser-chooser-main.cjs). The debugger keeps turning every chooser into an event, so no native panel can open; what is new is
// that a chooser the person caused is taken from the event, opened as a sheet of the app's window (a stand-in here, so nothing opens),
// and its files go to the input through the debugger. The person's press is sent with `webContents.sendInputEvent`, which is not the
// manager's own debugger. Nothing here shows a window or takes the keyboard (test/fixtures/electron-background.cjs).
test(
  "a file chooser the person causes in an agent's tab opens their sheet and fills the input, in the page and in a frame of another site; every other chooser stays refused, and the debugger never stops intercepting",
  { skip: skipReason, timeout: 150_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-chooser-main.cjs"),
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

    // The agent's own click: the page asks, the debugger refuses, the outcome says so, no sheet.
    assert.equal(r.agentClick.heard, true, r.agentClick.outcome);
    assert.equal(r.agentClick.sheets, 0);
    assert.deepEqual(r.agentClick.log, []);

    // The person's press while that click may still activate the page: refused as well; the pane says an agent is at work.
    assert.equal(r.earlyPress.sheets, 0);
    assert.deepEqual(r.earlyPress.notices, ["An agent is using this page. Try again in a moment."]);
    assert.equal(
      r.earlyPress.heard,
      false,
      "the pane is told, the agent is not given a note for it",
    );

    // Later, theirs: the sheet opens for one file, the page sees the file as it would from a panel of its own, and the agent hears nothing.
    assert.deepEqual(r.person.sheets, [{ multiple: false, accept: "" }]);
    assert.deepEqual(r.person.log, ["single:input:hello.txt", "single:change:hello.txt"]);
    assert.equal(r.person.heardByAgent, false, "the agent was not asked for it");

    // An input for several files that says what it accepts.
    assert.deepEqual(r.several.sheets, [{ multiple: true, accept: "image/*,.pdf" }]);
    assert.deepEqual(r.several.log, [
      "several:input:photo.png|form.pdf",
      "several:change:photo.png|form.pdf",
    ]);

    // A folder is not opened for them, and the agent hears of the chooser as before.
    assert.deepEqual(r.folder, { sheets: 0, heard: true, log: [] });
    // A chooser the page asks for on its own, a second and a half after their press: not theirs.
    assert.deepEqual(r.later, { sheets: 0, heard: true, log: [] });
    // A frame of another site answers on its own session.
    assert.deepEqual(r.frame.sheets, [{ multiple: false, accept: "" }]);
    assert.deepEqual(r.frame.log, ["cf:input:hello.txt", "cf:change:hello.txt"]);
    // While a call runs the chooser is the agent's; when it is over, theirs again.
    assert.equal(r.whileCalling.sheets, 0);
    assert.equal(
      r.whileCalling.notices,
      1,
      "the pane was told once, for the press in the quiet, and not while a call ran (the agent keeps its note then)",
    );
    assert.equal(r.afterCalling.sheets, 1);
    assert.deepEqual(r.afterCalling.log, ["single:input:hello.txt", "single:change:hello.txt"]);

    // Interception was on for the page and for the frame, and no command ever said otherwise.
    assert.ok(r.interception.count >= 2, JSON.stringify(r.interception));
    assert.ok(r.interception.sessions >= 2, "the page's session and the frame's");
    assert.equal(r.interception.off, 0, "the debugger is never told to stop intercepting");
    // Files went to the inputs of the person's choosers only: one, two, one in the frame, one at the end.
    assert.deepEqual(r.filled, [
      [["hello.txt"], "page"],
      [["photo.png", "form.pdf"], "page"],
      [["hello.txt"], "frame"],
      [["hello.txt"], "page"],
    ]);
    assert.equal(r.nativeDialogs, 0);
  },
);
