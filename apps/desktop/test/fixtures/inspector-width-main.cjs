// Runs under the real Electron, started by inspector-width-electron.test.mjs: the page (inspector-width-page.tsx) in a window that is never
// shown, at a width where the inspector docks. It prints one RESULT line.
const { app } = require("electron");
const path = require("node:path");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);

background();

app.whenReady().then(async () => {
  const result = {};
  const problems = [];
  try {
    const win = backgroundWindow({
      width: 1400,
      height: 800,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    win.webContents.on("console-message", (event) => {
      // Chromium's notice when a resize of the window lands in the same frame as the layout's own observer: not an error of the page.
      if (String(event.message).startsWith("ResizeObserver loop")) return;
      if (event.level === "error" || event.level === 3)
        problems.push(String(event.message).slice(0, 300));
    });
    await win.loadFile(path.join(process.env.JAI_WIDTH_PAGE, "page.html"));
    result.steps = await win.webContents.executeJavaScript("window.__widths.run()");
    result.wide = await win.webContents.executeJavaScript("window.__widths.wide()");
    // The window made narrower squeezes the inspector; closed, the window wide again, then opened: the width the person dragged to.
    win.setContentSize(1000, 800);
    await new Promise((resolve) => setTimeout(resolve, 400));
    result.narrowed = await win.webContents.executeJavaScript("window.__widths.close()");
    win.setContentSize(1400, 800);
    await new Promise((resolve) => setTimeout(resolve, 400));
    result.reopened = await win.webContents.executeJavaScript("window.__widths.reopen()");
    // Resized with the keyboard, in a window where the sidebar leaves it room.
    win.setContentSize(1800, 800);
    await new Promise((resolve) => setTimeout(resolve, 400));
    result.keys = await win.webContents.executeJavaScript("window.__widths.keys()");
    // A window too narrow to dock it, then wide again: the panel is made again, at the width kept last.
    win.setContentSize(700, 800);
    await new Promise((resolve) => setTimeout(resolve, 400));
    win.setContentSize(1800, 800);
    await new Promise((resolve) => setTimeout(resolve, 400));
    result.remounted = await win.webContents.executeJavaScript("window.__widths.read()");
    win.destroy();
  } catch (error) {
    result.error = String(error?.stack || error);
  }
  result.problems = problems;
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
