// Runs under the real Electron, started by pdf-spike-electron.test.mjs. The spike of docs/file-explorer-plan.md (decision 5): can pdf.js
// show a PDF in a window set up as the app's is (sandbox, context isolation, no Node), on a file:// page under the app's CSP?
// The bytes of the PDF, and the fonts, CMaps and WebAssembly files pdf.js would normally fetch (the CSP forbids fetch), reach the
// page over IPC through a preload, as they would in the app. It prints one RESULT line.
const { app, ipcMain } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);

background();

const kinds = {
  standardFontDataUrl: "standard_fonts",
  cMapUrl: "cmaps",
  wasmUrl: "wasm",
  iccUrl: "iccs",
};

app.whenReady().then(async () => {
  const result = {};
  let win;
  try {
    ipcMain.handle("spike:asset", (_event, kind, name) => {
      const folder = kinds[kind];
      if (!folder || typeof name !== "string" || name.includes("/") || name.includes(".."))
        throw new Error(`refused ${kind} ${name}`);
      return fs.readFileSync(path.join(process.env.JAI_PDFJS_DIR, folder, name));
    });
    ipcMain.handle("spike:pdf", (_event, name) => {
      if (typeof name !== "string" || name.includes("/") || name.includes(".."))
        throw new Error(`refused ${name}`);
      return fs.readFileSync(path.join(process.env.JAI_PDF_DIR, name));
    });
    ipcMain.handle("spike:memory", () =>
      app
        .getAppMetrics()
        .filter((m) => m.type === "Tab")
        .reduce((total, m) => total + Math.round(m.memory.workingSetSize / 1024), 0),
    );
    // The window as main.ts makes the app's: sandboxed, isolated, no Node.
    win = backgroundWindow({
      width: 800,
      height: 600,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    const messages = [];
    win.webContents.on("console-message", (event) => {
      messages.push(`${event.level}: ${event.message}`.slice(0, 300));
    });
    const memory = () =>
      app
        .getAppMetrics()
        .map((m) => ({ type: m.type, mb: Math.round(m.memory.workingSetSize / 1024) }));
    await win.loadFile(path.join(process.env.JAI_SPIKE_PAGE, "page.html"));
    result.memoryBefore = memory();
    result.steps = await win.webContents.executeJavaScript(`window.__spike()`);
    result.memoryAfter = memory();
    result.messages = messages;
    win.destroy();
  } catch (error) {
    result.error = String(error?.stack || error);
  }
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
