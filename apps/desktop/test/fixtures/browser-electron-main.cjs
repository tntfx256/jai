// Runs under the real Electron, started by browser-electron.test.mjs. It drives the real browser manager (bundled from src/browser.ts)
// against real web views and a local server, and prints one RESULT line of what happened.
const { app, BrowserWindow, WebContentsView, session } = require("electron");
const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const path = require("node:path");
const { createBrowserManager, viewWebPreferences } = require("./browser.cjs");
const { ownedTabs } = require(path.join(process.env.JAI_FIXTURES, "owned-tabs.cjs"));
const { createExists, createStat, createXattr } = require("./downloads.cjs");
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));

// A one-page PDF, written out by hand.
const tinyPdf = Buffer.from(
  "%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length 44>>stream\nBT /F1 24 Tf 20 40 Td (Hello PDF) Tj ET\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R/Size 6>>\n%%EOF\n",
);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await wait(25);
  }
}
const probe = `<!doctype html><title>probing</title><script>
const verdict = (make, ms = 1500) => Promise.race([new Promise(done => { try { Promise.resolve(make()).then(() => done('granted'), () => done('denied')) } catch (e) { done('denied') } }), new Promise(done => setTimeout(() => done('timeout'), ms))])
;(async () => {
  const out = { require: typeof require, process: typeof process, jai: typeof window.jai, electron: typeof window.electron }
  out.notification = await Promise.race([Promise.resolve().then(() => Notification.requestPermission()).catch(() => 'error'), new Promise(done => setTimeout(() => done('timeout'), 1500))])
  out.geolocation = await verdict(() => new Promise((ok, no) => navigator.geolocation.getCurrentPosition(ok, no)))
  out.camera = await verdict(() => navigator.mediaDevices.getUserMedia({ video: true }))
  out.screen = await verdict(() => navigator.mediaDevices.getDisplayMedia({ video: true }))
  out.clipboard = await verdict(() => navigator.clipboard.readText())
  document.title = 'probe:' + JSON.stringify(out)
})().catch(e => { document.title = 'probe:' + JSON.stringify({ failed: String(e) }) })
</script>`;

// A background process: no Dock icon, never activated (a test run must not take the keyboard), and any window that is shown ends the run.
// A name that is not on this Mac but reaches the test's own server: where a bad certificate is still refused.
app.commandLine.appendSwitch("host-resolver-rules", "MAP badcert.test 127.0.0.1");
background.background();
app
  .whenReady()
  .then(async () => {
    const result = {};
    let dropAddress = null;
    let noContentAddress = null;
    const server = http.createServer((req, res) => {
      const html = (body) => {
        res.setHeader("content-type", "text/html");
        res.end(body);
      };
      if (req.url === "/") {
        res.setHeader("set-cookie", "jai_test=one; Max-Age=3600; Path=/");
        return html("<!doctype html><title>home</title><h1>home</h1>");
      }
      if (req.url === "/cookies")
        return html(
          "<!doctype html><title>cookies</title><body>" +
            JSON.stringify(req.headers.cookie ?? "") +
            "</body>",
        );
      // A page from a site that is not on this Mac (badcert.test) that asks a server on this Mac with an unsigned certificate for data.
      if (req.url.startsWith("/reach?")) {
        const target = new URL(req.url, "http://x").searchParams.get("target");
        return html(
          `<!doctype html><title>reaching</title><script>fetch(${JSON.stringify(target)}, { mode: "no-cors" }).then(() => (document.title = "reach:ok"), () => (document.title = "reach:refused"))</script>`,
        );
      }
      if (req.url === "/download") {
        res.setHeader("content-disposition", 'attachment; filename="setup.bin"');
        res.setHeader("content-type", "application/octet-stream");
        return res.end("binary");
      }
      if (req.url === "/redir-file") {
        res.statusCode = 302;
        res.setHeader("location", "file:///etc/hosts");
        return res.end();
      }
      if (req.url === "/popup")
        return html('<!doctype html><title>opener</title><script>window.open("/popped")</script>');
      if (req.url === "/popped") return html("<!doctype html><title>popped</title>popped");
      if (req.url === "/blank")
        return html(
          '<!doctype html><title>blank</title><script>const w = window.open(""); try { w && w.document.write("x") } catch (e) {}</script>',
        );
      if (req.url === "/doc.pdf") {
        res.setHeader("content-type", "application/pdf");
        return res.end(tinyPdf);
      }
      // The one address the lifecycle scenario makes fail (an empty answer) when it asks: a reload that does not work.
      if (dropAddress !== null && req.url === dropAddress) return req.socket.destroy();
      // The address the scenario makes answer with nothing (204): a navigation that ends without committing a page.
      if (noContentAddress !== null && req.url === noContentAddress) {
        res.statusCode = 204;
        return res.end();
      }
      if (req.url.startsWith("/probe")) return html(probe);
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const downloadsFolder = process.env.JAI_TEST_DOWNLOADS;
    if (!downloadsFolder)
      throw new Error("JAI_TEST_DOWNLOADS is the folder this run saves downloads in");
    fs.mkdirSync(downloadsFolder, { recursive: true });
    const window = new BrowserWindow({ show: false, width: 900, height: 700 });
    const events = [];
    const views = [];
    const lifecycleChats = ["m1", "m2", "m3", "m4", "m5", "m6"];
    const trace = [];
    const by = ownedTabs();
    const real = createBrowserManager({
      partition: "persist:jai-browser",
      getSession: (name) => session.fromPartition(name),
      createView: (partition) => {
        const view = new WebContentsView({ webPreferences: viewWebPreferences(partition) });
        window.contentView.addChildView(view);
        views.push(view);
        // What the manager says of a reloaded page at each step of its load, read once every listener of the event has run (a microtask).
        for (const name of ["did-navigate", "dom-ready", "did-stop-loading", "did-fail-load"])
          view.webContents.on(name, () =>
            queueMicrotask(() => {
              const chat = lifecycleChats.find(
                (c) => manager.viewOf(c)?.webContents === view.webContents,
              );
              if (chat) trace.push([name, chat, state(chat)?.reviving === true]);
            }),
          );
        return view;
      },
      removeView: (view) => window.contentView.removeChildView(view),
      zoomFactor: () => window.webContents.getZoomFactor(),
      emit: (event) => {
        const said = by.event(event);
        if (said) events.push(said);
      },
      background: () => "#ffffff",
      // A folder of the test's own: a download in this run never goes anywhere else.
      downloads: {
        folder: downloadsFolder,
        exists: createExists(fs.lstatSync),
        stat: createStat(fs.lstatSync),
        ...createXattr(require("node:child_process").execFile),
        remove: (file) => fs.promises.rm(file, { force: true }),
      },
    });
    const manager = by.owned(real);
    // Each answer is kept, so the run shows which request was judged and how, and not only what the page ended up with.
    const certificateAnswers = [];
    app.on(
      "certificate-error",
      (event, contents, url, _error, _certificate, callback, isMainFrame) => {
        manager.answerCertificateError(event, contents, url, isMainFrame, (accept) => {
          certificateAnswers.push({
            path: new URL(url).host.split(":")[0] + new URL(url).pathname,
            isMainFrame,
            accept,
          });
          callback(accept);
        });
      },
    );
    const state = (chat) => manager.state(chat);
    const settled = (chat) =>
      until(() => {
        const s = state(chat);
        return s && s.page === "page" && s.url ? s : null;
      }, "page of " + chat);
    const title = (chat) => views[chat].webContents.getTitle();

    // 1. A page loads, its cookie lands in the browser's partition and in no other.
    manager.openUrl("a", base + "/");
    await settled("a");
    const mine = session.fromPartition("persist:jai-browser");
    await until(async () => true, "x", 1);
    result.cookieInBrowserPartition = (await mine.cookies.get({})).some(
      (cookie) => cookie.name === "jai_test",
    );
    result.cookieInOtherPartition = (
      await session.fromPartition("persist:someone-else").cookies.get({})
    ).some((cookie) => cookie.name === "jai_test");
    result.cookieInDefaultSession = (await session.defaultSession.cookies.get({})).some(
      (cookie) => cookie.name === "jai_test",
    );
    // The cookie is sent back by the browser's partition, and not by a view in another one.
    manager.openUrl("a", base + "/cookies");
    await until(
      () => title(0) === "cookies" && views[0].webContents.getURL().endsWith("/cookies"),
      "cookies page",
    );
    result.cookieSentByBrowser = await views[0].webContents.executeJavaScript(
      "document.body.textContent",
    );
    const other = new WebContentsView({
      webPreferences: { partition: "persist:someone-else", sandbox: true },
    });
    window.contentView.addChildView(other);
    await other.webContents.loadURL(base + "/cookies");
    result.cookieSentByOther = await other.webContents.executeJavaScript(
      "document.body.textContent",
    );
    result.partitionOfView = views[0].webContents.session === mine;

    // 2. What a page can reach, and what it can ask for.
    // The probe page asks for everything in turn. A hidden window under load now and then stalls its renderer, so the page is asked again once if it has not answered.
    const probed = () => title(0).startsWith("probe:");
    manager.openUrl("a", base + "/probe");
    try {
      await until(probed, "probe", 15000);
    } catch {
      manager.openUrl("a", base + "/probe?again");
      await until(
        probed,
        "probe, second try " + views[0].webContents.getURL() + " | " + title(0),
        30000,
      );
    }
    result.probe = JSON.parse(title(0).slice(6));

    // 3. A download is saved to the folder, and the page stays as it was.
    const before = events.length;
    manager.openUrl("a", base + "/");
    await settled("a");
    views[0].webContents.executeJavaScript(`location.href = ${JSON.stringify(base + "/download")}`);
    await until(
      () => events.slice(before).some((event) => event.type === "notice" && event.kind === "saved"),
      "download notice",
    );
    result.downloadNotice = events.slice(before).find((event) => event.kind === "saved").text;
    result.downloadedFile = fs.readFileSync(path.join(downloadsFolder, "setup.bin"), "utf8");
    await until(() => !state("a").loading, "the page to stop loading");
    result.stillOnPage = state("a").page;
    result.urlAfterDownload = state("a").url;

    // 4. A redirect to a file: address is refused; the page stays.
    manager.openUrl("a", base + "/");
    await settled("a");
    const beforeRedirect = events.length;
    views[0].webContents.executeJavaScript(
      `location.href = ${JSON.stringify(base + "/redir-file")}`,
    );
    // Chromium itself refuses a redirect to a file: address (an unsafe redirect) before the app's own check sees it; either way nothing is loaded.
    await until(
      () =>
        events
          .slice(beforeRedirect)
          .some((event) => event.type === "notice" && event.kind === "blocked") ||
        state("a").page === "failed",
      "a refused redirect",
    );
    await wait(300);
    result.afterRedirect = {
      url: views[0].webContents.getURL(),
      page: state("a").page,
      notice: events.slice(beforeRedirect).some((event) => event.kind === "blocked"),
      stateUrl: state("a").url,
    };

    // 5. A pop-up the page opens on its own is held (Open It): the page stays, and no second window or view exists.
    manager.openUrl("a", base + "/popup");
    await until(() => events.some((event) => event.kind === "popup-held"), "popup held");
    await new Promise((resolve) => setTimeout(resolve, 300));
    result.popup = {
      url: views[0].webContents.getURL(),
      windows: BrowserWindow.getAllWindows().length,
      views: manager.liveViews(),
      notice: events.some((event) => event.kind === "popup-held"),
    };
    const beforeBlank = events.length;
    manager.openUrl("a", base + "/blank");
    await until(
      () => events.slice(beforeBlank).some((event) => event.kind === "popup"),
      "blank window notice",
    );
    result.blankWindow = {
      windows: BrowserWindow.getAllWindows().length,
      url: views[0].webContents.getURL(),
    };

    // 6. An address that is not a web address.
    result.fileAddress = manager.go("a", "file:///etc/hosts");
    result.fileState = { page: state("a").page, scheme: state("a").scheme };
    manager.dismiss("a");

    // 7. A certificate no one signed: a page on this Mac opens with no question, and so do its own parts; any other address is the
    // certificate page, with no way past; and a page elsewhere does not reach the server on this Mac through it.
    if (process.env.JAI_TEST_CERT) {
      const { key, cert } = JSON.parse(fs.readFileSync(process.env.JAI_TEST_CERT, "utf8"));
      const secure = https
        .createServer({ key, cert }, (req, res) => {
          if (req.url === "/data") return res.end("data");
          res.setHeader("content-type", "text/html");
          res.end(
            "<!doctype html><title>Local secret</title><p>secret</p><script>fetch('/data').then(r => r.text()).then(t => (document.title = 'Local secret, ' + t), () => (document.title = 'Local secret, no data'))</script>",
          );
        })
        .listen(0, "127.0.0.1");
      await new Promise((resolve) => secure.once("listening", resolve));
      const port = secure.address().port;
      // First a page elsewhere, before anything on this Mac was accepted, so no remembered answer can stand in for the rule.
      manager.openUrl(
        "b",
        `http://badcert.test:${server.address().port}/reach?target=${encodeURIComponent(`https://127.0.0.1:${port}/data`)}`,
      );
      const reached = await until(() => {
        const s = state("b");
        return s && s.title.startsWith("reach:") ? s : null;
      }, "the reach probe");
      result.remoteReach = reached.title;
      manager.openUrl("b", `https://127.0.0.1:${port}/`);
      const local = await until(() => {
        const s = state("b");
        if (s && s.page === "certificate") return s;
        return s && s.page === "page" && !s.loading && s.title.startsWith("Local secret, ")
          ? s
          : null;
      }, "local page");
      result.localCertificate = { page: local.page, security: local.security, title: local.title };
      // Again, now that a page on this Mac was accepted: Chromium remembers that answer for the host, and must not lend it to a page elsewhere.
      manager.openUrl(
        "b",
        `http://badcert.test:${server.address().port}/reach?target=${encodeURIComponent(`https://127.0.0.1:${port}/data`)}&again`,
      );
      result.remoteReachAfter = (
        await until(() => {
          const s = state("b");
          return s && s.title.startsWith("reach:") && s.url.endsWith("again") ? s : null;
        }, "the second reach probe")
      ).title;
      manager.openUrl("b", `https://badcert.test:${port}/`);
      const failed = await until(() => {
        const s = state("b");
        return s && s.page === "certificate" ? s : null;
      }, "certificate state");
      result.certificate = { page: failed.page, security: failed.security };
      result.certificateAnswers = certificateAnswers;
      secure.close();
    }

    // 7b. A PDF shows in Chromium's viewer, which is a frame of the page; the rule that refuses other schemes in frames lets that one through.
    const beforePdf = events.length;
    manager.openUrl("b", base + "/doc.pdf");
    const viewerUrl = () =>
      views[views.length - 1].webContents.mainFrame.framesInSubtree
        .map((frame) => frame.url)
        .find((url) => url.startsWith("chrome-extension://"));
    try {
      await until(viewerUrl, "the PDF viewer frame", 15000);
    } catch {
      /* reported below */
    }
    await until(() => state("b").page === "page", "the PDF page to settle", 10000).catch(() => {});
    result.pdf = {
      viewer: viewerUrl() ?? null,
      blocked: events
        .slice(beforePdf)
        .filter((event) => event.type === "notice" && event.kind === "blocked").length,
      page: state("b").page,
    };

    // 8. A tab closes completely.
    manager.close("a");
    manager.close("b");
    result.afterClose = { state: state("a"), live: manager.liveViews() };
    // 9. The lifecycle of the views: a page given up to the cap keeps its address and the last still taken of it, a reload behind a held
    // view loads while the view is hidden, and the processes the memory sweep asks about are in Electron's metrics.
    const { processBytes } = require("./host.cjs");
    const rect = { x: 0, y: 0, width: 400, height: 300 };
    manager.openUrl("m1", base + "/?m1");
    await settled("m1");
    manager.setViewport({ chatId: "m1", rect, visible: true, still: false });
    // A window that is never shown may not paint: the capture is whatever Electron gives, and must survive the page being closed.
    const liveStill = await manager.still("m1");
    // The four after it are shown later, so `m1` is the page shown longest ago when the sixth comes.
    const others = ["m2", "m3", "m4", "m5", "m6"];
    for (const chat of others.slice(0, 4)) {
      manager.openUrl(chat, base + "/?" + chat);
      await settled(chat);
      manager.setViewport({ chatId: chat, rect, visible: true, still: false });
    }
    manager.hideViews();
    manager.openUrl("m6", base + "/?m6");
    await until(
      () =>
        others.every((chat) => {
          const s = state(chat);
          return s && s.page === "page" && s.url;
        }),
      "the pages that fill the cap",
    );
    const closed = state("m1");
    const pids = others.map((chat) => manager.viewOf(chat).webContents.getOSProcessId());
    result.lifecycle = {
      capped: {
        live: manager.liveViews(),
        evicted: closed.evicted,
        page: closed.page,
        url: closed.url,
        noView: manager.viewOf("m1") === null,
      },
      stillKept: (await manager.still("m1")) === liveStill,
      stillTaken: typeof liveStill,
      pids: pids.every((pid) => Number.isInteger(pid) && pid > 0),
      bytes: processBytes(app.getAppMetrics(), pids) > 0,
    };
    // Reload while the pane holds the view back (viewport `still: true`): the page loads hidden, and is shown when the hold is let go.
    manager.setViewport({ chatId: "m1", rect, visible: true, still: true });
    const reloadAt = trace.length;
    manager.reload("m1");
    const reloaded = await until(() => {
      const s = state("m1");
      return s && s.page === "page" && s.url ? s : null;
    }, "m1 to load behind the held view");
    const held = manager.viewOf("m1");
    result.lifecycle.reload = {
      evicted: reloaded.evicted,
      url: reloaded.url,
      visibleWhileHeld: held.getVisible(),
    };
    manager.setViewport({ chatId: "m1", rect, visible: true, still: false });
    result.lifecycle.reload.visibleAfter = held.getVisible();
    result.lifecycle.reload.reviving = reloaded.reviving === true;
    // What the manager said, in order, of m1's load: the page commits at its own address, its document is ready, and only then does the load end.
    result.lifecycle.reload.trace = trace
      .slice(reloadAt)
      .filter(([, chat]) => chat === "m1")
      .map(([name, , reviving]) => [name, reviving]);
    // 10. A page closed to save memory, reloaded and stopped at once (before the view need say it is loading), and reloaded to a failure.
    const closedChat = lifecycleChats.find((chat) => state(chat)?.evicted);
    const closedAddress = state(closedChat).url;
    manager.setViewport({ chatId: closedChat, rect, visible: true, still: true });
    manager.reload(closedChat);
    const young = manager.viewOf(closedChat).webContents;
    result.lifecycle.stopped = {
      loadingAfterReload: young.isLoading(),
      revivingAfterReload: state(closedChat).reviving === true,
    };
    manager.stop(closedChat);
    const afterStop = state(closedChat);
    result.lifecycle.stopped.after = {
      evicted: afterStop.evicted === true,
      reviving: afterStop.reviving === true,
      sameAddress: afterStop.url === closedAddress,
      page: afterStop.page,
      noView: manager.viewOf(closedChat) === null,
    };
    // A reload that fails: the page stays the closed page that is being loaded again (its view hidden, Try Again), whatever the error
    // page does (it commits, its document is ready, its load ends).
    dropAddress = "/" + new URL(closedAddress).search;
    const traced = trace.length;
    manager.reload(closedChat);
    const failed = await until(() => {
      const s = state(closedChat);
      return s && s.page === "failed" ? s : null;
    }, "the reload of the closed page to fail");
    await until(
      () =>
        trace
          .slice(traced)
          .some(([name, chat]) => name === "did-stop-loading" && chat === closedChat),
      "the error page's load to end",
    );
    const afterFail = state(closedChat);
    result.lifecycle.failed = {
      page: failed.page,
      reviving: afterFail.reviving === true,
      evicted: afterFail.evicted === true,
      sameAddress: afterFail.url === closedAddress,
      hasView: manager.viewOf(closedChat) !== null,
      trace: trace
        .slice(traced)
        .filter(([, chat]) => chat === closedChat)
        .map(([name, , reviving]) => [name, reviving]),
    };
    // Try Again (the address answers now): the page loads, and is back.
    dropAddress = null;
    manager.reload(closedChat);
    const tried = await until(() => {
      const s = state(closedChat);
      return s && s.page === "page" && s.url ? s : null;
    }, "the closed page to load again");
    result.lifecycle.tryAgain = {
      reviving: tried.reviving === true,
      url: tried.url === closedAddress,
    };
    manager.setViewport({ chatId: closedChat, rect, visible: true, still: false });
    // A reload that ends before anything commits (the address now answers with nothing): the page goes back to what it was, with its address.
    const another = lifecycleChats.find((chat) => state(chat)?.evicted);
    const anotherAddress = state(another).url;
    noContentAddress = "/" + new URL(anotherAddress).search;
    manager.setViewport({ chatId: another, rect, visible: true, still: true });
    manager.reload(another);
    const aborted = await until(() => {
      const s = state(another);
      return s && s.evicted ? s : null;
    }, "the reload that commits nothing to put the page back");
    noContentAddress = null;
    result.lifecycle.aborted = {
      evicted: aborted.evicted === true,
      reviving: aborted.reviving === true,
      sameAddress: aborted.url === anotherAddress,
      page: aborted.page,
      noView: manager.viewOf(another) === null,
    };
    console.log("RESULT " + JSON.stringify(result));
    manager.dispose();
    server.close();
    app.quit();
  })
  .catch((error) => {
    console.log("RESULT " + JSON.stringify({ error: String((error && error.stack) || error) }));
    app.exit(1);
  });
