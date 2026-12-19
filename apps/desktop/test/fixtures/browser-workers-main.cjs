// Runs under the real Electron, started by browser-workers-electron.test.mjs. The agent driver opens pages that start workers (a
// dedicated worker, a shared worker, a service worker, and the same in a frame of another site) through the real browser manager and
// the real CDP session: the page must keep its workers, and the app must live. (Electron 45.5 crashed, SIGSEGV, on a detach sent while
// a dedicated or a service worker was being announced.) It prints one RESULT line.
//
// Never takes the keyboard or shows a window: every window is a background window (electron-background.cjs) and the app is never
// activated. The pages (browser-site/workers.html and friends) hold no select list, file input or anything that prints.
const { app } = require("electron");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();

const want = (name) => !process.env.JAI_ONLY || process.env.JAI_ONLY.split(",").includes(name);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let current = "";
const T0 = Date.now();
app.whenReady().then(async () => {
  const result = { readyMs: Date.now() - T0 };
  const site = await startSite();
  try {
    const h = createHarness({
      electron: require("electron"),
      site,
      browser: require("./browser.cjs"),
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
    });
    /** Polls an expression of a document (the page's, or a frame's by name) until it satisfies `done`, or 6 s. */
    const poll = async (tab, expression, done, frame) => {
      const contents = tab.port.contents();
      const target = frame
        ? contents.mainFrame.framesInSubtree.find((f) => f.name === frame)
        : contents.mainFrame;
      let value = null;
      for (let i = 0; i < 120; i++) {
        value = await target.executeJavaScript(expression).catch((error) => String(error));
        if (done(value)) break;
        await wait(50);
      }
      return value;
    };
    const LOG = `document.getElementById("log")?.textContent ?? null`;
    /** One page of workers: opened, then what its log says once every worker it started has answered. */
    const scenario = async (name, page, until, frame) => {
      if (!want(name)) return;
      current = page;
      const tab = h.fresh();
      const before = h.commands.length;
      const opened = await tab.call().open({ url: `${site.origin}/${page}` });
      const log = await poll(tab, LOG, (v) => typeof v === "string" && until.test(v), frame);
      // The driver still reads the page after its workers were let go.
      const again = await tab.call().read({});
      // Each worker the page's session was told of is resumed, and then let go.
      const sent = h.commands.slice(before);
      const count = (method) => sent.filter((c) => c.method === method).length;
      result[name] = {
        resumes: count("Runtime.runIfWaitingForDebugger"),
        // The frames of another site, which are kept (a session of their own is set up for each).
        frames: sent.filter((c) => c.method === "Page.setInterceptFileChooserDialog" && c.sessionId)
          .length,
        detaches: count("Target.detachFromTarget"),
        // Each detach was accepted (not only sent), and which session it went on: a worker of a frame of another site is the frame's.
        detachesRejected: sent
          .filter((c) => c.method === "Target.detachFromTarget" && c.rejected)
          .map((c) => c.rejected),
        detachesOnAFrame: sent.filter(
          (c) => c.method === "Target.detachFromTarget" && c.sessionId !== undefined,
        ).length,
        detachesAccepted: sent.filter((c) => c.method === "Target.detachFromTarget" && c.accepted)
          .length,
        status: opened.status,
        isError: opened.isError ?? null,
        log,
        readError: again.isError ?? null,
      };
      tab.release();
    };

    await scenario("dedicated", "workers.html?only=dedicated", /dedicated=pong/);
    await scenario("serviceWorker", "workers.html?only=sw", /sw=pong/);
    await scenario("shared", "workers.html?only=shared", /shared=pong/);
    await scenario("all", "workers.html", /dedicated=pong;shared=pong;sw=pong/);
    await scenario("crossSite", "oopif-workers.html", /dedicated=pong;shared=pong;sw=pong/, "w");

    // A service worker in a user's tab (the same partition) keeps answering while an agent's tab opens the same site, with the worker
    // running: the agent's session is told of the worker (paused if it was started for it) and resumes it at once.
    if (want("userTab")) {
      current = "userTab";
      const user = h.viewHost.createView("persist:jai-browser", "window");
      const contents = user.webContents;
      await contents.loadURL(`${site.origin}/workers.html?only=sw`);
      const ready = async () => {
        for (let i = 0; i < 120; i++) {
          const log = await contents.executeJavaScript(LOG).catch(() => null);
          if (/sw=pong/.test(log ?? "")) return true;
          await wait(50);
        }
        return false;
      };
      const r = { userReady: await ready() };
      const pings = [];
      let stop = false;
      const ping = () =>
        Promise.race([
          contents
            .executeJavaScript("pingServiceWorker()")
            .catch((error) => "error " + error.message),
          wait(5000).then(() => "TIMEOUT"),
        ]);
      const pinger = (async () => {
        while (!stop) {
          const at = Date.now();
          const value = await ping();
          pings.push({ ms: Date.now() - at, value });
          await wait(30);
        }
      })();
      await wait(200);
      const tab = h.fresh();
      const opened = await tab.call().open({ url: `${site.origin}/workers.html` });
      r.agentLog = await poll(tab, LOG, (v) =>
        /^dedicated=pong;shared=pong;sw=pong$/.test(v ?? ""),
      );
      r.agentStatus = opened.status;
      tab.release();
      await wait(300);
      stop = true;
      await pinger;
      r.pings = pings.length;
      r.badPings = pings.filter((p) => p.value !== "pong from sw").map((p) => p.value);
      r.slowestPingMs = Math.max(...pings.map((p) => p.ms));
      r.after = await ping();
      h.viewHost.removeView(user);
      contents.close();
      result.userTab = r;
    }

    result.commandsTotal = h.commands.length;
    result.runtimeEnable = h.commands.some((c) => c.method === "Runtime.enable");
    result.nativeDialogs = h.nativeDialogs.length;
  } catch (error) {
    result.error = `while on ${current}: ` + String((error && error.stack) || error);
  }
  site.close();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
