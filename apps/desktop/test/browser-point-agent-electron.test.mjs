import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// A page's Copy button, and pointing while an agent works in the tab, against real Electron (fixtures/browser-point-agent-main.cjs). The
// sharing rules themselves are unit-tested in browser-point.test.mjs.
test(
  "against real Electron: a page's Copy button fills the clipboard, and the person points while an agent clicks in the tab",
  { skip: skipReason, timeout: 120_000 },
  async (t) => {
    const { result: r, err } = await runElectron({
      main: join(root, "test", "fixtures", "browser-point-agent-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 100_000,
    });
    assert.equal(r.error, undefined, `${r.error}\n${err}`);
    t.diagnostic(JSON.stringify(r));
    assert.deepEqual(r.copy, { title: "copied", clipboard: "copied by the page", notices: [] });

    assert.deepEqual(r.point, { ok: true });
    assert.equal(r.read.outcome, "read", r.read.body);
    assert.equal(r.read.pointing, true, "an agent reading the tab leaves pointing on");
    // The agent's click reaches the page and is not taken as the person's pick.
    assert.equal(r.agentClick.isError, false, r.agentClick.outcome);
    assert.equal(r.agentClick.title, "taps 1");
    assert.equal(
      r.beforeAgentTitle,
      "copied",
      "a person's same-coordinate click before the agent presses nothing",
    );
    assert.equal(r.agentClick.picked, 0);
    assert.equal(r.agentClick.pointing, true);
    assert.equal(
      r.buysInPause,
      0,
      "the person's click while the agent has the mouse presses nothing",
    );
    assert.equal(r.buysInRestore, 0, "a click before the inspector is restored presses nothing");
    // After it, the inspector has the mouse again.
    assert.equal(r.personPick, "$19 / month");
    assert.equal(r.attachedAfter, true, "the agent's session keeps the debugger after the pick");
    // With pointing over, the agent's next click reaches the page: the inspector is off whole, not only its mode.
    assert.equal(r.afterPointing.isError, false, r.afterPointing.outcome);
    assert.equal(r.afterPointing.title, "taps 2");
  },
);
