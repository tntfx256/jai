// Runs under the real Electron, started by browser-local-electron.test.mjs. A local HTML file typed into the Browser: the real manager
// (bundled from src/browser.ts) with the real local pages (src/browser-local.ts) served in a partition made for this run. The page's own
// script reports what it could read; a local server on 127.0.0.1 counts what reached it. It prints one RESULT line.
//
// Never touches the app's own partition or any real data, and never shows a window or takes the keyboard (electron-background.cjs).
const { app, protocol, WebContentsView, session, webContents } = require("electron");
const http = require("node:http");
const net = require("node:net");
const dgram = require("node:dgram");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { createBrowserManager, viewWebPreferences } = require("./browser.cjs");
const { createLocalPages, localPrivileges, localPartition, localScheme } = require("./local.cjs");
const { ownedTabs } = require(path.join(process.env.JAI_FIXTURES, "owned-tabs.cjs"));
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

protocol.registerSchemesAsPrivileged([localPrivileges]);
background.background();
app
  .whenReady()
  .then(async () => {
    const result = {};
    const hits = [];
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, "http://x").pathname;
      hits.push(pathname);
      if (pathname === "/hop") {
        res.statusCode = 302;
        res.setHeader("location", "/landed");
        return res.end();
      }
      res.setHeader("content-type", "text/html");
      res.end("<!doctype html><title>Web page</title><p>web</p>");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    // WebRTC's ways out: STUN over UDP, TURN over TCP, each to a listener of this run that counts what reaches it.
    const reached = [];
    const tcp = net.createServer((socket) => {
      reached.push("tcp");
      socket.destroy();
    });
    await new Promise((resolve) => tcp.listen(0, "127.0.0.1", resolve));
    const udp = dgram.createSocket("udp4");
    udp.on("message", () => reached.push("udp"));
    await new Promise((resolve) => udp.bind(0, "127.0.0.1", resolve));
    const rtc = { udp: udp.address().port, tcp: tcp.address().port };
    const site = process.env.JAI_LOCAL_SITE;
    const index = path.join(site, "index.html");

    const partition = `persist:jai-local-e2e-${process.pid}`;
    const pages = createLocalPages({
      home: process.env.JAI_LOCAL_HOME,
      session: () => session.fromPartition(localPartition),
    });
    const notices = [];
    const visits = [];
    const window = background.backgroundWindow({ width: 900, height: 700 });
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
      emit: (event) => {
        if (event.type === "notice") notices.push(event.text);
      },
      background: () => "#ffffff",
      placeView: () => {},
      history: { visit: (url) => visits.push(url), retitle: () => {} },
      local: pages,
      maxViews: 1,
    });
    const manager = ownedTabs().owned(real);
    const state = () => manager.state("a");
    const loaded = (url) =>
      until(() => {
        const s = state();
        return s && s.url === url && !s.loading && s.page === "page" ? s : null;
      }, "loading " + url);
    const run = (code) => manager.viewOf("a").webContents.executeJavaScript(code);

    // Typed as a file address, with a query and a fragment: the page loads, and the pane reads its file address.
    const typed = pathToFileURL(index).href + "?theme=dark#top";
    result.go = manager.go("a", typed).ok;
    const first = await loaded(typed);
    result.first = { title: first.title, security: first.security, page: first.page };
    result.origin = await run("location.protocol + ' ' + location.search + ' ' + location.hash");
    // Wait for the page's own script and its asset.
    await until(() => run("window.done === true").catch(() => false), "the page's script");
    result.read = await run("window.read");
    result.ran = await run("window.beside + ' ' + getComputedStyle(document.body).color");
    // The page asks the server on this Mac for things, in every way a page has, after it was served: nothing may reach it.
    await run(`(() => {
      const base = ${JSON.stringify(base)};
      fetch(base + "/fetch").catch(() => {});
      new Image().src = base + "/img";
      try { navigator.sendBeacon(base + "/beacon", "x"); } catch {}
      return 1;
    })()`);
    // WebRTC, which no content policy covers: a peer connection with a STUN server (UDP) and a TURN server (TCP) of this run.
    result.peer = await run(`(async () => {
      const connection = new RTCPeerConnection({ iceServers: [
        { urls: "stun:127.0.0.1:${rtc.udp}" },
        { urls: "turn:127.0.0.1:${rtc.tcp}?transport=tcp", username: "u", credential: "c" },
      ] });
      connection.createDataChannel("d");
      await connection.setLocalDescription(await connection.createOffer());
      return "started";
    })()`);
    await wait(2500);
    result.reached = reached;
    // Its own session: never the Browser's, which holds the cookies and has the network.
    const own = manager.viewOf("a").webContents.session;
    result.ownSession =
      own === session.fromPartition(localPartition) && own !== session.fromPartition(partition);
    // A cookie of the Browser's session is not the local page's.
    await session
      .fromPartition(partition)
      .cookies.set({ url: base, name: "jai_test", value: "web" });
    result.localCookies = (await own.cookies.get({})).length;

    // The page goes to the web itself: refused, and it stays.
    await run(`location.href = ${JSON.stringify(base + "/leave")}`).catch(() => {});
    await wait(800);
    result.afterLeave = state().url;

    // A link to a page beside it: followed, and read as its file address.
    await run("document.getElementById('next').click()");
    await loaded(pathToFileURL(path.join(site, "other.html")).href);
    result.other = state().title;

    // Closed to save memory, and brought back by Reload: in its own session again.
    manager.go("b", base + "/other");
    await until(() => !manager.viewOf("a"), "the local page closed for the other chat's");
    await until(() => {
      const other = manager.state("b");
      return other && other.url === base + "/other" && !other.loading && other.page === "page";
    }, "the other chat's page");
    await wait(80);
    manager.reload("a");
    await loaded(pathToFileURL(path.join(site, "other.html")).href);
    result.reloadedSession = manager.viewOf("a").webContents.session === own;

    // An address typed on a local page that redirects: a new view in the Browser's session follows it.
    manager.go("a", base + "/hop");
    await loaded(base + "/landed");
    result.webSession =
      manager.viewOf("a").webContents.session === session.fromPartition(partition);

    // A web page cannot go to a local page, or frame one, even when it knows the address.
    const page = pages.open(index).page;
    result.go2 = manager.go("a", base + "/web").ok;
    await loaded(base + "/web");
    await run(`(() => {
      const frame = document.createElement("iframe");
      frame.src = ${JSON.stringify(page)};
      document.body.append(frame);
      return 1;
    })()`);
    await wait(800);
    result.frames = manager
      .viewOf("a")
      .webContents.mainFrame.framesInSubtree.map((frame) => frame.url)
      .filter((url) => url.startsWith(localScheme));
    await run(`location.href = ${JSON.stringify(page)}`).catch(() => {});
    await wait(800);
    result.afterWeb = state().url;

    // Typed addresses that are files but no page to open: each is the Blocked page.
    result.blocked = {};
    for (const text of [
      path.join(site, "data.txt"),
      site,
      path.join(site, "missing.html"),
      "file:///etc/hosts",
    ]) {
      manager.go("a", text);
      await wait(100);
      const s = state();
      result.blocked[path.basename(text)] = `${s.page} ${s.scheme}`;
      manager.back("a");
      await wait(100);
    }

    result.views = webContents
      .getAllWebContents()
      .some((contents) => contents.getURL().startsWith("file:"));
    result.visits = visits.map((url) => url.replace(base, ""));
    result.notices = notices;
    result.hits = hits;
    udp.close();
    tcp.close();
    console.log("RESULT " + JSON.stringify(result));
    manager.dispose();
    server.close();
    app.quit();
  })
  .catch((error) => {
    console.log("RESULT " + JSON.stringify({ error: String((error && error.stack) || error) }));
    app.exit(1);
  });
