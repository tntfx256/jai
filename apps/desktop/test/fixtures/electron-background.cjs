// Every Electron fixture of the browser tests starts with this, so a test run never takes the keyboard, shows a window or puts an icon in
// the Dock while someone is working. (A run once did, and interrupted a person; electron-background.test.mjs keeps it from coming back.)
//   const { background, backgroundWindow } = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
//   background();            // before app.whenReady()
//   const w = backgroundWindow({ width: 1280, height: 800 });
// It also ends the run at once, with a note the runner fails the test on, when a window (BrowserWindow or BaseWindow) is shown or takes
// the focus, and when anything calls a JavaScript `dialog.*` function or one of the DevTools calls below. Panels Electron opens from its
// own C++ (a file chooser, a save panel, printing) do not go through those, so they are not covered: that is knowledge, not tested.
const { app, BaseWindow, BrowserWindow, dialog } = require("electron");
const fs = require("node:fs");

/**
 * The functions this file puts in the place of the ones that bring something in front of the person: a test of the guard asks
 * isStandIn before it calls one, so it never calls the real one.
 */
const standIns = new WeakSet();
const isStandIn = (fn) => standIns.has(fn);

/**
 * A function that is never to be called: it throws. With `ends` the run also ends with a violation naming the call (as a shown window
 * does), so that a caller that catches the throw does not pass.
 */
const refuse = (name, what = "takes the keyboard from the person using this Mac", ends = false) => {
  const standIn = () => {
    if (ends) violation(`${name}() was called: it ${what}`);
    throw new Error(`${name}() ${what}: test fixtures must not call it`);
  };
  standIns.add(standIn);
  return standIn;
};

/** The windows of backgroundWindow(..., { onScreen: true }): the only ones that are ever shown (transparent, without taking focus). */
const onScreenWindows = new WeakSet();

/**
 * Says something the runner must not miss (run-electron.mjs fails the test on a violation or a crash), just before the app exits. The
 * exit follows at once (the process is gone a moment after app.exit), so what console.log has queued can be lost: with about 2 MB
 * waiting in the stdout pipe it was, in 3 runs of 3. So the note is appended to the file the runner names (JAI_FIXTURE_REPORT) first,
 * which is what the runner reads; stdout is only for whoever reads the output. Not fs.writeSync(1): stdout's pipe does not block, so that
 * can throw EAGAIN exactly when it is full, and it can land in the middle of a line. A failure to write the file never stops what
 * follows: the exit.
 */
function note(text) {
  try {
    if (process.env.JAI_FIXTURE_REPORT)
      fs.appendFileSync(process.env.JAI_FIXTURE_REPORT, text + "\n");
  } catch {}
  try {
    console.log(text);
  } catch {}
}

/**
 * Noted (and the app exits at once) when a window comes in front: run-electron.mjs fails the test on seeing it. Some things show a
 * window without the fixture calling anything: a page's alert() or confirm() makes Electron put up a native dialog and show the window
 * that holds the page, even though the app is never activated (the front app does not change; the window is simply on screen over the
 * person's own). The driver answers the dialog over CDP, which does not close Electron's dialog.
 */
const VIOLATION = "BACKGROUND_VIOLATION";
let violated = false;
function violation(message) {
  if (violated) return;
  violated = true;
  note(`${VIOLATION} ${message}`);
  app.exit(70);
}

/** A window of the process was shown: only the transparent windows backgroundWindow shows are allowed to be. */
function shown(window) {
  if (!onScreenWindows.has(window))
    violation(`window ${window.id} was shown: a fixture window is never shown`);
  else if (window.getOpacity() !== 0)
    violation(`window ${window.id} was shown and is not transparent`);
}
const tookFocus = (window) => violation(`window ${window.id} took the focus`);
/**
 * Looked at on a short timer as well as on the events. Measured (Electron 45.5, macOS): a native dialog's show sends "show" about 0.2 s
 * after the window is reported visible, and the window stays visible; showInactive() sends no "show", and isVisible() is true for a
 * moment after it and false again 100 ms later. So neither alone sees everything; the timer sees a shown window sooner, and the
 * event sees one the timer misses.
 */
function look(window) {
  if (window.isDestroyed()) return;
  if (window.isFocused()) tookFocus(window);
  if (window.isVisible()) shown(window);
}

/**
 * Every function of Electron's `dialog` (the JavaScript ones: a page's alert() and confirm() reach Electron's own dialog.showMessageBox,
 * so they end the run too) is replaced with a stand-in that ends the run with a violation naming it and throws, so a caller that waits
 * for the answer (the Sync ones) never goes on as if it had one. A fixture that has to see such a call replaces the stand-in with a
 * stand-in of its own, as browser-actions-main.cjs does. Native panels Electron opens from C++ do not pass through here.
 */
function stubDialogs() {
  for (const name of Object.keys(dialog))
    if (typeof dialog[name] === "function")
      dialog[name] = refuse(`dialog.${name}`, "puts a native box in front of the person", true);
}

/** Each of these opens the DevTools window, which is a window of its own (detached, it is in front of the person's). */
const DEVTOOLS_CALLS = [
  "openDevTools",
  "toggleDevTools",
  "inspectElement",
  "inspectServiceWorker",
  "inspectSharedWorker",
  "inspectSharedWorkerById",
];

/** The app is a background process: no Dock icon, never activated, and closing the last window does not end it. */
function background() {
  if (process.platform === "darwin" && typeof app.setActivationPolicy === "function")
    app.setActivationPolicy("prohibited");
  else app.dock?.hide();
  app.on("window-all-closed", () => {});
  stubDialogs();
  app.on("browser-window-created", (_event, window) => {
    window.on("show", () => shown(window));
    window.on("focus", () => tookFocus(window));
  });
  // (The debugger the driver uses is not DevTools: it goes on working.)
  app.on("web-contents-created", (_event, contents) => {
    for (const name of DEVTOOLS_CALLS)
      contents[name] = refuse(
        `webContents.${name}`,
        "opens a window in front of the person using this Mac",
        true,
      );
  });
  // BaseWindow.getAllWindows() has the BrowserWindows too. A BaseWindow raises no browser-window-created, so only this finds it.
  app
    .whenReady()
    .then(() => setInterval(() => BaseWindow.getAllWindows().forEach(look), 20).unref());
}

/**
 * A window that is never shown and cannot take focus. `onScreen` puts it where the page counts as visible (a 30 px sliver at the
 * right edge of the display, fully transparent), still without showing it in front of anything: it is shown with showInactive.
 * focus(), show() and moveTop() throw, on the window and on its contents.
 */
function backgroundWindow(options = {}, { onScreen = false } = {}) {
  const opts = { enableLargerThanScreen: true, ...options };
  const window = new BrowserWindow({ ...opts, show: false, focusable: false });
  if (!onScreen && options.width != null && options.height != null)
    window.setSize(options.width, options.height);
  if (onScreen) {
    const { screen } = require("electron");
    const display = screen.getPrimaryDisplay().bounds;
    window.setBounds({
      x: display.x + display.width - 30,
      y: 100,
      width: options.width ?? 800,
      height: options.height ?? 600,
    });
    window.setOpacity(0);
    // Fully transparent but on screen: it must not swallow the clicks of whoever is working underneath.
    window.setIgnoreMouseEvents(true);
    onScreenWindows.add(window);
    window.showInactive();
  }
  window.focus = refuse("BrowserWindow.focus");
  window.show = refuse("BrowserWindow.show");
  window.moveTop = refuse("BrowserWindow.moveTop");
  window.webContents.focus = refuse("webContents.focus");
  return window;
}

module.exports = { background, backgroundWindow, isStandIn, DEVTOOLS_CALLS };
