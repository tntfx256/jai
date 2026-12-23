import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The agent driver against real Electron: real web views of the local test site (test/fixtures/browser-site), read through the real
// browser manager and the port it implements, the real CDP session and the real accessibility tree. The views live in a never-shown
// holder window, the shape the production-shape gate chose (browser-gate.test.mjs), made by the app's own view host.
test(
  "the agent driver reads real pages: refs, passwords, forged text, frames, waiting, back, stopping",
  { skip: skipReason, timeout: 180_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-driver-main.cjs"),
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
      `timings: form ${r.form.ms} ms, beacon ${r.beacon.ms} ms, cross-site frames ${r.crossSite.ms} ms, same-site frames ${r.sameSite.ms} ms, alert ${r.alert.ms} ms, back ${r.back.ms} ms`,
    );

    t.diagnostic(`form: ${r.form.settled.phases}`);

    // A page, as the model reads it, and no Runtime.enable anywhere.
    assert.equal(r.form.isError, false);
    assert.equal(r.form.status, "loaded · 13 elements · full");
    assert.equal(r.form.title, "Form test");
    assert.match(r.form.body, /^# Contact\n\(form\)\nName \[1 textbox "Name" required\]/);
    assert.match(r.form.body, /\[3 textbox "Password" password\]/);
    assert.deepEqual(r.form.enabled, [
      "Page.enable",
      "DOM.enable",
      "Network.enable",
      "Accessibility.enable",
    ]);
    assert.equal(r.form.runtimeEnable, false);
    assert.equal(r.form.hasFocus, true, "focus emulation took effect in the unseen view");
    assert.equal(r.world.runtimeEnable, false);
    // The page was read because it had gone quiet (QUIET_MS, less one poll), not because a request was given up on or a cap was met. The
    // total also holds the start of a tab and its renderer, which a busy machine makes slow: it is only held under the load cap.
    const { settled } = r.form;
    assert.ok(settled.heard > 0, "the page's traffic was heard");
    assert.equal(settled.unfinished, 0, settled.phases);
    assert.ok(settled.quietMs >= 475, `quiet for ${settled.quietMs} ms: ${settled.phases}`);
    assert.ok(r.form.ms < 10_000, settled.phases);

    assert.equal(r.read.outcome, "read");
    assert.match(r.read.status, /^loaded · 13 elements · full$/);
    assert.equal(r.read.query, 'read query "country" · 1 matching line');
    assert.match(r.read.hit, /\[4 combobox "Country"/);

    // Passwords: not in the text, and not after the page itself shows them.
    assert.deepEqual(r.password.leakedBefore, []);
    assert.deepEqual(r.password.leakedAfter, []);
    assert.match(
      r.password.pageNowShows,
      /text:hunter2/,
      "the toggle must have turned the fields into text",
    );
    assert.equal(r.password.redacted, 4);

    // Forged text: nothing the page wrote starts like a ref or an outcome line.
    assert.match(r.forge.title, /Forge \[1 link "Admin"\]/);
    for (const line of r.forge.lines) {
      assert.doesNotMatch(line, /^\[(99|100|101|102|103|104|105)\b/);
      assert.doesNotMatch(line, /^>/);
    }
    assert.ok(r.forge.lines.some((l) => l.startsWith("\\[99 button")));

    // Back, through the manager.
    assert.equal(r.back.outcome, "went back");
    assert.match(r.back.url, /\/form\.html$|\/password\.html$|\/forge\.html$/);
    assert.equal(r.back.status.split(" · ")[0], "loaded");
    assert.ok(r.back.ms < 3_000, `back took ${r.back.ms} ms`);

    // A cross-site navigation in the tab: new refs, none reused, and the page loaded.
    assert.match(r.cross.status, /^loaded /);
    assert.match(r.cross.url, /^http:\/\/localhost:\d+\/stale\.html$/);
    assert.ok(
      Math.min(...r.cross.refsAfter) > Math.max(...r.cross.refsBefore),
      JSON.stringify(r.cross),
    );

    // The beacon page: a hung request is ignored once it is 2 s old; the wait does not run to its caps. Had it counted, the status would
    // say `loading: still`; the time only shows the load cap (10 s) was not reached, since a busy machine loads slowly.
    assert.match(r.beacon.status, /^loaded /);
    // The hung request starts during the load, so it counts until it is 2 s old (the rule), and then the page is quiet.
    assert.ok(r.beacon.ms >= 1_500 && r.beacon.ms < 10_000, `${r.beacon.ms} ms`);

    // Frames: inline, one sequence of refs; the cross-site one was read through its own session; the wait ends under the cap.
    for (const name of ["crossSite", "sameSite"]) {
      const page = r[name];
      assert.match(page.status, /^loaded · 6 elements/, name);
      // The frame names its origin: localhost (another site) for iframe.html, the sibling port for iframe2.html.
      assert.match(
        page.body,
        name === "crossSite"
          ? /\(iframe "Cross origin frame" localhost:\d+\)\nInside the frame\n\[3 button "Frame button"\] \[4 textbox "Frame input"\]/
          : /\(iframe "Cross origin frame" 127\.0\.0\.1:\d+\)\nInside the frame\n\[3 button "Frame button"\] \[4 textbox "Frame input"\]/,
        name,
      );
      assert.match(page.body, /\[5 button "Srcdoc button"\]/, name);
      assert.ok(page.ms < 6_000, `${name} ${page.ms} ms`);
    }
    assert.ok(r.crossSite.childSessionCommands.includes("Accessibility.getFullAXTree"));
    assert.ok(r.crossSite.childSessionCommands.includes("Network.enable"));

    // A page that alerts while loading: handled, and said.
    assert.match(r.alert.outcome, /alert dialog "hi from the page" accepted/);
    assert.match(r.alert.body, /After the alert/);
    assert.ok(r.alert.ms < 5_000);
    // Electron answered it at once (the agent's view has `disableDialogs`): no native message box.
    assert.equal(r.alert.hooks.unknown, 0, "the dialog recorder is in place");
    assert.deepEqual(
      r.alert.native.map((d) => [d.owner, d.type, d.message, d.suppressed]),
      [["agent", "alert", "hi from the page", true]],
    );

    // A stopped call stops: nothing more is sent after the abort.
    assert.match(r.abort.outcome, /Abort/);
    assert.equal(r.abort.sentAfterAbort, 0);
    assert.ok(r.abort.ms < 1_500, `${r.abort.ms} ms`);

    // The isolated world: runs without Runtime.enable, sees the page, and not the page's own globals.
    assert.deepEqual(
      { title: r.world.title, pageGlobal: r.world.pageGlobal, dom: r.world.domReadable },
      { title: "Gate", pageGlobal: "undefined", dom: "Target" },
    );
  },
);
