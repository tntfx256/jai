// Run only with a disposable fork package: node rehearse-packaged-profile.mjs /path/to/fork.app
// The copied app is isolated, modified, re-signed ad hoc, run twice and deleted. The input is never changed.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { schemaVersion } from "@jai/engine/schema";
import { seedOldProfile } from "./old-profile.mjs";

const input = process.argv[2];
if (!input || !path.isAbsolute(input) || !input.endsWith(".app"))
  throw new Error("Name an absolute path to a fork app.");
const originalPlist = path.join(input, "Contents/Info.plist");
const originalId = execFileSync(
  "/usr/libexec/PlistBuddy",
  ["-c", "Print :CFBundleIdentifier", originalPlist],
  { encoding: "utf8" },
).trim();
if (!originalId.startsWith("com.jai.") && !originalId.startsWith("com.example.jai."))
  throw new Error("Only a non-official JAI fork is accepted.");
if (existsSync(path.join(input, "Contents/MacOS/jai-wake")))
  throw new Error("The fork must not contain the production wake client.");
const temporary = mkdtempSync(path.join(tmpdir(), "jai-packaged-profile-"));
const appPath = path.join(temporary, "Fixture.app");
const profile = path.join(temporary, "profile");
const bundle = `com.jai.profiletest.t${randomBytes(12).toString("hex")}`;
function replaceOnce(source, before, after) {
  if (source.split(before).length !== 2)
    throw new Error(`Fixture cannot find unique host seam: ${before}`);
  return source.replace(before, after);
}
try {
  execFileSync("/usr/bin/ditto", [input, appPath]);
  const plist = path.join(appPath, "Contents/Info.plist");
  execFileSync("/usr/libexec/PlistBuddy", ["-c", `Set :CFBundleIdentifier ${bundle}`, plist]);
  execFileSync("/usr/libexec/PlistBuddy", ["-c", "Add :LSUIElement bool true", plist]);
  const appRoot = path.join(appPath, "Contents/Resources/app");
  const manifestPath = path.join(appRoot, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.name = `jai-profiletest-${bundle}`;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const mainPath = path.join(appRoot, "dist/main.js");
  let main = readFileSync(mainPath, "utf8");
  main = replaceOnce(main, "protocol, safeStorage, session", "protocol, session");
  const isolation = `
import fixtureNodeNet from 'node:net';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const safeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (value) => Buffer.from('fixture:' + value),
  decryptStringAsync: async (buffer) => ({
    result: buffer.toString().slice(8),
    shouldReEncrypt: false,
  }),
};
globalThis.fetch = async () => { throw new Error('Offline fixture: network disabled'); };
fixtureNodeNet.Socket.prototype.connect = () => { throw new Error('Offline fixture: sockets disabled'); };
for (const name of ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']) {
  childProcess[name] = () => { throw new Error('Offline fixture: subprocess disabled'); };
}
syncBuiltinESMExports();
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
if (process.platform === 'darwin') app.setActivationPolicy('prohibited');
app.focus = () => {};
BrowserWindow.prototype.show = () => {};
BrowserWindow.prototype.showInactive = () => {};
BrowserWindow.prototype.focus = () => {};
for (const name of Object.keys(dialog)) {
  if (typeof dialog[name] === 'function') {
    dialog[name] = () => { throw new Error('Unexpected native dialog in background fixture'); };
  }
}
app.on('browser-window-created', (_event, win) => {
  win.on('show', () => {
    console.error('BACKGROUND_VIOLATION shown window');
    app.exit(70);
  });
  win.on('focus', () => {
    console.error('BACKGROUND_VIOLATION focused window');
    app.exit(70);
  });
});
console.error('PROFILE_FIXTURE bootstrap');
app.whenReady().then(() => console.error('PROFILE_FIXTURE app ready'));
`;
  main = isolation + main;
  main = replaceOnce(
    main,
    "async function start() {",
    'async function start() { console.error("PROFILE_FIXTURE host starting");',
  );
  main = replaceOnce(
    main,
    "    await window.loadFile(pagePath);",
    '    console.error("PROFILE_FIXTURE loading page"); await window.loadFile(pagePath); console.error("PROFILE_FIXTURE page loaded");',
  );
  main = replaceOnce(main, "loginItem: installed", "loginItem: false");
  if (!main.includes("clientPath: null")) throw Error("Expected deferred system wake.");
  main = replaceOnce(
    main,
    "if (!openedAtLogin)\n        showWindow();",
    "if (!openedAtLogin) { /* hidden test window */ }",
  );
  main = replaceOnce(main, "    startGhost();", "    /* test copy: no tray or global shortcut */");
  // A failed start must end the run, not wait at its error box.
  main = replaceOnce(main, "suppressed: hiddenInstalledFixture", "suppressed: true");
  const probe = `
    const fixtureChat = engine.getChat("chat");
    const fixtureData = {
      title: fixtureChat.title, draft: fixtureChat.draft,
      message: fixtureChat.messages[0]?.content,
      queued: fixtureChat.queuedMessages[0]?.content,
      decision: fixtureChat.decision?.id,
      attachment: engine.readAttachmentPreview("chat", "attachment").text,
      schedule: engine.schedules.get("schedule").schedule.name,
      setting: engine.db.prepare("SELECT value FROM settings WHERE key='fixture'").get().value,
      account: await accountStore.getKey("google:fixture@example.test"),
      schema: engine.db.prepare("PRAGMA user_version").get().user_version,
    };
    console.log("PROFILE_FIXTURE_RESULT " + JSON.stringify(fixtureData));
    quitConfirmed = true;
    app.quit();
`;
  main = replaceOnce(main, "    schedulesHost.start();", `    schedulesHost.start();\n${probe}`);
  writeFileSync(mainPath, main);
  execFileSync(process.execPath, ["--check", mainPath]);
  execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", appPath], {
    stdio: "pipe",
  });
  mkdirSync(profile);
  await seedOldProfile(profile);
  const executable = path.join(appPath, "Contents/MacOS/Electron");
  for (let attempt = 0; attempt < 2; attempt++) {
    const output = await new Promise((resolve, reject) => {
      const child = spawn(executable, [`--user-data-dir=${profile}`], {
        env: { PATH: process.env.PATH, HOME: temporary, TMPDIR: temporary },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let text = "";
      child.stdout.on("data", (part) => {
        text += part;
      });
      child.stderr.on("data", (part) => {
        text += part;
      });
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, 30000);
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timeout);
        if (timedOut) reject(new Error(`App timed out: ${text.slice(-4000)}`));
        else if (code === 0 && !signal) resolve(text);
        else reject(new Error(`App exited ${code}/${signal}: ${text.slice(-4000)}`));
      });
    });
    const line = output.split("\n").find((value) => value.startsWith("PROFILE_FIXTURE_RESULT "));
    if (!line) throw new Error(`No profile result: ${output.slice(-4000)}`);
    const result = JSON.parse(line.slice("PROFILE_FIXTURE_RESULT ".length));
    assert.deepEqual(result, {
      title: "Fixture",
      draft: "draft text",
      message: "hello",
      queued: "waiting",
      decision: "decision",
      attachment: "example attachment",
      schedule: "Fixture schedule",
      setting: '"setting"',
      account: "fixture-token",
      schema: schemaVersion,
    });
  }
  console.log(`PASS: packaged test fork ${bundle} opened and reopened the older profile`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
