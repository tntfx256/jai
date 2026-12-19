// Runs under Electron, started by capture-ax.mjs. One hidden window, one web view per page, read through the driver's CDP session.
const { app, WebContentsView } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const { createCdpSession } = require("./browser-cdp.cjs");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);

background();

const out = process.env.JAI_AX_OUT;
const only = process.argv.filter((a) => a.startsWith("--only=")).map((a) => a.slice(7));
// Pages that render from a timer or a fetch get longer before their tree is read.
const settleMs = { "late.html": 2200, "spa.html": 1500, "lazy.html": 800 };
// A second recording of the same document after the page itself changed.
const afterwards = {
  "password.html": {
    name: "password-toggled",
    script: "document.getElementById('toggle').click()",
  },
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clock = { now: () => Date.now(), sleep: wait };
// The fixtures are the same wherever the ports landed: the origins in them are written with fixed ports.
const fixedPort = 8790;

/**
 * Makes a capture the same on every run: a frame's session is named after its key, its scope is that and the key, and the
 * frame ids the page gave (random per run) are dropped.
 */
function normalise(capture) {
  for (const [key, frame] of Object.entries(capture.frames)) {
    const session = frame.scope.split("|")[0];
    frame.session = session ? "s" + key : "";
    frame.scope = `${frame.session}|${key}|1`;
  }
}

app.whenReady().then(async () => {
  const site = await startSite();
  const window = backgroundWindow({ width: 1280, height: 800 });
  const pages = site.pages().filter((name) => !only.length || only.some((o) => name.includes(o)));
  let failed = 0;
  const write = (name, file, contents, capture) => {
    normalise(capture);
    const record = {
      page: name,
      url: `${site.origin}/${file}`,
      title: contents.getTitle(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      root: capture.root,
      frames: capture.frames,
    };
    // Ports differ per run; the files must not. How each name was worked out ("sources"), the internal role number and the frame ids are dropped:
    // they are most of the size, or random, and nothing reads them.
    const text = JSON.stringify(
      record,
      (key, value) =>
        key === "sources" || key === "chromeRole" || key === "frameId" ? undefined : value,
      1,
    )
      .replaceAll(new URL(site.origin).port, String(fixedPort))
      .replaceAll(new URL(site.sibling).port, String(fixedPort + 1));
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, name + ".json"), text + "\n");
    console.log(
      "captured",
      name,
      Object.keys(capture.frames).length + " frame(s)",
      Object.values(capture.frames).reduce((n, f) => n + f.nodes.length, 0) + " nodes",
    );
  };
  for (const name of pages) {
    const view = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        // As an agent's view has it (viewWebPreferences in src/browser.ts): a page of the site that alerts while it loads would otherwise
        // make Electron put up a native dialog and show this window to carry it, in front of whatever is being worked on.
        disableDialogs: true,
      },
    });
    window.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
    const contents = view.webContents;
    let session = null;
    try {
      // A page with nothing committed does not answer the debugger.
      await contents.loadURL("about:blank");
      session = createCdpSession(contents.debugger, { clock });
      await session.attach();
      await contents.loadURL(`${site.origin}/${name}`);
      await wait(settleMs[name] ?? 600);
      write(name.replace(/\.html$/, ""), name, contents, await session.collectAx());
      const again = afterwards[name];
      if (again) {
        await contents.executeJavaScript(again.script);
        await wait(200);
        write(again.name, name, contents, await session.collectAx());
      }
    } catch (error) {
      failed++;
      console.log("FAILED", name, String(error && error.stack ? error.stack : error));
    } finally {
      session?.close();
      window.contentView.removeChildView(view);
      contents.close();
    }
  }
  site.close();
  app.exit(failed ? 1 : 0);
});
