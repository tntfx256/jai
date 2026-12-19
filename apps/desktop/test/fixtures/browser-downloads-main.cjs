// Runs under the real Electron, started by browser-downloads-electron.test.mjs. The real browser manager (bundled from src/browser.ts)
// saves real downloads from a local server into a folder the test made (JAI_TEST_DOWNLOADS, never the person's Downloads), and prints one
// RESULT line of what Chromium did and what the manager said: the same name twice, two at the same moment, a name that tries to leave the
// folder, and a transfer that breaks half way.
//
// Never touches the app's own partition or any real data: the session is a partition made for this run, in the temporary user-data folder.
// Never takes the keyboard or shows a window (electron-background.cjs). A download that is not given a path makes Electron open a Save
// panel, which that guard cannot see: the manager sets the path in the same tick, and this run fails (never waits) when a notice does not come.
const { app, WebContentsView, BrowserWindow, session } = require("electron");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { execFile, execFileSync } = require("node:child_process");
const { createBrowserManager, viewWebPreferences } = require("./browser.cjs");
const { ownedTabs } = require(path.join(process.env.JAI_FIXTURES, "owned-tabs.cjs"));
const { createExists, createStat, createXattr } = require("./downloads.cjs");
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await wait(25);
  }
}
const PARTITION = "persist:jai-downloads-test";

background.background();
app
  .whenReady()
  .then(async () => {
    const folder = process.env.JAI_TEST_DOWNLOADS;
    if (!folder) throw new Error("JAI_TEST_DOWNLOADS is the folder this run saves downloads in");
    fs.mkdirSync(folder, { recursive: true });
    const result = {};
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://x");
      const file = (name, body, extra = {}) => {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": name,
          ...extra,
        });
        res.end(body);
      };
      if (url.pathname === "/") {
        res.setHeader("content-type", "text/html");
        return res.end("<!doctype html><title>home</title><h1>home</h1>");
      }
      if (url.pathname === "/first") return file('attachment; filename="report.txt"', "first");
      // A name that begins with a dash: it must be a file of the folder, and xattr must not read it as an option.
      if (url.pathname === "/dash") return file('attachment; filename="-dash.txt"', "dash");
      if (url.pathname === "/unmarkable") return file('attachment; filename="unmarkable.bin"', "x");
      // Bytes at once, the end later: the file is there, whole of nothing, for a second and a half. It is marked meanwhile.
      if (url.pathname === "/running") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="running.bin"',
          "content-length": "1200",
        });
        res.write(Buffer.alloc(600, 97));
        return setTimeout(() => res.end(Buffer.alloc(600, 98)), 2500);
      }
      if (url.pathname === "/second") return file('attachment; filename="report.txt"', "second");
      // A name that goes up out of the folder, in the two ways a header can say it.
      if (url.pathname === "/up") return file('attachment; filename="../../escaped.txt"', "up");
      if (url.pathname === "/up-star")
        return file("attachment; filename*=UTF-8''..%2F..%2Fescaped-star.txt", "up-star");
      // The answer starts at once and ends later, so two of them are in flight together.
      if (url.pathname === "/together") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="together.txt"',
          "content-length": "8",
        });
        res.flushHeaders();
        return setTimeout(() => res.end("together"), 700);
      }
      // A transfer that promises a megabyte, sends a little and hangs up.
      if (url.pathname === "/broken") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="broken.bin"',
          "content-length": "1000000",
        });
        res.write(Buffer.alloc(20000, 1));
        return setTimeout(() => res.socket.destroy(), 300);
      }
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    // A name that the run's command line maps to this machine (--host-resolver-rules): the address of a download is not a loopback one.
    const base = `http://${process.env.JAI_TEST_HOST || "127.0.0.1"}:${server.address().port}`;

    // What Chromium itself suggests as each file's name, read before the manager's own listener (registered next) does anything.
    const suggested = [];
    const states = [];
    session.fromPartition(PARTITION).on("will-download", (_event, item) => {
      const name = item.getFilename();
      suggested.push(name);
      item.on("updated", (_e, state) => states.push([name, "updated", state]));
      item.on("done", (_e, state) => states.push([name, "done", state]));
    });

    const window = new BrowserWindow({ show: false, width: 900, height: 700 });
    const events = [];
    const views = {};
    const xattr = createXattr(execFile);
    const by = ownedTabs();
    const real = createBrowserManager({
      partition: PARTITION,
      getSession: (name) => session.fromPartition(name),
      createView: (partition) => {
        const view = new WebContentsView({ webPreferences: viewWebPreferences(partition) });
        window.contentView.addChildView(view);
        return view;
      },
      removeView: (view) => window.contentView.removeChildView(view),
      zoomFactor: () => window.webContents.getZoomFactor(),
      emit: (event) => {
        const said = by.event(event);
        if (said) events.push(said);
      },
      background: () => "#ffffff",
      downloads: {
        folder,
        exists: createExists(fs.lstatSync),
        stat: createStat(fs.lstatSync),
        ...xattr,
        // The real mark, except for one file name that the run says cannot be marked: the real read-back, identity and removal do the rest.
        mark: (file, value, ms) =>
          path.basename(file) === "unmarkable.bin"
            ? Promise.reject(new Error("xattr: Operation not permitted"))
            : xattr.mark(file, value, ms),
        remove: (file) => fs.promises.rm(file, { force: true }),
      },
    });
    const manager = by.owned(real);
    const state = (chat) => manager.state(chat);
    const said = () =>
      events.filter((event) => event.type === "notice").map((event) => [event.kind, event.text]);
    const settled = (chat) =>
      until(() => {
        const s = state(chat);
        return s && s.page === "page" && s.url ? s : null;
      }, "page of " + chat);
    const open = async (chat) => {
      manager.openUrl(chat, base + "/");
      await settled(chat);
      views[chat] = manager.viewOf(chat).webContents;
    };
    const go = (chat, pathname) =>
      views[chat].executeJavaScript(`location.href = ${JSON.stringify(base + pathname)}`);
    const next = async (check, what) => {
      const before = said().length;
      await check();
      try {
        await until(() => said().length > before, what);
      } catch (error) {
        result.states = states;
        result.files = fs.readdirSync(folder).sort();
        console.log("RESULT " + JSON.stringify({ ...result, error: String(error) }));
        return app.exit(1);
      }
      return said().slice(before);
    };

    // The mark of a file, read by the fixture itself (null when it has none).
    const markOf = (name) => {
      try {
        return execFileSync(
          "/usr/bin/xattr",
          ["-p", "com.apple.quarantine", path.join(folder, name)],
          {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          },
        ).trim();
      } catch {
        return null;
      }
    };
    result.startedAt = Math.floor(Date.now() / 1000);
    await open("a");
    result.first = await next(() => go("a", "/first"), "the first download");
    result.dash = await next(() => go("a", "/dash"), "the download named with a dash");
    result.second = await next(() => go("a", "/second"), "the second download of the name");
    result.up = await next(() => go("a", "/up"), "the download named with ../");
    result.upStar = await next(() => go("a", "/up-star"), "the download named with filename*");
    result.page = {
      page: state("a").page,
      loading: state("a").loading,
      url: state("a").url === base + "/",
    };

    // Two tabs ask for the same name at the same moment.
    await open("b");
    await open("c");
    const before = said().length;
    await Promise.all([go("b", "/together"), go("c", "/together")]);
    await until(() => said().length >= before + 2, "two downloads at the same moment");
    result.together = said().slice(before);

    // A download that takes a while: the file is there from its first bytes, and it is marked and said when it is whole.
    {
      const before = said().length;
      await go("a", "/running");
      await until(
        () => fs.existsSync(path.join(folder, "running.bin")),
        "the file of the running download",
      );
      result.running = { announcedMeanwhile: said().length - before };
      await until(() => said().length > before, "the running download to end");
      result.running.ended = said().slice(before);
    }

    // A file that cannot be marked is not left in the folder, and is said to have failed.
    result.unmarkable = await next(
      () => go("a", "/unmarkable"),
      "the download that cannot be marked",
    );
    result.unmarkableLeft = fs.existsSync(path.join(folder, "unmarkable.bin"));

    // A transfer that breaks half way: said to have failed, and nothing is called a finished file.
    result.broken = await next(() => go("a", "/broken"), "the broken download");
    await wait(500);

    result.suggested = suggested;
    result.states = states;
    result.files = fs.readdirSync(folder).sort();
    result.marks = Object.fromEntries(result.files.map((name) => [name, markOf(name)]));
    result.endedAt = Math.floor(Date.now() / 1000);
    result.parent = fs.readdirSync(path.dirname(folder)).sort();
    result.windows = BrowserWindow.getAllWindows().length;
    console.log("RESULT " + JSON.stringify(result));
    manager.dispose();
    server.close();
    app.quit();
  })
  .catch((error) => {
    console.log("RESULT " + JSON.stringify({ error: String((error && error.stack) || error) }));
    app.exit(1);
  });
