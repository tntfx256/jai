// Runs under the real Electron, started by terminal-pane-electron.test.mjs. The Terminal pane as the app has it: the app's own preload, the real
// terminal-ipc over real node-pty and a real /bin/sh, a window with the app's webPreferences, and the page (terminal-pane-page.tsx) under the
// app's CSP. The page drives the pane as a person does and this prints one RESULT line, after checking that no shell it started is left.
const { app, ipcMain } = require("electron");
const path = require("node:path");
const { createTerminals, registerTerminalIpc } = require("./terminal.cjs");
const { ensureSpawnHelper, ttyPids } = require("./pty.cjs");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);

background();

app.whenReady().then(async () => {
  const result = {};
  const problems = [];
  let win;
  try {
    const root = process.env.JAI_TERM_ROOT;
    let sender = () => {};
    const terminals = createTerminals({
      approve: async () => true,
      resolveFolder: (chatId) => (chatId === "chat" ? root : null),
      // The same pty the app loads (N-API, one binary), found where the test says; the helper's mode is set as the app does.
      loadPty: async () => {
        await ensureSpawnHelper(process.env.JAI_NODE_PTY_DIR);
        const { spawn } = require(process.env.JAI_NODE_PTY_DIR);
        return (file, args, options) => spawn(file, args, { ...options, encoding: "utf8" });
      },
      ttyPids,
      // A plain shell, so that the person's own dotfiles do not decide what the test sees.
      shell: () => "/bin/sh",
      send: (channel, payload) => sender(channel, payload),
    });
    registerTerminalIpc(ipcMain, terminals, () => true);
    win = backgroundWindow({
      width: 1000,
      height: 800,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    sender = (channel, payload) => {
      if (!win.isDestroyed()) win.webContents.send(channel, payload);
    };
    win.webContents.on("console-message", (event) => {
      if (
        event.level === "error" ||
        event.level === 3 ||
        event.level === "warning" ||
        event.level === 2
      )
        problems.push(`${event.level}: ${event.message}`.slice(0, 300));
    });
    await win.loadFile(path.join(process.env.JAI_TERM_PAGE, "page.html"));
    result.steps = await win.webContents.executeJavaScript("window.__term.run()");
    // What the page left open ends with the window: no process of any shell it started is left (a second for the grace period).
    const pids = result.steps.pids ?? [];
    result.openAtEnd = terminals.count();
    await terminals.closeAll();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    result.alive = pids.filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    win.destroy();
  } catch (error) {
    result.error = String(error?.stack || error);
  }
  result.problems = problems;
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
