import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// Pages that start workers, opened by the agent driver against real Electron: a dedicated worker, a shared worker, a service worker,
// and the same in a frame of another site. The page keeps every worker it started (each answers), the driver still reads it, and the
// app lives: Electron 45.5 crashed (SIGSEGV, the whole app) on a detach sent while a dedicated or a service worker was being
// announced to the debugger. Nothing here shows a window, takes the keyboard or can open a native panel.
test(
  "a page that starts workers is opened and read by the agent driver, keeps its workers, and the app does not crash",
  { skip: skipReason, timeout: 120_000 },
  async (t) => {
    const { result: r } = await runElectron({
      main: join(root, "test", "fixtures", "browser-workers-main.cjs"),
      bundles: {
        "browser.cjs": "src/browser.ts",
        "driver.cjs": "src/browser-driver.ts",
        "host.cjs": "src/browser-host.ts",
      },
      timeoutMs: 110_000,
    });
    assert.equal(r.error, undefined, r.error);
    t.diagnostic(`ready ${r.readyMs} ms, ${r.commandsTotal} commands`);
    assert.equal(r.runtimeEnable, false, "Runtime.enable was never sent");
    assert.equal(r.nativeDialogs, 0, "no native dialog was asked for");
    for (const [name, pattern] of [
      ["dedicated", /^dedicated=pong;/],
      ["serviceWorker", /sw=pong$/],
      ["shared", /shared=pong;/],
      ["all", /^dedicated=pong;shared=pong;sw=pong$/],
      ["crossSite", /^dedicated=pong;shared=pong;sw=pong$/],
    ]) {
      const page = r[name];
      assert.ok(page, `${name} ran`);
      assert.match(page.status, /^loaded · /, `${name}: ${page.status}`);
      assert.equal(page.isError, null, `${name} opened`);
      assert.match(page.log, pattern, `${name}: every worker the page started answered`);
      assert.equal(page.readError, null, `${name}: the driver reads the page afterwards`);
      // Every worker the page's session was told of was resumed, whatever it was, and then let go.
      assert.equal(
        page.detaches,
        page.resumes - page.frames,
        `${name}: ${page.resumes} resumes, ${page.frames} frames kept, ${page.detaches} detaches`,
      );
    }
    // Every detach was accepted, not only sent: a worker of a frame of another site is announced to that frame's session, and the
    // page's own session answers "No session with given id" for it (the worker would stay attached).
    for (const name of ["dedicated", "serviceWorker", "shared", "all", "crossSite"]) {
      assert.deepEqual(r[name].detachesRejected, [], `${name}: a detach was refused`);
      assert.equal(
        r[name].detachesAccepted,
        r[name].detaches,
        `${name}: every detach was accepted`,
      );
    }
    assert.ok(
      r.crossSite.detachesOnAFrame >= 1,
      "the dedicated worker of the frame of another site was let go on the frame's session",
    );
    for (const name of ["dedicated", "serviceWorker", "all"])
      assert.ok(r[name].resumes >= 1, `${name}: the worker was resumed`);
    assert.equal(r.crossSite.frames, 1, "the frame of another site is kept");
    // A user's tab on the same site (one partition) keeps its service worker answering while an agent's tab opens the page.
    const user = r.userTab;
    t.diagnostic(`user tab: ${user.pings} pings, slowest ${user.slowestPingMs} ms`);
    assert.equal(user.userReady, true, "the user's page has its service worker");
    assert.match(user.agentLog, /^dedicated=pong;shared=pong;sw=pong$/);
    assert.ok(user.pings >= 10, `${user.pings} pings`);
    assert.deepEqual(user.badPings, [], "the service worker answered every time");
    // A worker that was paused does not answer at all (the ping gives up at 5 s, and is a bad ping above); a busy machine only slows it.
    assert.ok(user.slowestPingMs < 4_000, `slowest ${user.slowestPingMs} ms`);
    assert.equal(user.after, "pong from sw", "and answers after the agent's tab is gone");
  },
);
