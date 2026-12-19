import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The browser manager's agent tabs against real Electron (test/fixtures/browser-agent-main.cjs): real windows, the real view host and a
// real page of the local test site. What the unit tests (browser-agent.test.mjs) say about fakes, this says about the real thing: sound,
// a reloaded or crashed main window, beforeunload, credentialed redirects, a dead renderer, the cap, and quitting. The PageDown on the
// holder path, the scaled pane and the driver's actions run through the same manager in browser-actions-electron.test.mjs.
// Nothing here shows a window or takes the keyboard (test/fixtures/electron-background.cjs).
test(
  "agent tabs against real Electron: sound, a reloaded main window, beforeunload, credentials, a dead page, the cap, quitting",
  { skip: skipReason, timeout: 180_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-agent-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "cdp.cjs": "src/browser-cdp.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 170_000,
    });
    assert.equal(r.error, undefined, r.error);
    t.diagnostic(
      `beforeunload open ${r.beforeunload.ms} ms; commands ${r.commandsTotal}; ` +
        `agent setVisible calls ${r.visibleCalls.agent.length}, person's ${r.visibleCalls.user.length}`,
    );
    assert.equal(r.runtimeEnable, false, "Runtime.enable was never sent");

    // The manager never shows or hides an agent's view: it moves between the holder and the pane.
    assert.deepEqual(r.visibleCalls.agent, []);

    // Sound: the page plays in all three places (time moves), and is heard only while it is shown.
    for (const place of ["inHolder", "inPane", "leftPane"]) {
      assert.equal(r.audio[place].paused, false, `${place}: the element is playing`);
      assert.ok(r.audio[place].advanced > 0.2, `${place}: time moves (${r.audio[place].advanced})`);
    }
    assert.equal(r.audio.inHolder.muted, true, "muted while it waits in the holder");
    assert.equal(r.audio.inPane.muted, false, "heard while shown");
    assert.equal(r.audio.leftPane.muted, true, "muted again when it leaves the pane");
    assert.equal(r.audio.person.muted, true, "a person's tab that is not shown is muted too");

    // A reloaded or crashed main window leaves no view up.
    const reload = r.reload;
    assert.deepEqual(reload.personShown, { visible: true, inMain: true });
    assert.equal(
      reload.personAfterReload.visible,
      false,
      "the person's view is hidden by the reload",
    );
    assert.equal(reload.agentShown.inMain, true);
    assert.equal(reload.agentAfterReload.inMain, false, "the agent's view went back to the holder");
    assert.deepEqual(
      {
        width: reload.agentAfterReload.bounds.width,
        height: reload.agentAfterReload.bounds.height,
      },
      { width: 420, height: 263 },
      "back in the holder at the size it had in the pane",
    );
    assert.equal(
      reload.agentShownAgain.inMain,
      true,
      "and the next viewport message shows it again",
    );
    assert.equal(reload.agentAfterCrash.inMain, false, "a crash of the window's page hides it too");

    // beforeunload: accepted by the driver, the navigation happens, and it is not reported as a failure.
    const bu = r.beforeunload;
    assert.equal(bu.isError, false, JSON.stringify(bu));
    assert.match(bu.outcome, /^opened http:\/\/127\.0\.0\.1:\d+\/form\.html/);
    assert.match(bu.outcome, /beforeunload dialog .* accepted/);
    assert.equal(bu.path, "/form.html");
    assert.match(bu.status, /^loaded /);
    assert.ok(bu.ms < 5_000, `${bu.ms} ms`);
    // A beforeunload is not a message box in Electron (it emits `will-prevent-unload`): nothing reached the dialog path.
    assert.equal(bu.hooks.unknown, 0, "the dialog recorder is in place");
    assert.deepEqual(bu.native, []);

    // Credentials: refused when given and when a server redirects there, for the agent's tab and the person's, and the page stays.
    const cred = r.credentials;
    assert.equal(cred.agentGiven.isError, true);
    assert.match(cred.agentGiven.outcome, /user name or password/);
    assert.equal(cred.agentRedirected.isError, true);
    assert.match(cred.agentRedirected.outcome, /not allowed/);
    assert.match(cred.agentAfter.url, /\/stale\.html$/);
    assert.equal(cred.agentAfter.failure, "page");
    assert.deepEqual(cred.userGiven, { ok: false, reason: "credentials" });
    assert.match(cred.userAfter.url, /\/stale\.html$/);
    assert.equal(cred.userAfter.page, "page");
    assert.deepEqual(
      cred.notices.map(([owner]) => owner).sort(),
      ["agent", "user"],
      "each redirect said so, once, to its own tab",
    );
    for (const [, text] of cred.notices) assert.match(text, /user name or password/);

    // A dead renderer: the dead view is gone, the next call says so, and `open` works again in a fresh tab.
    const crash = r.crash;
    assert.equal(crash.destroyed, true);
    assert.equal(crash.state, "failed");
    assert.equal(crash.read.isError, true);
    assert.match(crash.read.outcome, /tab closed; open again/);
    assert.equal(crash.reopened.isError ?? false, false);
    assert.match(crash.reopened.status, /^loaded /);
    assert.equal(crash.fresh, true);
    assert.equal(crash.views, 1);

    // The cap: three agent tabs, the fourth takes the oldest's place; the people's views stay; only the agent's views have a debugger.
    assert.equal(r.cap.three, 3);
    assert.equal(r.cap.four, 3);
    assert.deepEqual(r.cap.states, ["empty", "page", "page", "page"]);
    assert.deepEqual(r.cap.person, ["page", "page"]);
    assert.deepEqual(r.cap.debugger, { agent: true, person: false });
    assert.deepEqual(r.cap.afterRelease, { agent: 0, all: 2 });

    // Quitting: the call in flight is rejected, a call after is too, and the view is destroyed.
    assert.equal(r.dispose.inFlight, "tab closed; open again");
    assert.equal(r.dispose.after, "tab closed; open again");
    assert.equal(r.dispose.destroyed, true);
  },
);

// The app quits when its last window closes. The holder window is a window too, though it is never shown: main.ts closes it with the main
// window (`closed` -> closeHolder), and without that the app would not see its last window close. Run alone, since any other window
// would hide the effect.
test(
  "closing the main window lets the app see its last window close, because the holder goes with it",
  { skip: skipReason, timeout: 120_000 },
  async () => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-agent-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "cdp.cjs": "src/browser-cdp.ts",
        "host.cjs": "src/browser-host.ts",
      },
      env: { JAI_ONLY: "quit" },
      timeoutMs: 100_000,
    });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.quit.controlFired, false, "control: with a holder left behind the app does not");
    assert.equal(r.quit.fired, true, "with the holder closed with the main window it does");
  },
);
