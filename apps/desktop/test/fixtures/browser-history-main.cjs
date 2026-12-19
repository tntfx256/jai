// Runs under the real Electron, started by browser-history-electron.test.mjs. The address list against real web views: the real manager
// (bundled from src/browser.ts) tells the real list (src/browser-history.ts, over a real file in the temporary user-data folder) of what a
// real page committed, and the fixture reads back what the list kept. Pages come from a local server on 127.0.0.1; one more listener has
// a certificate nobody signed, reached by a name that is not on this Mac (badcert.test), since one on this Mac is accepted. It prints one RESULT line.
//
// Never touches the app's own partition or any real data: the session is a partition made for this run, and the file is in the temporary
// user-data folder the test makes and deletes. Never takes the keyboard or shows a window (electron-background.cjs): the one window is a
// background window that is never shown.
const { app, WebContentsView, session } = require("electron");
const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { createBrowserManager, viewWebPreferences } = require("./browser.cjs");
const { ownedTabs } = require(path.join(process.env.JAI_FIXTURES, "owned-tabs.cjs"));
const { createBrowserHistory } = require("./history.cjs");
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await wait(25);
  }
}

// A name that is not on this Mac but reaches the test's own server: where a bad certificate is still refused.
app.commandLine.appendSwitch("host-resolver-rules", "MAP badcert.test 127.0.0.1");
background.background();
app
  .whenReady()
  .then(async () => {
    const result = {};
    const hits = [];
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://x");
      hits.push(url.pathname);
      const html = (title, body = "<p>page</p>", status = 200) => {
        res.statusCode = status;
        res.setHeader("content-type", "text/html");
        res.end(`<!doctype html><title>${title}</title>${body}`);
      };
      if (url.pathname === "/ok") return html("Ok page");
      if (url.pathname === "/notitle") return html("", "<p>no title at all</p>");
      if (url.pathname === "/late")
        return html(
          "First",
          "<script>setTimeout(() => (document.title = 'Later title'), 300)</script>",
        );
      if (url.pathname === "/missing") return html("Not here", "<p>gone</p>", 404);
      if (url.pathname === "/boom") return html("Broken", "<p>oops</p>", 500);
      if (url.pathname === "/redir1") {
        res.statusCode = 302;
        res.setHeader("location", "/redir2");
        return res.end();
      }
      if (url.pathname === "/redir2") {
        res.statusCode = 302;
        res.setHeader("location", "/final?from=redirect");
        return res.end();
      }
      if (url.pathname === "/final") return html("Final page");
      if (url.pathname === "/down") return req.socket.destroy();
      if (url.pathname === "/secret") return html("Secret page");
      if (url.pathname === "/frag") return html("Fragment page");
      if (url.pathname === "/again")
        return html("Again", "<button onclick='location.reload()'>reload</button>");
      return html("Other");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const userData = app.getPath("userData");
    const file = path.join(userData, "browser-history.json");
    const partition = `persist:jai-history-e2e-${process.pid}`;
    const history = createBrowserHistory({
      fs: {
        readFile: (name) => fsp.readFile(name, "utf8"),
        writeFile: fsp.writeFile,
        rename: fsp.rename,
        rm: fsp.rm,
      },
      file,
      partition,
      onError: (code) => (result.fileError = code),
    });
    const window = background.backgroundWindow({ width: 900, height: 700 });
    const by = ownedTabs();
    const real = createBrowserManager({
      partition,
      getSession: (name) => session.fromPartition(name),
      createView: (name) => {
        const view = new WebContentsView({ webPreferences: viewWebPreferences(name) });
        window.contentView.addChildView(view);
        return view;
      },
      removeView: (view) => window.contentView.removeChildView(view),
      zoomFactor: () => window.webContents.getZoomFactor(),
      emit: () => {},
      background: () => "#ffffff",
      placeView: () => {},
      // What main.ts gives it: the two calls that tell, and no way to read.
      history: {
        visit: (url, title) => history.visit(url, title),
        retitle: (url, title) => history.retitle(url, title),
      },
    });
    const manager = by.owned(real);
    app.on(
      "certificate-error",
      (event, contents, url, _error, _certificate, callback, isMainFrame) => {
        manager.answerCertificateError(event, contents, url, isMainFrame, callback);
      },
    );
    const state = () => manager.state("a");
    /** Opens an address in the tab and waits for it to finish loading as `url` (or for a page that did not load). */
    async function go(url, { to = url, failed = false } = {}) {
      manager.openUrl("a", url);
      await until(() => {
        const s = state();
        if (!s) return null;
        if (failed) return ["failed", "offline", "certificate"].includes(s.page) ? s : null;
        return s.url === to && !s.loading && s.page === "page" ? s : null;
      }, "loading " + url);
      // A last moment for what the manager tells the list after the page settles.
      await wait(80);
    }
    const rows = async (query) =>
      (await history.search(query)).map((row) => ({ url: row.url, title: row.title }));

    await go(base + "/ok");
    await go(base + "/notitle");
    await go(base + "/late");
    // The page sets its title 300 ms after it loads: waited for, not slept for, since a machine that is busy takes longer.
    const lateTitle = async () => (await history.search("late"))[0]?.title;
    for (const end = Date.now() + 15000; Date.now() < end && (await lateTitle()) !== "Later title";)
      await wait(50);
    await go(base + "/missing");
    await go(base + "/boom");
    await go(base + "/redir1", { to: base + "/final?from=redirect" });
    await go(base + "/down", { failed: true });
    result.cert = false;
    if (process.env.JAI_TEST_CERT) {
      const { key, cert } = JSON.parse(fs.readFileSync(process.env.JAI_TEST_CERT, "utf8"));
      const secure = https
        .createServer({ key, cert }, (req, res) => res.end("secret"))
        .listen(0, "127.0.0.1");
      await new Promise((resolve) => secure.once("listening", resolve));
      await go(`https://badcert.test:${secure.address().port}/`, { failed: true });
      result.cert = true;
      secure.close();
    }
    await go(base + "/secret?q=ferry&token=SENTINEL_TOKEN_VALUE");
    await go(base + "/frag?x=1#SENTINEL_FRAGMENT");
    await go(base + "/again");
    // Reloaded three ways: the pane's, the menu bar's (the same call), and the page's own. Each would be one visit more if it were counted:
    // the entry's count in the file says it was not.
    manager.reload("a");
    await wait(600);
    manager.reload("a");
    await wait(600);
    await manager.viewOf("a").webContents.executeJavaScript("location.reload()");
    await wait(800);

    await history.flush();
    const stat = fs.statSync(file);
    const text = fs.readFileSync(file, "utf8");
    const body = JSON.parse(text);
    const mine = body.partitions[partition];
    result.file = {
      mode: (stat.mode & 0o777).toString(8),
      version: body.version,
      partitions: Object.keys(body.partitions),
      entries: Object.fromEntries(
        Object.entries(mine).map(([url, entry]) => [url.replace(base, ""), entry]),
      ),
      leftovers: fs.readdirSync(userData).filter((name) => name.endsWith(".tmp")),
      secret: /SENTINEL/.test(text),
    };
    result.found = (await rows("ok")).map((row) => row.url.replace(base, ""));
    result.hits = hits;
    console.log("RESULT " + JSON.stringify(result));
    manager.dispose();
    server.close();
    app.quit();
  })
  .catch((error) => {
    console.log("RESULT " + JSON.stringify({ error: String((error && error.stack) || error) }));
    app.exit(1);
  });
