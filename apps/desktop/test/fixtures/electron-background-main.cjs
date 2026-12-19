// Runs under the real Electron, started by electron-background-electron.test.mjs: the guard of electron-background.cjs and the entry
// point run-electron.mjs makes, run against what they are for. It prints one RESULT line, or the run ends before it can.
//
// JAI_ONLY=control-event and JAI_ONLY=control-poll run the guard's own check, without showing anything: a never-shown window that is
// reported shown (the event, then what isVisible() says) must end the run at once. control-base-window is control-poll for a hidden
// BaseWindow, which raises no browser-window-created and is not in BrowserWindow.getAllWindows(). Electron's reports are made up here
// because a real one would put a window in front of the person: the guard's wiring is what is checked. What a real report looks like
// was measured: a page's alert() in an agent's view, before it had `disableDialogs`, made Electron show the window that holds the view
// (a "show" event 0.2 s after isVisible turned true) although the app was never activated.
//
// JAI_ONLY=crash-load, crash-later and crash-rejection run a fixture that crashes (while it loads, in a timer after the app is ready,
// and by an unhandled rejection): the run must end with what happened, and Electron must not put up its own error box, which is a
// window in front of the person. The queued-* modes do the same with about 2 MB of output still waiting in the stdout pipe when the
// run ends (a crash, a rejection, a violation), and result-then-crash prints its RESULT first: the note must survive, whatever the
// pipe still holds. crash-unwritable-report and violation-unwritable-report lose the report file the note is written to: the run
// must still end at once. exit-<n> ends the run with that code and a RESULT without an error; exit-1-error with one; result-then-hang,
// result-then-sigkill and result-then-null-throw print their RESULT and then do not end by themselves, are killed, or throw something
// that cannot be printed: none is a pass.
//
// JAI_ONLY=dialog-<name> calls a native dialog function (never the real one: it must be the guard's stand-in, which is asserted first,
// and the run ends if it is not); stand-ins-stop-the-caller calls every dialog and DevTools stand-in with app.exit stood in, to see that
// each throws; page-alert loads a page that alerts, which Electron answers by calling dialog.showMessageBox, in a window that has not
// turned dialogs off. devtools-caught calls openDevTools (the stand-in, asserted first) and catches what it throws: the run must
// still fail. devtools-cdp drives a page through the debugger, which must go on working with the stand-ins in place.
if (process.env.JAI_ONLY === "crash-load") throw new Error("a fixture that cannot load");
const { app, BaseWindow, dialog } = require("electron");
const path = require("node:path");
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));

background.background();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const only = process.env.JAI_ONLY ?? "";

/**
 * About 2 MB written in one go: the pipe takes what it can hold and the rest stays queued until the event loop runs again, which is
 * what the stdout pipe still holds when the run ends. So it is written in the same turn as whatever ends the run.
 */
function flood() {
  process.stdout.write("x".repeat(2 * 1024 * 1024 - 1) + "\n");
}

/** What the run says when it reaches the end of a mode that should have been ended by the guard or the entry point. */
function reachedTheEnd(what) {
  console.log("RESULT " + JSON.stringify({ [what]: "did not end the run" }));
  app.exit(0);
}

app.whenReady().then(async () => {
  if (
    /^(crash-later|crash-rejection|queued-crash|queued-rejection|result-then-crash)$/.test(only)
  ) {
    if (only === "result-then-crash")
      console.log("RESULT " + JSON.stringify({ before: "the crash" }));
    setTimeout(() => {
      if (only.startsWith("queued-") || only === "result-then-crash") flood();
      if (only === "crash-later") throw new Error("a fixture that crashes later");
      if (only === "queued-crash" || only === "result-then-crash")
        throw new Error("a fixture that crashes with output queued");
      if (only === "queued-rejection")
        Promise.reject(new Error("a fixture that rejects with output queued"));
      else Promise.reject(new Error("a fixture that rejects"));
    }, 50);
    // The crash has ended the run by now; reaching this line is the failure.
    await wait(2000);
    reachedTheEnd("crash");
    return;
  }
  if (only === "crash-unwritable-report" || only === "violation-unwritable-report") {
    // The file the note goes to cannot be written (its folder does not exist): the note still goes to stdout, and the run still ends.
    process.env.JAI_FIXTURE_REPORT = path.join(
      path.dirname(process.env.JAI_FIXTURE_REPORT),
      "no-such-folder",
      "report.txt",
    );
    if (only === "violation-unwritable-report") {
      const window = background.backgroundWindow({ width: 60, height: 60 });
      window.isVisible = () => true;
    } else
      setTimeout(() => {
        throw new Error("a fixture that crashes while its report cannot be written");
      }, 50);
    await wait(2000);
    reachedTheEnd("crash");
    return;
  }
  if (/^exit-\d+$/.test(only) || only === "exit-1-error") {
    console.log(
      "RESULT " + JSON.stringify(only === "exit-1-error" ? { error: "on purpose" } : { ok: 1 }),
    );
    app.exit(Number(only.split("-")[1]));
    return;
  }
  if (/^result-then-(hang|sigkill|null-throw)$/.test(only)) {
    // The RESULT is out (written, then waited for) before the run goes wrong: none of these is a pass.
    await new Promise((done) =>
      process.stdout.write("RESULT " + JSON.stringify({ ok: 1 }) + "\n", done),
    );
    if (only === "result-then-sigkill") process.kill(process.pid, "SIGKILL");
    else if (only === "result-then-null-throw")
      setTimeout(() => {
        throw Object.create(null);
      }, 50);
    await new Promise(() => {});
  }
  if (only === "queued-violation") {
    const window = background.backgroundWindow({ width: 60, height: 60 });
    // The guard's own look reaches this: the flood and the violation are in the same turn.
    window.isVisible = () => (flood(), true);
    await wait(1000);
    reachedTheEnd("guard");
    return;
  }
  if (only === "control-base-window") {
    // A BaseWindow that is never shown: the guard has to find it without an event (new BaseWindow raises none).
    const window = new BaseWindow({ show: false, width: 60, height: 60 });
    window.isVisible = () => true;
    await wait(1000);
    reachedTheEnd("guard");
    return;
  }
  if (only.startsWith("dialog-")) {
    const name = only.slice("dialog-".length);
    // Never the real one: a real call puts up a native box in front of the person. The stand-in is checked before it is called.
    if (!background.isStandIn(dialog[name])) {
      console.log("RESULT " + JSON.stringify({ stub: false, name, kind: typeof dialog[name] }));
      app.exit(0);
      return;
    }
    dialog[name]();
    await wait(1000);
    reachedTheEnd("dialog");
    return;
  }
  if (only === "stand-ins-stop-the-caller") {
    // app.exit is stood in, so a call returns to the fixture if it can: each stand-in has to throw. Nothing real is called.
    const contents = background.backgroundWindow({ width: 60, height: 60 }).webContents;
    const calls = {};
    const exits = [];
    const exit = app.exit;
    app.exit = (code) => void exits.push(code);
    try {
      const all = [
        ...Object.keys(dialog)
          .filter((name) => typeof dialog[name] === "function")
          .map((name) => [`dialog.${name}`, dialog[name]]),
        ...background.DEVTOOLS_CALLS.map((name) => [`webContents.${name}`, contents[name]]),
      ];
      for (const [label, call] of all) {
        const stub = background.isStandIn(call);
        let threw = null;
        if (stub)
          try {
            call();
          } catch (error) {
            threw = String(error.message);
          }
        calls[label] = { stub, threw };
      }
    } finally {
      app.exit = exit;
    }
    console.log("RESULT " + JSON.stringify({ calls, exits }));
    app.exit(0);
    return;
  }
  if (only === "page-alert") {
    // The window has not turned dialogs off, so the page's alert() makes Electron call dialog.showMessageBox(parent, options). Only when
    // that is the stand-in is the page loaded at all.
    if (!background.isStandIn(dialog.showMessageBox)) {
      console.log("RESULT " + JSON.stringify({ stub: false }));
      app.exit(0);
      return;
    }
    const window = background.backgroundWindow({ width: 60, height: 60 });
    window.loadURL("data:text/html,<script>alert('hello')</script>");
    // The test gives the run 20 s: the guard ends it as soon as the page has loaded and alerted, however slow the start is.
    await wait(15_000);
    reachedTheEnd("alert");
    return;
  }
  if (only === "devtools-caught" || only === "devtools-cdp") {
    const contents = background.backgroundWindow({ width: 60, height: 60 }).webContents;
    // Never the real call: a real one opens a DevTools window.
    const real = background.DEVTOOLS_CALLS.filter((name) => !background.isStandIn(contents[name]));
    if (real.length) {
      console.log("RESULT " + JSON.stringify({ stub: false, real }));
      app.exit(0);
      return;
    }
    if (only === "devtools-caught") {
      try {
        contents.openDevTools({ mode: "detach" });
      } catch {}
      console.log("RESULT " + JSON.stringify({ caught: true }));
      await wait(1000);
      reachedTheEnd("devtools");
      return;
    }
    // The debugger is not the DevTools window: the driver's own channel must go on working.
    await contents.loadURL("data:text/html,<title>x</title>");
    contents.debugger.attach("1.3");
    const evaluated = await contents.debugger.sendCommand("Runtime.evaluate", {
      expression: "6 * 7",
    });
    contents.debugger.detach();
    console.log(
      "RESULT " +
        JSON.stringify({ cdp: evaluated.result.value, opened: contents.isDevToolsOpened() }),
    );
    app.exit(0);
    return;
  }
  const window = background.backgroundWindow({ width: 60, height: 60 });
  if (only === "control-event") window.emit("show");
  else window.isVisible = () => true;
  // The guard has ended the run by now; reaching this line is the failure.
  await wait(1000);
  reachedTheEnd("guard");
});
