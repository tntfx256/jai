// Runs under the real Electron, started by browser-devices-electron.test.mjs: each preset's commands (src/browser-devices.ts) on a page's
// debugger, and what the page then reads. It prints one RESULT line. Nothing is shown or focused.
const { app } = require("electron");
const http = require("node:http");
const path = require("node:path");
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));

background.background();

const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body>page`;
const READ = `({
  inner: [innerWidth, innerHeight],
  screen: [screen.width, screen.height],
  ratio: devicePixelRatio,
  touch: navigator.maxTouchPoints,
  coarse: matchMedia("(pointer: coarse)").matches,
  userAgent: navigator.userAgent,
  platform: navigator.platform,
})`;

const server = http.createServer((_request, response) => {
  response.setHeader("content-type", "text/html");
  response.end(PAGE);
});

app.whenReady().then(async () => {
  const result = { read: {} };
  try {
    const devices = require("./devices.cjs");
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const window = background.backgroundWindow(
      { width: 500, height: 500, webPreferences: { sandbox: true } },
      {},
    );
    const contents = window.webContents;
    await contents.loadURL(url);
    contents.debugger.attach("1.3");
    result.own = await contents.executeJavaScript(READ);
    const chrome = process.versions.chrome.split(".")[0];
    const choices = Object.keys(devices.DEVICES).flatMap((id) =>
      devices.canRotate({ id }) ? [{ id }, { id, landscape: true }] : [{ id }],
    );
    const set = async (commands) => {
      for (const [method, params] of commands) await contents.debugger.sendCommand(method, params);
      await contents.loadURL(url);
    };
    for (const choice of choices) {
      await set(devices.deviceCommands(devices.deviceShape(choice), 1, chrome));
      result.read[`${choice.id}${choice.landscape ? " landscape" : ""}`] =
        await contents.executeJavaScript(READ);
    }
    await set(devices.DEVICE_CLEAR);
    result.cleared = await contents.executeJavaScript(READ);
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  console.log("RESULT " + JSON.stringify(result));
  server.close();
  app.quit();
});
