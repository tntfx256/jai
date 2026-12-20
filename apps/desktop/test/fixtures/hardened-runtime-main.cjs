// This entry point replaces the fixture copy's main script selection before it is signed. It never
// initializes the production JAI runtime, profile, sessions, login items, tray or native dialogs.
const assert = require("node:assert/strict");
const { app, BaseWindow, MessageChannelMain, utilityProcess } = require("electron");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync, statSync } = require("node:fs");
const fixture = require("./hardened-runtime-config.json");

const { background } = require("./electron-background.cjs");
background();
app.setPath("userData", fixture.profile);
app.on("browser-window-created", () => app.exit(70));

const workerEnv = Object.fromEntries(
  ["PATH", "HOME", "TMPDIR", "LANG", "USER"].map((key) => [key, process.env[key]]),
);
const workerPath = path.join(__dirname, "hardened-runtime-worker.cjs");
// Observed on the pinned Electron/macOS runtime even with explicit env. These are injected
// system process-launch keys, not inherited credential or configuration variables.
const platformEnvKeys = new Set(["MACH_PORT_RENDEZVOUS_PEER_VALDATION", "__CF_USER_TEXT_ENCODING"]);

// Exercise normal utilityProcess and disclaim without opting out of library validation. No TCC
// requests are made in this smoke test. The two modes must both support the same ESM and RPC.
async function runUtility(disclaim) {
  const { port1, port2 } = new MessageChannelMain();
  const child = utilityProcess.fork(workerPath, [fixture.entry], {
    cwd: fixture.profile,
    env: workerEnv,
    stdio: ["ignore", "pipe", "pipe"],
    serviceName: `JAI Hardened Runtime Fixture (${disclaim ? "disclaim" : "normal"})`,
    allowLoadingUnsignedLibraries: false,
    disclaim,
  });
  const output = [];
  child.stderr?.on("data", (chunk) => output.push(chunk.toString()));
  let outcome;
  let executable;
  let failure;
  const timeout = setTimeout(() => {
    failure = Error("Utility process timed out");
    child.kill();
  }, 15000);
  try {
    await new Promise((resolve, reject) => {
      child.once("spawn", () => {
        try {
          // Read the actual process executable from the host, not its self-reported name.
          executable = execFileSync("/bin/ps", ["-ww", "-p", String(child.pid), "-o", "comm="], {
            encoding: "utf8",
          }).trim();
          assert.ok(
            executable.endsWith("/Electron Helper.app/Contents/MacOS/Electron Helper"),
            executable,
          );
          child.postMessage("fixture-channel", [port2]);
        } catch (error) {
          failure = error;
          child.kill();
        }
      });
      child.once("error", (error) => {
        failure = Error(`Utility process error: ${error}`);
        child.kill();
      });
      child.once("exit", (code) => {
        if (failure || code !== 0 || !outcome)
          reject(failure ?? Error(`Utility process exited ${code}: ${output.join("")}`));
        else resolve();
      });
      port1.on("message", ({ data }) => {
        try {
          if (data.ready === true) {
            port1.postMessage({ id: 1, input: "fixture-rpc", expectedEnv: workerEnv });
            return;
          }
          assert.equal(data.id, 1);
          if (data.error) throw Error(data.error);
          outcome = data.result;
          assert.equal(outcome.pid, child.pid);
          assert.equal(outcome.electron, process.versions.electron);
          assert.equal(outcome.sqlite, 42);
          assert.equal(outcome.wasm, 42);
          assert.equal(outcome.text, "fixture-subprocess");
          assert.deepEqual(
            outcome.envKeys.filter((key) => !platformEnvKeys.has(key)),
            Object.keys(workerEnv).sort(),
          );
          assert.equal(outcome.matchesEnvironment, true);
          port1.postMessage("ack");
        } catch (error) {
          failure = error;
          child.kill();
        }
      });
      port1.start();
    });
    return { disclaim, executable, ...outcome };
  } finally {
    clearTimeout(timeout);
    port1.close();
  }
}

async function runPty() {
  // This loads the actually packaged native addon and its signed spawn-helper, not a fake runner.
  const pty = require("../node_modules/node-pty");
  const terminal = pty.spawn("/usr/bin/printf", ["fixture-pty"], {
    cwd: fixture.profile,
    env: workerEnv,
    name: "xterm",
    cols: 80,
    rows: 24,
  });
  const pid = terminal.pid;
  let text = "";
  terminal.onData((chunk) => {
    text += chunk;
  });
  const status = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      terminal.kill();
      reject(Error("PTY fixture timed out"));
    }, 5000);
    terminal.onExit((result) => {
      clearTimeout(timeout);
      resolve(result);
    });
  });
  assert.equal(status.exitCode, 0);
  assert.ok(text.includes("fixture-pty"));
  return pid;
}

function nativeHelpers() {
  const root = fixture.profile;
  const before = path.join(root, "move-source");
  const after = path.join(root, "move-destination");
  writeFileSync(before, "fixture-only");
  const directory = statSync(root, { bigint: true });
  const source = statSync(before, { bigint: true });
  execFileSync(path.join(__dirname, "file-move"), [
    root,
    "move-source",
    "move-destination",
    String(directory.ino),
    String(directory.dev),
    String(source.ino),
  ]);
  assert.equal(readFileSync(after, "utf8"), "fixture-only");
  // No-argument usage paths verify that both binaries launch without requesting access to the
  // user's audio or reminders. Actual protected-resource interactions belong to the manual gate.
  assert.throws(
    () => execFileSync(path.join(__dirname, "speech-helper"), [], { stdio: "pipe" }),
    (error) => error.status === 2 && String(error.stdout).includes("usage: speech-helper"),
  );
  const reminders = execFileSync(
    path.join(__dirname, "reminders-helper"),
    ["fixture-invalid-command"],
    { encoding: "utf8" },
  );
  assert.match(reminders, /Unknown command/);
  return true;
}

app
  .whenReady()
  .then(async () => {
    assert.equal(app.getPath("userData"), fixture.profile);
    assert.equal(BaseWindow.getAllWindows().length, 0);
    const utility = [await runUtility(false), await runUtility(true)];
    const ptyPid = await runPty();
    const helpers = nativeHelpers();
    assert.equal(BaseWindow.getAllWindows().length, 0);
    writeFileSync(
      fixture.result,
      JSON.stringify({ electron: process.versions.electron, utility, ptyPid, helpers }),
    );
    app.exit(0);
  })
  .catch((error) => {
    writeFileSync(fixture.result, JSON.stringify({ error: error?.stack ?? String(error) }));
    app.exit(72);
  });
