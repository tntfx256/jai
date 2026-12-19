// Runs under the real Electron, started by main-page-recovery.test.mjs. A window that is never shown (electron-background.cjs) loads a page; its renderer process is killed with SIGTERM, as a process outside JAI did on 1 December 2026, and then once more.
// It prints one RESULT line: the page's text after each step and the renderer's PIDs.
const { app } = require("electron");
const path = require("node:path");
const { recoverMainPage, stoppedPage } = require("./recovery.cjs");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);

background();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = "data:text/html," + encodeURIComponent("<!doctype html><body>page</body>");

app.whenReady().then(async () => {
  const result = { pids: [] };
  try {
    const win = backgroundWindow({ width: 400, height: 300 });
    const contents = win.webContents;
    recoverMainPage(contents, {
      giveUp: () => void contents.loadURL(stoppedPage),
      log: () => {},
    });
    await contents.loadURL(page);
    const text = () => contents.executeJavaScript("document.body.innerText");
    const until = async (what) => {
      for (let i = 0; i < 100; i++) {
        try {
          if (!contents.isCrashed() && what(await text())) return;
        } catch {}
        await wait(100);
      }
    };
    result.first = await text();
    result.pids.push(contents.getOSProcessId());
    process.kill(contents.getOSProcessId(), "SIGTERM");
    // The page is back when its process is a new one and it reads again.
    const first = contents.getOSProcessId();
    for (let i = 0; i < 100 && contents.getOSProcessId() === first; i++) await wait(100);
    await until((t) => t === "page");
    result.afterKill = await text();
    result.pids.push(contents.getOSProcessId());
    process.kill(contents.getOSProcessId(), "SIGTERM");
    await until((t) => /stopped twice/.test(t));
    result.afterSecond = await text();
    win.destroy();
  } catch (error) {
    result.error = String(error?.stack || error);
  }
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
