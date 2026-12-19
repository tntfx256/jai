// Shared by the Electron tests of the browser driver: bundle some TypeScript modules for Electron's main process, run a fixture main
// in a temporary user-data folder, and read back its one RESULT line. The Electron tests skip under `test:electron` (which runs
// node tests inside Electron, ELECTRON_RUN_AS_NODE) and when the binary is missing.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const electronBinary = createRequire(join(root, "package.json"))("electron");
export const electronAvailable =
  typeof electronBinary === "string" &&
  existsSync(electronBinary) &&
  process.platform === "darwin" &&
  !process.env.ELECTRON_RUN_AS_NODE;
export const skipReason = electronAvailable
  ? false
  : "needs the Electron binary on macOS and a normal node (not ELECTRON_RUN_AS_NODE)";

/**
 * What Electron starts: a crash in the fixture must never put up Electron's own "A JavaScript error occurred in the main process" box,
 * which is a window in front of whatever the person is doing, takes the focus, and keeps the process alive until someone closes it.
 * Electron shows it unless something else listens for uncaughtException, so this does, says what happened on stdout and ends the app. It
 * loads the fixture, which is copied next to it as fixture.cjs, so a fixture that cannot even load (a missing file, a missing variable)
 * is stopped the same way. An unhandled rejection is not an uncaught exception in Electron 45.5 (it prints a warning and the app runs
 * on, so the run would hang until its time limit), so that is listened for too and ends the run the same way.
 *
 * The note is also appended to the file JAI_FIXTURE_REPORT names (runElectron makes one for each run) before the exit, which follows at
 * once: what console.log has queued is lost with it, and with about 2 MB waiting in the stdout pipe it was. The runner reads the file. Not
 * fs.writeSync(1): stdout's pipe does not block, so that can throw EAGAIN exactly when it is full, and it can land in the middle of a
 * line. A failure to write the file never stops the exit. electron-background.cjs does the same for the notes it makes.
 */
export const BOOTSTRAP = `const { app } = require("electron");
const fs = require("node:fs");
const crash = (error) => {
  let text = "FIXTURE_CRASH (what was thrown cannot be printed)";
  try {
    text = "FIXTURE_CRASH " + String((error && error.stack) || error);
  } catch {}
  try {
    if (process.env.JAI_FIXTURE_REPORT) fs.appendFileSync(process.env.JAI_FIXTURE_REPORT, text + "\\n");
  } catch {}
  try {
    console.log(text);
  } catch {}
  app.exit(1);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);
require("./fixture.cjs");
`;

/** A long output keeps its ends: the first and the last lines say what happened. */
const shorten = (text, max = 20_000) =>
  text.length <= max
    ? text
    : `${text.slice(0, max / 2)}\n... (${text.length - max} characters left out) ...\n${text.slice(-max / 2)}`;

/**
 * Runs `main` (a CommonJS file) under Electron, with every entry of `bundles` ({ "name.cjs": "src/file.ts" }) built next to it so the
 * fixture can require("./name.cjs"). Resolves to the parsed RESULT line, the whole output and the exit code. Rejects with the note when the
 * run ended with a violation or a crash (read from the report file, or else from the output); when it was killed (by the time limit, which
 * the error says, or by a signal); and when it exited with any code but `exitCode`, except with 1 and an `error` of its own in its RESULT.
 *
 * `exitCode` is the code the app is expected to end with: 0, except where a fixture refuses to start on purpose (the cookie tests: 3).
 * `binary` runs another copy of Electron (the executable inside its .app) and `args` adds command-line switches after the usual ones.
 * `userDataDir` is a folder the caller owns, made and removed by the caller: a run that has to see what an earlier run stored (cookies
 * after a relaunch) names the same one. `appName` is the package name of the fixture app, the name Electron builds its
 * `<name> Safe Storage` Keychain item from when cookie encryption is on; a test of that never uses `jai-desktop`, JAI's own.
 */
export async function runElectron({
  main,
  bundles = {},
  env = {},
  timeoutMs = 90_000,
  binary = electronBinary,
  args = [],
  exitCode = 0,
  userDataDir,
  appName = "browser-fixture",
}) {
  const temp = await mkdtemp(join(tmpdir(), "jai-browser-electron-"));
  try {
    const app = join(temp, "app");
    const report = join(temp, "report.txt");
    await mkdir(app);
    for (const [name, source] of Object.entries(bundles))
      await build({
        entryPoints: [join(root, source)],
        bundle: true,
        format: "cjs",
        platform: "node",
        // The app's preload is one of these (it asks Electron for its own modules); nothing else here imports Electron.
        external: ["electron"],
        outfile: join(app, name),
        logLevel: "silent",
      });
    await copyFile(main, join(app, "fixture.cjs"));
    await writeFile(join(app, "main.cjs"), BOOTSTRAP);
    await writeFile(join(app, "package.json"), JSON.stringify({ name: appName, main: "main.cjs" }));
    const child = spawn(
      binary,
      [
        app,
        `--user-data-dir=${userDataDir ?? join(temp, "data")}`,
        "--no-sandbox-warnings",
        ...args,
      ],
      {
        env: {
          ...process.env,
          JAI_FIXTURES: join(root, "test", "fixtures"),
          ...env,
          JAI_FIXTURE_REPORT: report,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const { code, signal } = await new Promise((done) =>
      child.on("exit", (code, signal) => done({ code, signal })),
    );
    clearTimeout(timer);
    // What the run said just before it ended itself, in the report file: stdout can lose it (see BOOTSTRAP), so stdout is only the fallback.
    const notes = await readFile(report, "utf8").catch(() => "");
    const noted = (prefix) =>
      [notes, out].map((text) => text.split("\n").find((t) => t.startsWith(prefix))).find(Boolean);
    // A window came in front of the person's own (electron-background.cjs stops the run at once): never a pass, whatever else printed.
    const violation = noted("BACKGROUND_VIOLATION ");
    if (violation) throw new Error(violation + "\n" + shorten(out) + err);
    const crash = noted("FIXTURE_CRASH ");
    if (crash) throw new Error(crash + "\n" + shorten(out) + err);
    // Whatever it printed first, a run that did not end by itself is not a pass.
    if (timedOut || signal)
      throw new Error(
        `the app was ${timedOut ? `killed after ${timeoutMs} ms, the time limit` : `ended by ${signal}`}:\n` +
          shorten(out) +
          err,
      );
    const line = out.split("\n").find((text) => text.startsWith("RESULT "));
    if (!line)
      throw new Error(`the fixture reported nothing (exit code ${code}):\n` + shorten(out) + err);
    const result = JSON.parse(line.slice(7));
    // 70 is the guard's exit and 1 the entry point's (a fixture also exits with 1 when its RESULT says why, in `error`): a run that ends
    // with any other code than the one expected, and nothing to show for it, lost its note.
    if (code !== exitCode && !(code === 1 && result.error))
      throw new Error(
        `the app exited with code ${code}, not ${exitCode}, and left no note of why:\n` +
          shorten(out) +
          err,
      );
    return { result, out, err, code };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
