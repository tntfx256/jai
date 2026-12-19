import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// One tab that the person opened and agents are given by its id, against real Electron in the background, and the icons of real pages (see
// fixtures/browser-shared-main.cjs). The rules themselves are unit-tested in browser-tabs.test.mjs and browser-favicon.test.mjs.
test(
  "a tab goes from the person to an agent and back with what its page holds, its questions are the person's between calls, and a page's icon is pixels decoded in its own process",
  { skip: skipReason, timeout: 120_000 },
  async (t) => {
    const { result: r, err } = await runElectron({
      main: join(root, "test", "fixtures", "browser-shared-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "host.cjs": "src/browser-host.ts",
        "favicon.cjs": "src/browser-favicon.ts",
      },
      timeoutMs: 100_000,
    });
    assert.equal(r.error, undefined, `${r.error}\n${err}`);
    t.diagnostic(JSON.stringify({ ...r, given: { ...r.given, body: undefined } }));
    assert.deepEqual(r.person, {
      inMain: true,
      visible: false,
      held: ["half", 333, "name"],
      attached: false,
    });
    // Given to an agent: in the holder, visible, drawing frames, and the page as it was.
    assert.equal(r.given.isError, false, r.given.outcome);
    assert.equal(r.given.outcome, "read");
    assert.equal(r.given.tab, "t1 · 1 open");
    assert.match(r.given.body, /textbox "Name" value="half"/);
    assert.match(r.given.body, /textbox "Password" password/);
    assert.deepEqual([r.given.inMain, r.given.visible, r.given.attached], [false, true, true]);
    assert.deepEqual(r.given.held, ["half", 333, "name"]);
    assert.ok(r.given.frames > 10, `${r.given.frames} frames in half a second`);
    assert.equal(r.pageDown.isError, false);
    assert.ok(r.pageDown.scroll > 333 + 100, `scrolled to ${r.pageDown.scroll}`);
    assert.deepEqual(r.shown, { inMain: true, visible: true });
    // A question between calls is the person's; an agent's call meanwhile sends nothing and the page stays.
    assert.equal(r.card.asked, true);
    assert.equal(
      r.card.refused,
      "the user is answering a dialog from this page; wait, or ask them",
    );
    assert.ok(r.card.refusedMs < 500, `${r.card.refusedMs} ms`);
    assert.equal(r.card.alive, true);
    assert.equal(r.card.answered, true);
    assert.equal(r.card.page[0], true, "the person's OK");
    assert.ok(r.card.page[1] >= 250, "the page was held until it");
    // One during a call is answered for it, and nobody is asked.
    assert.equal(r.during.value, false);
    assert.equal(r.during.dialogs, 1);
    assert.equal(r.boxes, 0, "no native box");
    // Left: an ordinary hidden page in the main window.
    assert.deepEqual(
      [r.left.inMain, r.left.visible, r.left.attached, r.left.value],
      [true, false, false, "half"],
    );
    assert.ok(r.left.frames < 10, `${r.left.frames} frames while hidden`);
    // Taken in turn.
    assert.deepEqual(r.taken.errors, [false, false, false]);
    // Each hears that another used it: the first too, which had left it.
    assert.deepEqual(r.taken.outcomes, [
      "read",
      "read · another agent used this tab since your last call",
      "read · another agent used this tab since your last call",
    ]);
    assert.equal(r.taken.same, true);
    assert.equal(r.taken.value, "half");
    assert.ok(r.numbers.tab.length > 0 && r.numbers.other.length > 0);
    assert.deepEqual(
      r.numbers.other.filter((n) => r.numbers.tab.includes(n)),
      [],
    );
    assert.match(r.numbers.otherTab, /^t2 · 2 open$/);
    assert.match(r.listed, /^t1 · http.*\/form · "Form"$/m);
    assert.match(r.listed, /^t2 · http.*\/form · "Form" · yours$/m);
    // Icons: the middle pixel of each.
    assert.deepEqual(r.icons, {
      "/form": [4096, 255, 0, 0, 255],
      "/green": [4096, 0, 255, 0, 255],
      "/svg": null,
      "/lies": null,
      "/moved": [4096, 255, 0, 0, 255],
      "/csp": [4096, 0, 0, 255, 255],
    });
    assert.ok(r.iconRequests.length >= 4);
    for (const [cookie, referer] of r.iconRequests)
      assert.deepEqual([cookie, referer], [null, null], "no cookie, no referrer");
    assert.equal(r.crashed.isError, false);
    assert.ok(r.crashed.ms < 5000, `${r.crashed.ms} ms`);
    assert.equal(r.hooks.unknown, 0);
  },
);
