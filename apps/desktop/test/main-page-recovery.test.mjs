import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { recoverMainPage, stoppedPage } from "../src/main-page-recovery.ts";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// The main window's page, when its process goes: loaded again, not in a loop, and left alone when the window closes.

function fakePage() {
  const listeners = new Map();
  const page = {
    destroyed: false,
    reloads: 0,
    on: (event, listener) => listeners.set(event, listener),
    removeListener: (event, listener) =>
      listeners.get(event) === listener && listeners.delete(event),
    isDestroyed: () => page.destroyed,
    reload: () => page.reloads++,
    gone: (reason) => listeners.get("render-process-gone")?.({}, { reason, exitCode: 15 }),
    listening: () => listeners.has("render-process-gone"),
  };
  return page;
}

test("a page that goes is loaded again; one that goes again within a minute is not, and the window says so", () => {
  const page = fakePage();
  let clock = 1_000_000;
  const given = [];
  const off = recoverMainPage(page, {
    giveUp: () => given.push(clock),
    now: () => clock,
    log: () => {},
  });
  page.gone("killed");
  assert.equal(page.reloads, 1);
  clock += 59_000;
  page.gone("crashed");
  assert.equal(page.reloads, 1, "not in a loop");
  assert.deepEqual(given, [clock]);
  // Later on, a page that goes is loaded again.
  clock += 61_000;
  page.gone("oom");
  assert.equal(page.reloads, 2);
  // Closing the window, or a window that is gone, is not a crash.
  clock += 120_000;
  page.gone("clean-exit");
  page.destroyed = true;
  page.gone("crashed");
  assert.equal(page.reloads, 2);
  off();
  assert.equal(page.listening(), false);
});

test("the app watches its window's page, and the page it shows when it gives up has no script", () => {
  const main = readFileSync(join(root, "src", "main.ts"), "utf8");
  assert.match(
    main,
    /recoverMainPage\(window\.webContents, \{\s*giveUp: \(\) => void window\?\.loadURL\(stoppedPage\)/,
  );
  const html = decodeURIComponent(stoppedPage.slice(stoppedPage.indexOf(",") + 1));
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /<script/i);
  assert.match(html, /Quit JAI \(⌘Q\) and open it again\./);
});

test(
  "against real Electron: a page whose process is killed comes back, and one killed again at once shows the notice",
  { skip: skipReason, timeout: 90_000 },
  async () => {
    const { result } = await runElectron({
      main: join(root, "test", "fixtures", "main-page-recovery-main.cjs"),
      bundles: { "recovery.cjs": "src/main-page-recovery.ts" },
      timeoutMs: 60_000,
    });
    assert.equal(result.error, undefined, result.error);
    assert.equal(result.first, "page");
    assert.equal(
      result.afterKill,
      "page",
      "loaded again after SIGTERM, by the window's own reload",
    );
    assert.ok(result.pids[0] !== result.pids[1], "in a new process");
    assert.match(result.afterSecond, /stopped twice within a minute/);
  },
);
