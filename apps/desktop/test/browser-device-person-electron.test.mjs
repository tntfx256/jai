import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// A person's tab drawn as a phone (fixtures/browser-device-person-main.cjs). What is sent and when is unit-tested in browser.test.mjs.
test(
  "against real Electron: a person's tab drawn as a phone keeps it across sites, a revived view and a crash, and gives it up whole",
  { skip: skipReason, timeout: 150_000 },
  async (t) => {
    const { result: r, err } = await runElectron({
      main: join(root, "test", "fixtures", "browser-device-person-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 130_000,
    });
    assert.equal(r.error, undefined, `${r.error}\n${err}`);
    t.diagnostic(JSON.stringify(r));
    const phone = "[402,5,true]";
    assert.equal(r.set.page, phone);
    assert.equal(r.set.stale, true, "loaded as the Mac");
    // Each size is drawn inside its box: the same number of screen pixels to a point, across and down.
    for (const { box, drawn } of r.sizes) {
      const [across, down] = [drawn[0] / box[0], drawn[1] / box[1]];
      assert.ok(across <= 2.02 && down <= 2.02, `drawn ${drawn} in a box of ${box}`);
      assert.ok(Math.abs(across - down) < 0.05, `drawn ${drawn} in a box of ${box}`);
    }
    // 4000 high in a pane 800 high: a fifth.
    assert.equal(r.sizes[1].box[1], 800);
    assert.ok(Math.abs(r.sizes[1].box[0] - 718 / 5) <= 1);
    assert.equal(r.elsewhere.page, phone);
    assert.equal(r.elsewhere.title, phone, "the next page's first script saw the phone");
    assert.equal(r.elsewhere.stale, false);
    assert.equal(r.answered, true);
    assert.equal(r.answer, true);
    assert.equal(r.off.attached, true, "the pointer still holds it");
    assert.equal(r.off.page, "[900,0,false]");
    assert.equal(r.after, false);
    assert.equal(r.givenUp, true);
    assert.equal(r.revived.title, phone, "a revived page's first script saw the phone");
    assert.deepEqual(r.revived.request?.[1], true, "and its request");
    assert.equal(r.revived.back, false, "the blank page is no page to go back to");
    assert.equal(r.revived.url, "/second");
    assert.equal(r.crashed, phone);
  },
);
