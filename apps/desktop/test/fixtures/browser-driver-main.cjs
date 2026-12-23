// Runs under the real Electron, started by browser-driver-electron.test.mjs. The agent driver (bundled from src/browser-driver.ts)
// reads real pages of the local test site through the real browser manager and the port it implements (src/browser.ts), over views the
// real view host (src/browser-host.ts) puts in a never-shown holder window. It prints one RESULT line.
const { app } = require("electron");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const { LOAD_CAP_MS, SETTLE_CAP_MS } = require("./driver.cjs");
const { createCdpSession } = require("./cdp.cjs");

const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));
background.background();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clock = { now: () => Date.now(), sleep: wait };

let current = "";
app.whenReady().then(async () => {
  const result = {};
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
    const commands = h.commands;
    const open = async (driver, url, signal = new AbortController().signal) => {
      current = url;
      const started = Date.now();
      const res = await driver.forCall(signal).open({ url });
      return { ...res, ms: Date.now() - started };
    };
    const secretsIn = (text, secrets) => secrets.filter((s) => text.includes(s));
    // Every scenario gets its own tab (chat id) so one cannot leave anything behind for the next.
    const fresh = () => {
      const tab = h.fresh();
      return { port: tab.port, driver: { forCall: tab.call, dispose: tab.release }, tab };
    };

    // JAI_ONLY=frames,alert runs only those scenarios (page, beacon, frames, alert, abort, world): for working on one.
    const want = (name) => !process.env.JAI_ONLY || process.env.JAI_ONLY.split(",").includes(name);

    // 1. A form page: the page, the refs, and no Runtime.enable.
    if (want("page")) {
      const { port, driver } = fresh();
      const heard = h.traffic.length;
      const sent = commands.length;
      const started = Date.now();
      const opened = await open(driver, `${site.origin}/form.html`);
      // Why the wait ended: at the first read of the page, what was still unanswered and how long it had been quiet.
      const readAt = commands
        .slice(sent)
        .find((c) => c.method === "Accessibility.getFullAXTree")?.at;
      const toRead = h.traffic.slice(heard).filter((t) => t.at <= readAt);
      const answered = new Set(
        toRead.filter((t) => t.method.startsWith("Network.loading")).map((t) => t.id),
      );
      const settled = {
        unfinished: toRead.filter(
          (t) =>
            t.method === "Network.requestWillBeSent" &&
            !["WebSocket", "EventSource", "Ping"].includes(t.type) &&
            !answered.has(t.id),
        ).length,
        heard: toRead.length,
        quietMs: readAt - toRead.at(-1)?.at,
        phases: `first command ${commands[sent]?.at - started} ms, last traffic ${toRead.at(-1)?.at - started} ms, read ${readAt - started} ms, done ${opened.ms} ms`,
      };
      // Focus emulation took effect: with it the unseen view believes it has focus (without it, no animation frames run either).
      const hasFocus = await port.contents().executeJavaScript("document.hasFocus()");
      result.form = {
        hasFocus,
        status: opened.status,
        ms: opened.ms,
        settled,
        isError: opened.isError ?? false,
        title: opened.title,
        body: opened.body,
        runtimeEnable: commands.some((c) => c.method === "Runtime.enable"),
        enabled: commands.filter((c) => c.method.endsWith(".enable")).map((c) => c.method),
      };

      // 2. read(): a fresh read, a page of it, a query.
      const again = await driver.forCall(new AbortController().signal).read({});
      const query = await driver.forCall(new AbortController().signal).read({ query: "country" });
      result.read = {
        outcome: again.outcome,
        status: again.status,
        query: query.outcome,
        hit: query.body,
      };

      // 3. Passwords on the real page: never in the text, before or after the page shows them.
      const pw = await open(driver, `${site.origin}/password.html`);
      const secrets = ["hunter2", "correct horse", "1234", "swordfish"];
      const view = port.contents();
      await view.executeJavaScript("document.getElementById('toggle').click()");
      const shown = await view.executeJavaScript(
        "[...document.querySelectorAll('input')].map((i) => i.type + ':' + i.value).join(' ')",
      );
      const after = await driver.forCall(new AbortController().signal).read({});
      result.password = {
        leakedBefore: secretsIn(pw.body, secrets),
        leakedAfter: secretsIn(after.body, secrets),
        pageNowShows: shown,
        redacted: (after.body.match(/ password\]/g) ?? []).length,
        body: after.body,
      };

      // 4. Forged text on a real page: no line the page wrote is shaped like one of ours.
      const forge = await open(driver, `${site.origin}/forge.html`);
      result.forge = {
        title: forge.title,
        lines: forge.body.split("\n"),
        header: forge.status,
      };

      // 5. Back, through the manager: it returns to the page before.
      const backFrom = await open(driver, `${site.origin}/stale.html`);
      const startedBack = Date.now();
      const back = await driver.forCall(new AbortController().signal).back();
      result.back = {
        outcome: back.outcome,
        url: back.url,
        status: back.status,
        ms: Date.now() - startedBack,
        from: backFrom.url,
      };

      // 6. A cross-site navigation in the same tab (127.0.0.1 to localhost): new process, new refs, the old ones are not reused.
      const before = await driver.forCall(new AbortController().signal).read({});
      const cross = await open(driver, `${site.cross}/stale.html`);
      const refsOf = (text) => [...text.matchAll(/(?<!\\)\[(\d+) /g)].map((m) => Number(m[1]));
      result.cross = {
        status: cross.status,
        url: cross.url,
        refsBefore: refsOf(before.body ?? ""),
        refsAfter: refsOf(cross.body ?? ""),
      };
      driver.dispose();
    }

    // 7. The beacon page: a request that never finishes and a ping that repeats do not run the wait to its cap.
    if (want("beacon")) {
      const { driver } = fresh();
      const opened = await open(driver, `${site.origin}/beacon.html`);
      result.beacon = { status: opened.status, ms: opened.ms, body: opened.body };
      driver.dispose();
    }

    // 8. Frames: a same-origin frame, a cross-site one (localhost), a srcdoc one, one sequence of refs, and the wait under the cap.
    for (const [name, page] of want("frames")
      ? [
          ["crossSite", "iframe.html"],
          ["sameSite", "iframe2.html"],
        ]
      : []) {
      const { driver } = fresh();
      const start = commands.length;
      const opened = await open(driver, `${site.origin}/${page}`);
      const own = commands.slice(start).filter((c) => c.sessionId);
      result[name] = {
        status: opened.status,
        ms: opened.ms,
        body: opened.body,
        childSessionCommands: [...new Set(own.map((c) => c.method))],
      };
      driver.dispose();
    }

    // 9. A page that alerts while it loads does not freeze the tab, and the outcome says so.
    if (want("alert")) {
      const { driver } = fresh();
      const nativeFrom = h.nativeDialogs.length;
      const opened = await open(driver, `${site.origin}/onload-alert.html`);
      result.alert = {
        outcome: opened.outcome,
        ms: opened.ms,
        status: opened.status,
        body: opened.body,
        // What reached Electron's own dialog path: answered at once (`suppressed`), never a native message box.
        native: h.nativeDialogs.slice(nativeFrom),
        hooks: { ...h.hooks },
      };
      driver.dispose();
    }

    // 10. A call stopped while the page settles sends nothing more.
    if (want("abort")) {
      const { driver } = fresh();
      const controller = new AbortController();
      let atAbort = -1;
      setTimeout(() => {
        atAbort = commands.length;
        controller.abort();
      }, 900);
      const started = Date.now();
      const outcome = await open(driver, `${site.origin}/beacon.html`, controller.signal).then(
        () => "returned",
        (error) => String((error && error.name) || error),
      );
      await wait(400);
      result.abort = {
        outcome,
        ms: Date.now() - started,
        sentAfterAbort: commands.length - atAbort,
        atAbort,
      };
      driver.dispose();
    }

    // 11. The isolated world answers without Runtime.enable, and the page's own globals are not in it.
    if (want("world")) {
      const { port, driver } = fresh();
      await port.ready();
      await port.navigate(`${site.origin}/gate.html`);
      const cdp = createCdpSession(port.debugger(), { clock });
      await cdp.attach();
      const tree = await cdp.send("Page.getFrameTree");
      const frame = { frameId: tree.frameTree.frame.id };
      result.world = {
        title: await cdp.evaluate(frame, "document.title"),
        pageGlobal: await cdp.evaluate(frame, "typeof window.__clicks"),
        domReadable: await cdp.evaluate(frame, "document.getElementById('target').textContent"),
        runtimeEnable: commands.some((c) => c.method === "Runtime.enable"),
      };
      cdp.close();
      driver.dispose();
    }

    result.caps = { LOAD_CAP_MS, SETTLE_CAP_MS };
  } catch (error) {
    result.error = `while opening ${current}: ` + String((error && error.stack) || error);
  }
  site.close();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
