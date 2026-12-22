// Runs under the real Electron, started by browser-corners-electron.test.mjs. It runs the real view host (bundled from src/browser-host.ts) over
// a window that is never shown (electron-background.cjs): a page view, then the two corners asked for over its bottom, and reports what is
// true of them. What the two covers are (their web preferences, their session, whether a script can run in them), whether they are above
// the page view, hidden and shown, painted as the container's corner (each page painted offscreen and read pixel by pixel), what they add in renderer
// processes and memory (app.getAppMetrics), and what the window's page zoom does to them. It prints one RESULT line.
//
// Not covered, because nothing here may take the keyboard or show a window: a real click in a corner, and what the person sees. The
// pixels read are of each cover's own page, painted offscreen, not of the window.
const { app, BrowserWindow, WebContentsView, session } = require("electron");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { createViewHost } = require("./host.cjs");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);

background();

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const html = (body) => "data:text/html," + encodeURIComponent(body);
const SPEC = {
  bounds: { x: 20, y: 60, width: 300, height: 200 },
  radius: 7,
  ring: 1,
  ground: "#f6f6f7",
  hairline: "#ddddde",
};
const DARK = { ...SPEC, ground: "#2f2f30", hairline: "#444445" };

/**
 * A cover's page, painted. A hidden window makes no frame to capture (capturePage: "Current display surface not available"), and nothing here may
 * be shown, so the page the cover has loaded (its own address, byte for byte) is loaded in an offscreen window, which paints to a bitmap
 * whether or not it is shown. The pixel read for (x, y) is the one at the centre of that CSS pixel: [r, g, b, a].
 */
async function render(url) {
  const window = backgroundWindow({
    width: 8,
    height: 8,
    frame: false,
    transparent: true,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      javascript: false,
      backgroundThrottling: false,
    },
  });
  let image;
  try {
    await window.loadURL(url);
    const contents = window.webContents;
    // Wait for a real offscreen frame after navigation, even on a slower CI runner.
    image = await new Promise((resolve, reject) => {
      const finish = (error, painted) => {
        clearTimeout(timeout);
        contents.off("paint", onPaint);
        if (error) reject(error);
        else resolve(painted);
      };
      const onPaint = (_event, _dirty, painted) => {
        if (!painted.isEmpty()) finish(null, painted);
      };
      const timeout = setTimeout(() => finish(new Error("Offscreen corner did not paint")), 10_000);
      contents.on("paint", onPaint);
      if (!contents.isPainting()) contents.startPainting();
      contents.invalidate();
    });
  } finally {
    window.destroy();
  }
  const { width, height } = image.getSize();
  const bitmap = image.toBitmap();
  const k = width / 8;
  return {
    width,
    height,
    at: (x, y) => {
      const i = (Math.floor((y + 0.5) * k) * width + Math.floor((x + 0.5) * k)) * 4;
      return [bitmap[i + 2], bitmap[i + 1], bitmap[i], bitmap[i + 3]];
    },
  };
}
const hex = ([r, g, b]) => "#" + [r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("");

/** What a capture of the left and right cover says of the arc: clear inside it, the hairline on it, the ground beyond. */
function arc(left, right) {
  if (!left || !right) return null;
  const rgb = (p, x, y) => p.at(x, y);
  return {
    size: [left.width, left.height, right.width, right.height],
    // The left cover's arc has its centre at its top right corner, the right cover's at its top left corner.
    leftInside: [rgb(left, 7, 0), rgb(left, 4, 4), rgb(left, 7, 3)].map((p) => p[3]),
    rightInside: [rgb(right, 0, 0), rgb(right, 3, 4), rgb(right, 0, 3)].map((p) => p[3]),
    leftGround: [hex(rgb(left, 0, 7)), rgb(left, 0, 7)[3]],
    rightGround: [hex(rgb(right, 7, 7)), rgb(right, 7, 7)[3]],
    // The pixel where the straight hairline meets the arc: the top row's outer end of each.
    leftRing: [hex(rgb(left, 0, 0)), rgb(left, 0, 0)[3]],
    rightRing: [hex(rgb(right, 7, 0)), rgb(right, 7, 0)[3]],
    // Where it curves: the pixel nearest the middle of the hairline (7.5 from the arc's centre) on the diagonal.
    leftCurve: [hex(rgb(left, 1, 3)), rgb(left, 1, 3)[3]],
    rightCurve: [hex(rgb(right, 6, 3)), rgb(right, 6, 3)[3]],
  };
}

app.whenReady().then(async () => {
  const result = { electron: process.versions.electron };
  try {
    const gives = [];
    const window = backgroundWindow({ width: 800, height: 600 }, { onScreen: false });
    await window.loadURL(html("<body style='margin:0;background:#c0c0c0'>"));
    // What the host hands to Electron's own constructor: `getLastWebPreferences()` does not list `focusOnNavigation` (nor does anything else
    // here read it back: with nothing allowed to take the keyboard, a page loaded again takes none either way), so it is read as given.
    const given = [];
    class RecordingView extends WebContentsView {
      constructor(options) {
        super(options);
        given.push(options);
      }
    }
    const host = createViewHost({
      electron: { BrowserWindow, WebContentsView: RecordingView },
      window: () => window,
      keyboard: { give: () => gives.push(Date.now()) },
    });
    const page = host.createView("corners-fixture-browser", "window");
    await page.webContents.loadURL(html("<body style='margin:0;background:#e00000'>"));
    page.setBounds(SPEC.bounds);
    page.setVisible(true);
    await wait(300);
    const metrics = () =>
      app.getAppMetrics().map((m) => ({ pid: m.pid, type: m.type, kb: m.memory.workingSetSize }));
    const before = metrics();

    // The corners are asked for once, and are the same two afterwards.
    host.corners(SPEC);
    const [left, right] = window.contentView.children.slice(1);
    const covers = [left, right];
    await Promise.all(
      covers.map((cover) => new Promise((done) => cover.webContents.once("did-finish-load", done))),
    );
    await wait(700);
    // What the two covers add: renderer processes and memory, from Electron's metrics (and the OS's footprint, which counts only what a
    // process holds of its own: the working set counts the pages it shares with the others).
    const after = metrics();
    const pids = covers.map((cover) => cover.webContents.getOSProcessId());
    const footprint = (pid) => {
      try {
        const text = execFileSync("/usr/bin/footprint", [String(pid)], {
          encoding: "utf8",
          timeout: 8000,
        });
        return /Footprint:\s*([\d.]+)\s*(KB|MB|GB)/.exec(text)?.slice(1, 3).join(" ") ?? null;
      } catch {
        return null;
      }
    };
    const pidsBefore = new Set(before.map((m) => m.pid));
    const tabs = (list) => list.filter((m) => m.type === "Tab");
    result.processes = {
      rendererBefore: tabs(before).length,
      rendererAfter: tabs(after).length,
      newProcesses: after.filter((m) => !pidsBefore.has(m.pid)).map((m) => [m.type, m.kb]),
      coverPids: pids,
      distinctCoverPids: new Set(pids).size,
      coverPidIsPagePid: pids.includes(page.webContents.getOSProcessId()),
      coverWorkingSetKb: after.filter((m) => pids.includes(m.pid)).map((m) => m.kb),
      coverFootprint: pids.map(footprint),
      pageWorkingSetKb: after.find((m) => m.pid === page.webContents.getOSProcessId())?.kb ?? null,
    };
    result.children = window.contentView.children.length;
    result.coverBounds = covers.map((cover) => cover.getBounds());
    result.coverVisible = covers.map((cover) => cover.getVisible());
    const order = () =>
      window.contentView.children.map((view) =>
        view === page ? "page" : covers.includes(view) ? "cover" : "other",
      );
    result.orderAfterCorners = order();

    // What each cover is, as Electron reports it.
    const [contents] = covers.map((cover) => cover.webContents);
    const prefs = contents.getLastWebPreferences();
    result.preferences = {
      sandbox: prefs.sandbox,
      contextIsolation: prefs.contextIsolation,
      nodeIntegration: prefs.nodeIntegration,
      javascript: prefs.javascript,
      preload: prefs.preload ?? null,
      disableDialogs: prefs.disableDialogs,
    };
    result.focusOnNavigation = given
      .filter((options) => options?.webPreferences?.javascript === false)
      .map((options) => options.webPreferences.focusOnNavigation);
    result.sessions = {
      ownPartition: covers[0].webContents.session === covers[1].webContents.session,
      differsFromPage: covers[0].webContents.session !== page.webContents.session,
      differsFromDefault: covers[0].webContents.session !== session.defaultSession,
      persistent: covers[0].webContents.session.isPersistent(),
    };
    // A cookie in the page's partition is nowhere in the covers'.
    await page.webContents.session.cookies.set({
      url: "https://example.com/",
      name: "jai_corner",
      value: "1",
    });
    result.cookiesSeenByCover = (await contents.session.cookies.get({})).length;
    result.cookiesInPage = (await page.webContents.session.cookies.get({})).length;
    // No page script runs in a cover: javascript is off, so executeJavaScript does not give an answer.
    result.scriptAnswer = await Promise.race([
      contents.executeJavaScript("1 + 1").then(
        (value) => ({ value }),
        (error) => ({ error: String(error.message || error).slice(0, 80) }),
      ),
      wait(1500).then(() => ({ timeout: true })),
    ]);
    result.muted = covers.map((cover) => cover.webContents.isAudioMuted());
    result.listeners = [
      "will-navigate",
      "will-frame-navigate",
      "before-input-event",
      "before-mouse-event",
      "focus",
    ].map((name) => [name, contents.listenerCount(name)]);
    const url = contents.getURL();
    result.page = {
      scheme: url.slice(0, url.indexOf(",")),
      csp: /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"/.test(
        decodeURIComponent(url),
      ),
    };
    contents.emit("focus");
    result.keyboardGivenBack = gives.length;

    // How the corner is drawn.
    result.light = arc(
      await render(left.webContents.getURL()),
      await render(right.webContents.getURL()),
    );

    // Hidden and shown, without being made again.
    host.corners(null);
    result.hidden = covers.map((cover) => cover.getVisible());
    host.corners(SPEC);
    result.shownAgain = covers.map((cover) => cover.getVisible());

    // The theme changes: the same covers are painted again in the other colours, and no process is left behind by the old pages.
    host.corners(DARK);
    await wait(1500);
    const redrawn = metrics();
    result.afterRedraw = {
      renderers: tabs(redrawn).length,
      coverPids: covers.map((cover) => cover.webContents.getOSProcessId()),
      coverWorkingSetKb: redrawn
        .filter((m) => covers.some((cover) => cover.webContents.getOSProcessId() === m.pid))
        .map((m) => m.kb),
    };
    result.dark = arc(
      await render(left.webContents.getURL()),
      await render(right.webContents.getURL()),
    );

    // Above the page view, also after another page view is made and an agent's is moved in.
    host.createView("corners-fixture-browser", "window");
    result.orderAfterAnotherView = order();
    host.corners(DARK);
    result.sameCovers = window.contentView.children
      .slice(-2)
      .every((view, i) => view === covers[i]);

    // The window's page zoom is the manager's to apply to the rectangle; whether it also scales the covers' pages is measured.
    window.webContents.setZoomFactor(1.25);
    await wait(200);
    result.zoom = {
      window: window.webContents.getZoomFactor(),
      covers: covers.map((cover) => cover.webContents.getZoomFactor()),
    };
    window.webContents.setZoomFactor(1);

    // The window closes: the covers go with it and are not made again.
    const contentsOfCovers = covers.map((cover) => cover.webContents);
    host.closeHolder();
    const childrenBefore = window.contentView.children.length;
    await wait(500);
    result.afterClose = {
      childrenBefore,
      children: window.contentView.children.length,
      destroyed: contentsOfCovers.map((contents) => contents.isDestroyed()),
    };
    host.corners(SPEC);
    result.afterCloseAsked = window.contentView.children.length;
    window.destroy();
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  console.log("RESULT " + JSON.stringify(result));
  app.exit(result.error ? 1 : 0);
});
