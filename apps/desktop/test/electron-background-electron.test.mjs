import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// A test run never brings a window in front of the person using the Mac (test/fixtures/electron-background.cjs), never puts up a native
// box, and never leaves an Electron error box on screen. Both happened: a page's alert() in an agent's view made Electron show the window
// holding the view, with the app never activated (the front app did not change, so a rule about focus could not see it); and a fixture
// that crashed, or could not load, made Electron put up "A JavaScript error occurred in the main process" and wait for someone to close
// it. The helper now ends any run that shows a window or calls a native dialog, the runner's entry point ends any run that crashes, and
// run-electron.mjs fails the test that ran it on what either said. What a page's dialog does to a view is tested with the view
// (browser-*-electron.test.mjs); this runs the guard and the entry point themselves.
const main = join(root, "test", "fixtures", "electron-background-main.cjs");

for (const how of ["event", "poll"])
  test(
    `the guard ends a run in which a window is reported shown (${how}), and the runner fails the test with what it saw`,
    { skip: skipReason, timeout: 60_000 },
    async () => {
      await assert.rejects(
        runElectron({ main, env: { JAI_ONLY: `control-${how}` }, timeoutMs: 50_000 }),
        /BACKGROUND_VIOLATION window \d+ was shown: a fixture window is never shown/,
      );
    },
  );

// A BaseWindow raises no browser-window-created and is not in BrowserWindow.getAllWindows(): the poll has to look at BaseWindow's list.
test(
  "the guard sees a BaseWindow that is reported shown",
  { skip: skipReason, timeout: 60_000 },
  async () => {
    await assert.rejects(
      runElectron({ main, env: { JAI_ONLY: "control-base-window" }, timeoutMs: 50_000 }),
      /BACKGROUND_VIOLATION window \d+ was shown: a fixture window is never shown/,
    );
  },
);

// Electron answers a crash in the main process with a box: a window in front of the person, with the focus, that keeps the process alive
// until it is closed. The runner's entry point listens for the crash instead (an unhandled rejection is only a warning in Electron 45.5).
for (const when of ["load", "later", "rejection"])
  test(
    `a fixture that crashes (${when}) ends with what happened and no Electron error box`,
    { skip: skipReason, timeout: 30_000 },
    async () => {
      await assert.rejects(
        runElectron({ main, env: { JAI_ONLY: `crash-${when}` }, timeoutMs: 15_000 }),
        /FIXTURE_CRASH Error: a fixture that (cannot load|crashes later|rejects)/,
      );
    },
  );

// The note is printed, and the app exits at once (a shown window never waits for a flush). With about 2 MB still queued in the stdout
// pipe the print is lost: the review of #962 lost the note in 3 runs of 3, and a fixture that printed its RESULT, then 2 MB, then threw
// was taken for a pass. So the note is also appended to a file the runner names (JAI_FIXTURE_REPORT) before the exit, and read after it.
for (const [what, note] of [
  ["crash", /FIXTURE_CRASH Error: a fixture that crashes with output queued/],
  ["rejection", /FIXTURE_CRASH Error: a fixture that rejects with output queued/],
  ["violation", /BACKGROUND_VIOLATION window \d+ was shown: a fixture window is never shown/],
])
  test(
    `a ${what} with 2 MB of output still queued ends with its note`,
    { skip: skipReason, timeout: 30_000 },
    async () => {
      await assert.rejects(
        runElectron({ main, env: { JAI_ONLY: `queued-${what}` }, timeoutMs: 20_000 }),
        note,
      );
    },
  );

test(
  "a fixture that printed its RESULT, then 2 MB, then threw is a failure, not a pass",
  { skip: skipReason, timeout: 30_000 },
  async () => {
    await assert.rejects(
      runElectron({ main, env: { JAI_ONLY: "result-then-crash" }, timeoutMs: 20_000 }),
      /FIXTURE_CRASH Error: a fixture that crashes with output queued/,
    );
  },
);

// Writing the file must never be what stops the exit: with the file lost, the note is still printed and the run still ends.
for (const [what, note] of [
  ["crash", /FIXTURE_CRASH Error: a fixture that crashes while its report cannot be written/],
  ["violation", /BACKGROUND_VIOLATION window \d+ was shown: a fixture window is never shown/],
])
  test(
    `a ${what} whose report file cannot be written still ends the run`,
    { skip: skipReason, timeout: 30_000 },
    async () => {
      await assert.rejects(
        runElectron({ main, env: { JAI_ONLY: `${what}-unwritable-report` }, timeoutMs: 15_000 }),
        note,
      );
    },
  );

// The only ways an app may end are its own exit with the code the caller expects (0; 3 where a fixture refuses to start on purpose), and
// 1 with an `error` of its own in its RESULT. Anything else lost a note, or never ended by itself, whatever was printed before.
for (const code of [1, 70, 3])
  test(
    `an app that exits with ${code} and says nothing of why, when 0 is expected, is a failure`,
    { skip: skipReason, timeout: 30_000 },
    async () => {
      await assert.rejects(
        runElectron({ main, env: { JAI_ONLY: `exit-${code}` }, timeoutMs: 15_000 }),
        new RegExp(`exited with code ${code}, not 0, and left no note`),
      );
    },
  );

test(
  "an app that exits with the code the caller expects, or with 1 and an error of its own, is not a failure",
  { skip: skipReason, timeout: 30_000 },
  async () => {
    const expected = await runElectron({
      main,
      env: { JAI_ONLY: "exit-3" },
      exitCode: 3,
      timeoutMs: 15_000,
    });
    assert.equal(expected.code, 3);
    const failed = await runElectron({
      main,
      env: { JAI_ONLY: "exit-1-error" },
      timeoutMs: 15_000,
    });
    assert.deepEqual([failed.code, failed.result.error], [1, "on purpose"]);
  },
);

// Only the hang waits for the time limit (3 s); the others end by themselves, so their limit is generous for a slow start. Each message
// must also carry the RESULT the run printed first: a run that fails without it is a failure for another reason.
for (const [how, why, timeoutMs] of [
  ["hang", /the app was killed after 3000 ms, the time limit/, 3_000],
  ["sigkill", /the app was ended by SIGKILL/, 15_000],
  ["null-throw", /FIXTURE_CRASH \(what was thrown cannot be printed\)/, 15_000],
])
  test(
    `a run that prints its RESULT and then goes wrong (${how}) is a failure, not a pass`,
    { skip: skipReason, timeout: 30_000 },
    async () => {
      await assert.rejects(
        runElectron({ main, env: { JAI_ONLY: `result-then-${how}` }, timeoutMs }),
        (error) => {
          assert.match(error.message, why);
          assert.ok(error.message.includes('RESULT {"ok":1}'), error.message.slice(0, 500));
          return true;
        },
      );
    },
  );

// A native dialog is a box in front of the person (and a page's alert() goes through dialog.showMessageBox). Each call is a stand-in that
// ends the run with a violation naming it. The fixture checks that it is the stand-in before it calls it, and never calls the real one.
const DIALOG_CALLS = [
  "showMessageBox",
  "showMessageBoxSync",
  "showErrorBox",
  "showOpenDialog",
  "showOpenDialogSync",
  "showSaveDialog",
  "showSaveDialogSync",
  "showCertificateTrustDialog",
];
// One call is run to the end through its stand-in (showMessageBox is the page-alert test's); the test below calls all of them, with the exit stood in.
test(
  "a dialog call ends the run with a violation that names it",
  { skip: skipReason, timeout: 30_000 },
  async () => {
    await assert.rejects(
      runElectron({ main, env: { JAI_ONLY: "dialog-showMessageBoxSync" }, timeoutMs: 15_000 }),
      /BACKGROUND_VIOLATION dialog\.showMessageBoxSync\(\) was called/,
    );
  },
);

test(
  "every dialog and DevTools call stops the code that made it, and the exit it asks for is the violation's",
  { skip: skipReason, timeout: 30_000 },
  async () => {
    await assert.rejects(
      runElectron({ main, env: { JAI_ONLY: "stand-ins-stop-the-caller" }, timeoutMs: 15_000 }),
      (error) => {
        assert.match(
          error.message,
          /^BACKGROUND_VIOLATION (dialog|webContents)\.\w+\(\) was called/,
        );
        const line = error.message.split("\n").find((text) => text.startsWith("RESULT "));
        assert.ok(line, "the fixture got as far as its RESULT: " + error.message.slice(0, 2000));
        const { calls, exits } = JSON.parse(line.slice(7));
        assert.deepEqual(exits, [70]);
        for (const name of [
          ...DIALOG_CALLS.map((name) => `dialog.${name}`),
          ...DEVTOOLS_CALLS.map((name) => `webContents.${name}`),
        ])
          assert.ok(name in calls, `${name} is called`);
        for (const [name, call] of Object.entries(calls)) {
          assert.equal(call.stub, true, `${name} is the stand-in`);
          assert.match(
            call.threw,
            new RegExp(`${name.replace(".", "\\.")}\\(\\)`),
            `${name} throws`,
          );
        }
        return true;
      },
    );
  },
);

// A page's alert() is Electron's own call of dialog.showMessageBox (lib/browser/api/web-contents.ts, `-run-dialog`), so the stand-in ends
// the run with a violation that names it, before any window is shown.
test(
  "a page's alert() in a window that has not turned dialogs off ends the run, naming dialog.showMessageBox",
  { skip: skipReason, timeout: 30_000 },
  async () => {
    await assert.rejects(
      runElectron({ main, env: { JAI_ONLY: "page-alert" }, timeoutMs: 20_000 }),
      /BACKGROUND_VIOLATION dialog\.showMessageBox\(\) was called/,
    );
  },
);

// Detached DevTools is a window of its own. The calls that open it (and the ones that toggle it or inspect something) are stand-ins that
// end the run like a dialog does, so catching what they throw does not make the run pass; the debugger, which the driver drives pages
// with, is not DevTools and goes on working.
const DEVTOOLS_CALLS = [
  "openDevTools",
  "toggleDevTools",
  "inspectElement",
  "inspectServiceWorker",
  "inspectSharedWorker",
  "inspectSharedWorkerById",
];
test(
  "a caught openDevTools still fails the run, naming the call",
  { skip: skipReason, timeout: 30_000 },
  async () => {
    await assert.rejects(
      runElectron({ main, env: { JAI_ONLY: "devtools-caught" }, timeoutMs: 15_000 }),
      /BACKGROUND_VIOLATION webContents\.openDevTools\(\) was called/,
    );
  },
);

test(
  "the debugger still drives a page while the DevTools calls are stand-ins",
  { skip: skipReason, timeout: 30_000 },
  async () => {
    const { result } = await runElectron({
      main,
      env: { JAI_ONLY: "devtools-cdp" },
      timeoutMs: 15_000,
    });
    assert.deepEqual(result, { cdp: 42, opened: false });
  },
);
