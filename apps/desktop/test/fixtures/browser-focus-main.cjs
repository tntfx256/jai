// Runs under the real Electron, started by browser-focus-electron.test.mjs. THE FOCUS EXPERIMENT of "edit and navigate any tab": what does
// Chromium do to a field being typed in when the whole page loses the keyboard (an agent's page takes it) and gets it back (the app hands
// it back)? The pane's address field leans on the answers: it must not end the edit on that blur, and must not select its text again on
// that focus. It prints one RESULT line.
//
// Never takes the keyboard or shows a window (electron-background.cjs). So the keyboard of the OS is not moved: the page is made to
// believe it has focus and then not (Emulation.setFocusEmulationEnabled, as browser-gate-main.cjs does), which is what the page sees
// when another web contents of its window takes the keyboard. NOT covered, because nothing here may take focus: that a navigating agent
// view really takes the keyboard from the app's page on macOS and that `webContents.focus()` gives it back to the same field (the
// earlier real runs, noted in browser-gate.test.mjs, saw both: handed back within about 10 ms). The agent's view is added below to see
// whether the background run shows anything of it; it does not, and the result says so.
const { app, WebContentsView } = require("electron");
const path = require("node:path");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);

background();

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE =
  "data:text/html," +
  encodeURIComponent(`<input id="a" value="https://acme.com/calendar"><script>
    window.log = [];
    const a = document.getElementById("a");
    for (const name of ["focus", "blur"]) a.addEventListener(name, () => log.push(name + ":" + document.hasFocus()));
  </script>`);
const READ = `JSON.stringify({
  hasFocus: document.hasFocus(),
  active: document.activeElement && document.activeElement.id,
  value: document.getElementById("a").value,
  selection: [document.getElementById("a").selectionStart, document.getElementById("a").selectionEnd],
  log: window.log,
})`;

app.whenReady().then(async () => {
  const result = {};
  try {
    const window = backgroundWindow(
      { width: 600, height: 400, frame: false, webPreferences: { sandbox: true } },
      { onScreen: true },
    );
    await window.loadURL(PAGE);
    // An agent's view in the same window, which navigates while the field has the page's focus.
    const view = new WebContentsView({ webPreferences: { sandbox: true } });
    window.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 100, width: 600, height: 300 });
    await view.webContents.loadURL("data:text/html,<p>agent page</p>");
    const read = async () => JSON.parse(await window.webContents.executeJavaScript(READ));
    const debug = window.webContents.debugger;
    debug.attach("1.3");
    const focus = (enabled) => debug.sendCommand("Emulation.setFocusEmulationEnabled", { enabled });
    await focus(true);
    await window.webContents.executeJavaScript(`document.getElementById("a").focus()`);
    result.typing = await read();
    // The agent's view navigates: in the background nothing moves the keyboard, and the result says so (this is the limit of the run).
    await view.webContents.loadURL("data:text/html,<p>agent page two</p>");
    await wait(150);
    result.afterNavigation = {
      ...(await read()),
      appFocused: window.webContents.isFocused(),
      viewFocused: view.webContents.isFocused(),
    };
    // The whole page loses the keyboard, and gets it back.
    await focus(false);
    await wait(100);
    result.lost = await read();
    await focus(true);
    await wait(100);
    result.regained = await read();
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  console.log("RESULT " + JSON.stringify(result));
  app.exit(result.error ? 1 : 0);
});
