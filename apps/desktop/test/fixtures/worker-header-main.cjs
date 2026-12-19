// Runs under the real Electron: with the app's own `bindPdfWorker` on the session, is a worker started from a file beside a file:// page bound
// by the policy (no fetch, no eval, WebAssembly allowed), and is a script that is not the worker file left alone? One RESULT line.
const { app, session } = require("electron");
const path = require("node:path");
const { bindPdfWorker } = require("./files.cjs");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);
background();
app.whenReady().then(async () => {
  bindPdfWorker(session.defaultSession);
  const win = backgroundWindow({
    width: 400,
    height: 300,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  await win.loadFile(path.join(process.env.JAI_WORKER_PAGE, "page.html"));
  const run = (file) =>
    win.webContents.executeJavaScript(
      `new Promise((resolve) => { const w = new Worker(${JSON.stringify(file)}, { type: "module" }); w.onmessage = (e) => resolve(e.data); w.onerror = () => resolve("error"); setTimeout(() => resolve("timeout"), 4000); })`,
    );
  const bound = await run("pdf.worker.mjs");
  const other = await run("other.mjs");
  console.log("RESULT " + JSON.stringify({ bound, other }));
  app.exit(0);
});
