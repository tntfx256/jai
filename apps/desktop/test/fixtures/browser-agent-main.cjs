// Runs under the real Electron, started by browser-agent-electron.test.mjs. The browser manager's agent tabs against real windows and real
// pages of the local test site: the real manager (src/browser.ts), the real view host (src/browser-host.ts) and the real driver, with
// views in a never-shown holder window. It prints one RESULT line.
//
// Never takes the keyboard or shows a window: every window is a background window (electron-background.cjs), the app is never
// activated, and a view "shown in the pane" is moved into a window that is on screen but transparent and never in front.
const { app } = require("electron");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();
const browser = require("./browser.cjs");

// JAI_ONLY=audio,reload runs only those scenarios: for working on one.
const want = (name) => !process.env.JAI_ONLY || process.env.JAI_ONLY.split(",").includes(name);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const RECT = { x: 40, y: 40, width: 420, height: 263 };

let current = "";
app.whenReady().then(async () => {
  const result = {};
  const site = await startSite();
  try {
    const h = createHarness({
      electron: require("electron"),
      site,
      browser,
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
    });
    const { manager } = h;
    const open = async (tab, page, origin = site.origin) => {
      current = page;
      const started = Date.now();
      const res = await tab
        .call()
        .open({ url: page.startsWith("http") ? page : `${origin}/${page}` });
      return { ...res, ms: Date.now() - started };
    };
    const js = (tab, expression) => tab.port.contents().executeJavaScript(expression);

    // 1. Sound: a page that plays on load is silent while it is in the holder, heard only while it is shown, silent again after.
    if (want("audio")) {
      const tab = h.fresh();
      await open(tab, "audio.html");
      const contents = tab.port.contents();
      const playing = async () => {
        // Time has to move: the page is really playing, not stalled by being unseen. The first sound out of a device can take a moment.
        const first = await js(tab, "document.getElementById('a').currentTime");
        let advanced = 0;
        const started = Date.now();
        while (advanced <= 0.2 && Date.now() - started < 4000) {
          await wait(100);
          advanced = (await js(tab, "document.getElementById('a').currentTime")) - first;
        }
        return {
          paused: await js(tab, "document.getElementById('a').paused"),
          advanced,
          ms: Date.now() - started,
        };
      };
      const r = {};
      r.inHolder = { ...(await playing()), muted: contents.audioMuted };
      await h.moveIntoPane(tab, RECT);
      r.inPane = { ...(await playing()), muted: contents.audioMuted };
      await h.moveOutOfPane();
      r.leftPane = { ...(await playing()), muted: contents.audioMuted };
      // A person's view of the same page is silent too until it is shown.
      manager.openUrl("person", `${site.origin}/audio.html`);
      await wait(400);
      const mine = manager.viewOf("person", "user").webContents;
      r.person = { muted: mine.audioMuted };
      tab.release();
      manager.close("person");
      result.audio = r;
    }

    // 2. A main window whose page is reloaded or crashes leaves no view up.
    if (want("reload")) {
      const main = h.pane();
      await main.loadURL("data:text/html,<title>main</title><p>the app</p>");
      const off = browser.watchMainPage(main.webContents, () => manager.hideViews());
      const r = {};
      manager.openUrl("person", `${site.origin}/form.html`);
      const tab = h.fresh();
      await open(tab, "form.html");
      await wait(300);
      const personView = manager.viewOf("person", "user");
      const agentView = tab.port.view();
      const inMain = (view) => main.contentView.children.includes(view);
      const show = (chatId, owner) =>
        manager.setViewport({ chatId, owner, rect: RECT, visible: true, still: false });

      show("person", "user");
      r.personShown = { visible: personView.getVisible(), inMain: inMain(personView) };
      main.webContents.reload();
      await new Promise((resolve) => main.webContents.once("did-finish-load", resolve));
      r.personAfterReload = { visible: personView.getVisible(), inMain: inMain(personView) };

      show(tab.chat, "agent");
      r.agentShown = { inMain: inMain(agentView), bounds: agentView.getBounds() };
      main.webContents.reload();
      await new Promise((resolve) => main.webContents.once("did-finish-load", resolve));
      r.agentAfterReload = { inMain: inMain(agentView), bounds: agentView.getBounds() };
      // The page is back for the pane: it is shown again by the next viewport message, as the renderer sends one on mount.
      show(tab.chat, "agent");
      r.agentShownAgain = { inMain: inMain(agentView) };

      // A crash of the window's page.
      const crashed = new Promise((resolve) =>
        main.webContents.once("render-process-gone", resolve),
      );
      main.webContents.forcefullyCrashRenderer();
      await crashed;
      await wait(100);
      r.agentAfterCrash = { inMain: inMain(agentView), bounds: agentView.getBounds() };
      off();
      tab.release();
      manager.close("person");
      result.reload = r;
    }

    // 3. beforeunload: the page asks to confirm leaving, the driver accepts, the navigation happens and is not called a failure.
    if (want("beforeunload")) {
      const tab = h.fresh();
      const first = await open(tab, "dialogs.html");
      const nativeFrom = h.nativeDialogs.length;
      const arm = Number(/\[(\d+) button "Arm beforeunload"\]/.exec(first.body)[1]);
      const armed = await tab.call().click({ n: arm });
      const startedLeaving = Date.now();
      const left = await open(tab, "form.html");
      result.beforeunload = {
        armed: armed.outcome,
        isError: left.isError ?? false,
        outcome: left.outcome,
        url: left.url,
        status: left.status,
        ms: Date.now() - startedLeaving,
        title: left.title,
        path: await js(tab, "location.pathname"),
        // Electron answers a beforeunload with `will-prevent-unload`, not through its dialog path: nothing reached it.
        native: h.nativeDialogs.slice(nativeFrom),
        hooks: { ...h.hooks },
      };
      tab.release();
    }

    // 4. Addresses with a user name or password: refused by hand, by link and by a redirect from a server, in both kinds of tab.
    if (want("credentials")) {
      const credentialed = site.origin.replace("http://", "http://user:pw@") + "/form.html";
      const redirecting = `${site.origin}/redirect?to=${encodeURIComponent(credentialed)}`;
      const r = {};
      const before = h.events.length;
      const tab = h.fresh();
      await open(tab, "stale.html");
      r.agentGiven = await open(tab, credentialed);
      r.agentRedirected = await open(tab, redirecting);
      r.agentAfter = {
        url: tab.port.contents().getURL(),
        failure: manager.state(tab.chat, "agent").page,
      };
      r.userGiven = manager.openUrl("person", credentialed);
      manager.openUrl("person", `${site.origin}/stale.html`);
      await wait(500);
      manager.openUrl("person", redirecting);
      // Until the refusal is said and the tab is done loading, or 8 s: the assertions below say what was still missing.
      const refused = () =>
        h.events
          .slice(before)
          .some(
            (event) =>
              event.type === "notice" && event.kind === "blocked" && event.owner === "user",
          );
      for (let n = 0; n < 320 && !(refused() && manager.state("person").page !== "loading"); n++)
        await wait(25);
      const mine = manager.viewOf("person", "user").webContents;
      r.userAfter = { url: mine.getURL(), page: manager.state("person").page };
      r.notices = h.events
        .slice(before)
        .filter((event) => event.type === "notice" && event.kind === "blocked")
        .map((event) => [event.owner, event.text]);
      tab.release();
      manager.close("person");
      result.credentials = r;
    }

    // 5. A page whose renderer dies: the call that follows says so, the dead view is gone, and the next open works in a fresh tab.
    if (want("crash")) {
      const tab = h.fresh();
      await open(tab, "form.html");
      const dead = tab.port.contents();
      const gone = new Promise((resolve) => dead.once("render-process-gone", resolve));
      dead.forcefullyCrashRenderer();
      await gone;
      await h.until(() => dead.isDestroyed(), 3000);
      const r = {};
      r.destroyed = dead.isDestroyed();
      r.state = manager.state(tab.chat, "agent").page;
      r.read = await tab.call().read({});
      r.reopened = await open(tab, "form.html");
      r.fresh = tab.port.contents() !== dead;
      r.views = manager.agentViews();
      tab.release();
      result.crash = r;
    }

    // 6. The cap: a fourth tab takes the place of the oldest idle one; the people's views are not touched.
    if (want("cap")) {
      const r = {};
      manager.openUrl("person-a", `${site.origin}/form.html`);
      manager.openUrl("person-b", `${site.origin}/stale.html`);
      const tabs = [h.fresh(), h.fresh(), h.fresh(), h.fresh()];
      for (const tab of tabs.slice(0, 3)) await open(tab, "form.html");
      r.three = manager.agentViews();
      await open(tabs[3], "stale.html");
      r.four = manager.agentViews();
      r.states = tabs.map((tab) => manager.state(tab.chat, "agent").page);
      r.person = ["person-a", "person-b"].map((chat) => manager.state(chat).page);
      // Debugger: attached to the agent's views only.
      r.debugger = {
        agent: tabs[3].port.contents().debugger.isAttached(),
        person: manager.viewOf("person-a", "user").webContents.debugger.isAttached(),
      };
      for (const tab of tabs) tab.release();
      r.afterRelease = { agent: manager.agentViews(), all: manager.liveViews() };
      manager.close("person-a");
      manager.close("person-b");
      result.cap = r;
    }

    // 7. Quitting: every view is destroyed, a call in flight is rejected, and a call after it rejects.
    if (want("dispose")) {
      const tab = h.fresh();
      await open(tab, "form.html");
      const contents = tab.port.contents();
      const pending = tab
        .call()
        .open({ url: `${site.origin}/beacon.html` })
        .then(
          () => "returned",
          (error) => String(error.message),
        );
      await wait(200);
      manager.dispose();
      const after = await tab
        .call()
        .read({})
        .then(
          () => "returned",
          (error) => String(error.message),
        );
      // `close()` ends a page asynchronously.
      await h.until(() => contents.isDestroyed(), 3000);
      result.dispose = { inFlight: await pending, after, destroyed: contents.isDestroyed() };
    }

    // 8. The app still sees its last window close while the holder window exists (it only runs alone: JAI_ONLY=quit). main.ts closes the
    // holder when the main window closes; without that, a window that is never shown would keep the app from quitting.
    if (process.env.JAI_ONLY === "quit") {
      const electron = require("electron");
      let allClosed = 0;
      electron.app.on("window-all-closed", () => allClosed++);
      const r = {};
      const withHolder = async (closeHolderWithMain) => {
        const main = background.backgroundWindow({ width: 400, height: 300 });
        const views = require("./host.cjs").createViewHost({ electron, window: () => main });
        views.createView("persist:jai-browser", "holder");
        if (closeHolderWithMain) main.on("closed", () => views.closeHolder());
        const before = allClosed;
        main.close();
        await h.until(() => allClosed > before, 1500);
        const fired = allClosed > before;
        views.closeHolder();
        return fired;
      };
      r.controlFired = await withHolder(false);
      await wait(300);
      r.fired = await withHolder(true);
      result.quit = r;
    }

    // Every setVisible a view of each kind was sent: an agent's view is never hidden (or shown) by the manager.
    result.visibleCalls = h.visibleCalls;
    result.commandsTotal = h.commands.length;
    result.runtimeEnable = h.commands.some((c) => c.method === "Runtime.enable");
  } catch (error) {
    result.error = `while on ${current}: ` + String((error && error.stack) || error);
  }
  site.close();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
