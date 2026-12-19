// Runs under the real Electron, started by dictation-capture.test.mjs with Chromium's fake audio device playing a spoken clip. It wires
// dictation as main.ts does (media-permission.ts on the default session, speech.ts with the real Swift helper, the app's preload) and
// loads a page under the app's CSP from JAI_DICTATION_PAGE, whose script captures through the real AudioWorklet (useDictation.ts's
// pageCapture) and streams to main. It prints one RESULT line: what the page heard and whether a video request was refused.
const { app, ipcMain, session } = require("electron");
const path = require("node:path");
const { installMediaPermission } = require("./media-permission.cjs");
const { createDictation, registerDictationIpc } = require("./speech.cjs");
const { SpeechHelper } = require("./speech-helper.cjs");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);

background();

app.whenReady().then(async () => {
  const result = {};
  let win;
  try {
    win = backgroundWindow({
      width: 400,
      height: 300,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    installMediaPermission(session.defaultSession, () => win.webContents);
    const dictation = createDictation({
      helper: new SpeechHelper({ binary: process.env.JAI_SPEECH_BINARY }),
      mainContents: () => win.webContents,
    });
    registerDictationIpc(ipcMain, dictation);
    const problems = [];
    win.webContents.on("console-message", (event) => {
      if (event.level === "error" || event.level === 3) problems.push(event.message);
    });
    await win.loadFile(path.join(process.env.JAI_DICTATION_PAGE, "page.html"));
    Object.assign(
      result,
      await win.webContents.executeJavaScript(
        `window.__dictate(${Number(process.env.JAI_LISTEN_MS)})`,
      ),
    );
    result.video = await win.webContents.executeJavaScript("window.__video()");
    result.problems = problems;
    win.destroy();
  } catch (error) {
    result.error = String(error?.stack || error);
  }
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
