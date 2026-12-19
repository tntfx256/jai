// Runs under the real Electron, started by chat-session.test.mjs. It loads the renderer (built as the app builds it) against the stub
// window.jai of chat-session-page.js in a window that is never shown and cannot take focus (electron-background.cjs), and runs the
// scenarios of that page: where a chat's transcript is scrolled to as chats are opened and left, and which chat a file link in an
// agent's work is resolved for. It prints one RESULT line.
//
// JAI_SESSION_PAGE is the folder with renderer.html (and the files it loads).
const { app } = require("electron");
const path = require("node:path");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);

background();

const page = process.env.JAI_SESSION_PAGE;

app.whenReady().then(async () => {
  const result = { electron: process.versions.electron };
  const problems = [];
  // A window that is never shown. Its page still runs animation frames and lays out (bench-scale-main.cjs explains how that was found).
  const window = backgroundWindow(
    { width: 1280, height: 800, webPreferences: { backgroundThrottling: false } },
    { onScreen: false },
  );
  window.webContents.on("console-message", (event) => {
    if (event.level === "error" || event.level === 3) problems.push(event.message);
  });
  window.webContents.on("render-process-gone", (_event, details) =>
    problems.push("render process gone: " + details.reason),
  );
  const call = (name) => window.webContents.executeJavaScript(`window.__session.${name}()`);
  try {
    await window.loadFile(path.join(page, "renderer.html"));
    result.boot = await call("boot");
    result.links = await call("links");
    // The agent is chosen in the first chat's inspector, which the scenarios after this one leave.
    result.agentWindow = await call("agentWindow");
    result.scroll = await call("scroll");
    result.transcriptWindow = await call("transcriptWindow");
    result.windowBound = await call("windowBound");
    result.problems = await call("problems");
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  result.consoleErrors = problems;
  window.destroy();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(result.error ? 1 : 0);
});
