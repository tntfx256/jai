import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PANES,
  PERMISSION_ROWS,
  PLUTIL,
  PROBE_FOLDERS,
  TCCUTIL,
  createBundleIdReader,
  createPermissions,
  isBundleId,
  isPermissionRow,
} from "../src/permissions.ts";
import {
  NOTIFICATION_STYLE,
  USAGE_DESCRIPTIONS,
  setUsageDescriptions,
} from "../scripts/package-mac.mjs";

// Settings > Permissions' main-process module (permissions.ts) over fakes of everything it touches: Electron's systemPreferences, the
// shell, `execFile`, the file system and the clock-free time limits. Nothing here calls the real systemPreferences, runs `tccutil`,
// opens System Settings or looks at a protected folder.

const HOME = "/Users/someone";
const ID = "io.tntfx.jai.desktop";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The error a failed `opendir` throws: a code and a message that must never be read. */
const fail = (code) => Object.assign(new Error(`${code}: secret text`), { code });

/**
 * Permissions over fakes that keep every call. `folders` maps a path to what its `opendir` does: "ok", an error code, "hang" (never
 * answers; `lateFolder` answers after the limit), or a function.
 */
function setup(options = {}) {
  const calls = [];
  const state = {
    microphone: "not-determined",
    screen: "denied",
    trusted: false,
    ask: true,
    ...options.state,
  };
  const opened = [];
  const closed = [];
  const folderDefault = options.folders?.default ?? "ENOENT";
  const systemPreferences = {
    getMediaAccessStatus(type) {
      calls.push(["status", type]);
      if (state.throws?.includes(type)) throw new Error("boom");
      return state[type];
    },
    async askForMediaAccess(type) {
      calls.push(["ask", type]);
      if (state.askThrows) throw new Error("no");
      return state.ask;
    },
    isTrustedAccessibilityClient(prompt) {
      calls.push(["trusted", prompt]);
      if (state.throws?.includes("accessibility")) throw new Error("boom");
      return state.trusted;
    },
  };
  const deps = {
    systemPreferences,
    openExternal: async (url) => {
      calls.push(["open", url]);
      if (options.openThrows) throw new Error("no handler");
    },
    execFile: (file, args, opts, callback) => {
      calls.push(["exec", file, args, opts]);
      if (options.execThrows) throw new Error("spawn");
      if (options.execHangs) return;
      queueMicrotask(() => callback(options.execError ? new Error("exit 70") : null, "", ""));
    },
    fs: {
      opendir: async (path) => {
        calls.push(["opendir", path]);
        opened.push(path);
        const what = options.folders?.[path] ?? folderDefault;
        if (typeof what === "function") return what(path);
        if (what === "hang") await wait(200);
        if (what === "ok" || what === "hang")
          return {
            close: async () => {
              closed.push(path);
            },
          };
        throw fail(what);
      },
    },
    home: HOME,
    bundleId: async () => {
      calls.push(["bundleId"]);
      if ("id" in options) {
        if (options.id instanceof Error) throw options.id;
        return options.id;
      }
      return ID;
    },
    fromSource: options.fromSource ?? false,
    relaunch: () => {
      calls.push(["relaunch"]);
      if (options.relaunchThrows) throw new Error("no");
    },
    quit: () => calls.push(["quit"]),
    probeTimeoutMs: 20,
    toolTimeoutMs: 1234,
  };
  Object.assign(deps, options.deps);
  return { permissions: createPermissions(deps), calls, opened, closed };
}
const path = (folder) => join(HOME, folder);
const names = (calls) => calls.map((call) => call[0]);

/* ---------- status ---------- */

test("Microphone's status is each of the five values Electron gives, and anything else is unknown", async () => {
  const expected = {
    granted: "on",
    denied: "denied",
    "not-determined": "not-determined",
    restricted: "restricted",
    unknown: "unknown",
    surprising: "unknown",
    undefined: "unknown",
  };
  for (const [given, code] of Object.entries(expected)) {
    const { permissions } = setup({
      state: { microphone: given === "undefined" ? undefined : given },
    });
    assert.equal((await permissions.status()).microphone, code, given);
  }
});

test("Screen Recording is on only when macOS says granted, whatever else it says", async () => {
  for (const [given, code] of [
    ["granted", "on"],
    ["denied", "off"],
    ["not-determined", "off"],
    ["restricted", "off"],
    ["unknown", "off"],
  ]) {
    const { permissions, calls } = setup({ state: { screen: given } });
    assert.equal((await permissions.status()).screen, code, given);
    assert.ok(calls.some((call) => call[0] === "status" && call[1] === "screen"));
  }
});

test("Device Control and Data Access is read with isTrustedAccessibilityClient(false), and never with true, which raises an alert", async () => {
  for (const trusted of [true, false]) {
    const { permissions, calls } = setup({ state: { trusted } });
    const first = await permissions.status();
    await permissions.status();
    assert.equal(first.accessibility, trusted ? "on" : "off");
    const asked = calls.filter((call) => call[0] === "trusted");
    assert.equal(asked.length, 2);
    assert.deepEqual(
      asked.map((call) => call[1]),
      [false, false],
    );
  }
});

test("Automation is the fixed per-app, and reading the statuses never asks, opens or runs anything", async () => {
  const { permissions, calls } = setup({ folders: { default: "ok" } });
  const status = await permissions.status();
  assert.equal(status.automation, "per-app");
  assert.deepEqual(Object.keys(status).sort(), [...PERMISSION_ROWS].sort());
  for (const call of calls) assert.ok(["status", "trusted", "opendir"].includes(call[0]), call[0]);
});

test("Full Disk Access: a protected folder that opens is on, and it is closed at once and never read", async () => {
  const { permissions, opened, closed } = setup({ folders: { default: "ok" } });
  assert.equal((await permissions.status()).fullDisk, "on");
  await wait(5);
  assert.deepEqual(opened, [path("Library/Mail")], "one folder is the whole probe");
  assert.deepEqual(closed, [path("Library/Mail")]);
});

test("Full Disk Access: EPERM and EACCES are a refusal, and the first one ends the probe", async () => {
  for (const code of ["EPERM", "EACCES"]) {
    const { permissions, opened } = setup({ folders: { default: code } });
    assert.equal((await permissions.status()).fullDisk, "off", code);
    assert.deepEqual(opened, [path("Library/Mail")], code);
  }
});

test("Full Disk Access: a folder that is not there goes on to the next, in order, and a later answer decides", async () => {
  const missingThenRefused = setup({
    folders: { [path("Library/Mail")]: "ENOENT", [path("Library/Messages")]: "EPERM" },
  });
  assert.equal((await missingThenRefused.permissions.status()).fullDisk, "off");
  assert.deepEqual(missingThenRefused.opened, [path("Library/Mail"), path("Library/Messages")]);
  const thirdOpens = setup({
    folders: {
      [path("Library/Mail")]: "ENOENT",
      [path("Library/Messages")]: "ENOENT",
      [path("Library/Safari")]: "ok",
    },
  });
  assert.equal((await thirdOpens.permissions.status()).fullDisk, "on");
  assert.deepEqual(
    thirdOpens.opened,
    PROBE_FOLDERS.map((folder) => path(folder)),
  );
  const noneThere = setup({ folders: { default: "ENOENT" } });
  assert.equal((await noneThere.permissions.status()).fullDisk, "unknown", "all missing");
  assert.deepEqual(noneThere.opened.length, 3);
});

test("Full Disk Access: any other error, or a throw with no code, is unknown and ends the probe", async () => {
  for (const what of [
    "EIO",
    "EMFILE",
    "ENOTDIR",
    () => Promise.reject("plain text"),
    () => {
      throw new Error("sync");
    },
  ]) {
    const { permissions, opened } = setup({ folders: { default: what } });
    assert.equal((await permissions.status()).fullDisk, "unknown", String(what));
    assert.equal(opened.length, 1);
  }
});

test("Full Disk Access: a probe that hangs is unknown after the limit, and a folder that opens late is closed", async () => {
  const { permissions, opened, closed } = setup({ folders: { default: "hang" } });
  const started = Date.now();
  assert.equal((await permissions.status()).fullDisk, "unknown");
  assert.ok(Date.now() - started < 150, "it did not wait for the hung call");
  assert.deepEqual(opened, [path("Library/Mail")]);
  assert.deepEqual(closed, [], "not yet");
  await wait(260);
  assert.deepEqual(closed, [path("Library/Mail")], "closed when it did open");
});

test("Full Disk Access: a folder whose close fails is still on", async () => {
  const { permissions } = setup({
    folders: { default: () => ({ close: () => Promise.reject(new Error("no")) }) },
  });
  assert.equal((await permissions.status()).fullDisk, "on");
  await wait(5);
});

test("one row that fails does not fail the others", async () => {
  const { permissions } = setup({
    state: { microphone: "granted", screen: "granted", trusted: true, throws: ["microphone"] },
    folders: { default: "ok" },
  });
  const status = await permissions.status();
  assert.equal(status.microphone, "unknown");
  assert.equal(status.fullDisk, "on");
  assert.equal(status.accessibility, "on");
  assert.equal(status.automation, "per-app");
  assert.equal(status.localNetwork, "per-app");
  const second = setup({
    state: { trusted: true, throws: ["accessibility", "screen"], microphone: "denied" },
    folders: { default: () => Promise.reject(new Error("x")) },
  });
  assert.deepEqual(await second.permissions.status(), {
    fullDisk: "unknown",
    microphone: "denied",
    screen: "unknown",
    accessibility: "unknown",
    automation: "per-app",
    localNetwork: "per-app",
    reminders: "unknown",
  });
});

/* ---------- request ---------- */

test("every row has its own pane, and the window can name nothing else", () => {
  assert.deepEqual(PANES, {
    fullDisk: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
    microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
    screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    automation: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
    localNetwork: "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork",
    reminders: "x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders",
  });
  assert.ok(Object.isFrozen(PANES));
  assert.deepEqual([...PERMISSION_ROWS].sort(), Object.keys(PANES).sort());
});

test("Reminders: the status is what the helper reads, and macOS is asked only when it never was", async () => {
  for (const [access, code] of [
    ["fullAccess", "on"],
    ["denied", "denied"],
    ["notDetermined", "not-determined"],
    ["restricted", "restricted"],
    [null, "unknown"],
  ]) {
    const asked = [];
    const { permissions, calls } = setup({
      deps: { reminders: { access: async () => access, prompt: async () => asked.push("ask") } },
    });
    assert.equal((await permissions.status()).reminders, code);
    assert.equal(
      await permissions.request("reminders"),
      access === "notDetermined" ? "answered" : "opened",
    );
    assert.equal(asked.length, access === "notDetermined" ? 1 : 0);
    assert.equal(calls.filter((call) => call[0] === "open").length, asked.length ? 0 : 1);
    // Revoking is a trip to System Settings, as the row says.
    assert.equal(await permissions.revoke("reminders"), "opened");
  }
});

test("Microphone not asked yet: the macOS prompt, and the pane is not opened", async () => {
  for (const ask of [true, false]) {
    const { permissions, calls } = setup({ state: { microphone: "not-determined", ask } });
    assert.equal(await permissions.request("microphone"), "answered");
    assert.deepEqual(
      calls.filter((call) => call[0] === "ask" || call[0] === "open"),
      [["ask", "microphone"]],
    );
  }
});

test("Microphone in any other state opens the pane and never asks", async () => {
  for (const microphone of ["denied", "granted", "restricted", "unknown"]) {
    const { permissions, calls } = setup({ state: { microphone } });
    assert.equal(await permissions.request("microphone"), "opened", microphone);
    assert.deepEqual(
      calls.filter((call) => call[0] === "ask" || call[0] === "open"),
      [["open", PANES.microphone]],
      microphone,
    );
  }
});

test("Device Control and Data Access: the macOS alert (true), here and nowhere else, and no pane", async () => {
  const off = setup({ state: { trusted: false } });
  assert.equal(await off.permissions.request("accessibility"), "alert");
  assert.deepEqual(
    off.calls.filter((call) => call[0] === "trusted"),
    [["trusted", true]],
  );
  assert.equal(names(off.calls).includes("open"), false);
  const on = setup({ state: { trusted: true } });
  assert.equal(await on.permissions.request("accessibility"), "granted");
  // Reading the status again never raises it.
  await on.permissions.status();
  assert.deepEqual(
    on.calls.filter((call) => call[0] === "trusted").map((call) => call[1]),
    [true, false],
  );
});

test("Full Disk Access, Screen Recording and Automation open their pane", async () => {
  for (const row of ["fullDisk", "screen", "automation", "localNetwork"]) {
    const { permissions, calls } = setup();
    assert.equal(await permissions.request(row), "opened", row);
    assert.deepEqual(calls, [["open", PANES[row]]], row);
  }
});

test("a request that cannot be made is failed, never a throw", async () => {
  assert.equal(await setup({ openThrows: true }).permissions.request("fullDisk"), "failed");
  assert.equal(
    await setup({ state: { askThrows: true } }).permissions.request("microphone"),
    "failed",
  );
  assert.equal(
    await setup({ state: { throws: ["accessibility"] } }).permissions.request("accessibility"),
    "failed",
  );
  assert.equal(await setup({ openThrows: true }).permissions.open("screen"), "failed");
  assert.equal(await setup().permissions.open("screen"), "opened");
});

test("a row that is not one of the five does nothing", async () => {
  for (const row of ["", "Microphone", "__proto__", "constructor", undefined, null, 1, {}]) {
    const { permissions, calls } = setup();
    assert.equal(await permissions.request(row), "failed");
    assert.equal(await permissions.revoke(row), "failed");
    assert.equal(await permissions.open(row), "failed");
    assert.deepEqual(calls, []);
    assert.equal(isPermissionRow(row), false);
  }
});

/* ---------- revoke ---------- */

test("revoking Microphone runs tccutil by argument list with the running app's bundle id and a time limit", async () => {
  const { permissions, calls } = setup();
  assert.equal(await permissions.revoke("microphone"), "reset");
  const exec = calls.filter((call) => call[0] === "exec");
  assert.equal(exec.length, 1);
  assert.equal(exec[0][1], TCCUTIL);
  assert.equal(TCCUTIL, "/usr/bin/tccutil");
  assert.deepEqual(exec[0][2], ["reset", "Microphone", ID]);
  assert.deepEqual(exec[0][3], { timeout: 1234, killSignal: "SIGKILL", windowsHide: true });
  assert.equal(names(calls).includes("open"), false, "no pane");
});

test("tccutil that fails, or cannot run, is failed", async () => {
  assert.equal(await setup({ execError: true }).permissions.revoke("microphone"), "failed");
  assert.equal(await setup({ execThrows: true }).permissions.revoke("microphone"), "failed");
});

test("a bundle id that is not one never reaches tccutil", async () => {
  for (const id of [
    "",
    "-a",
    "--all",
    "io",
    ".io.jai",
    "io..jai",
    "io.jai.",
    "io.-jai",
    "io.tntfx jai",
    "io.jai;rm",
    "io.jai\n",
    "$(id)",
    "io.jai/../x",
    "a".repeat(300) + ".b",
    null,
    undefined,
    42,
    { toString: () => ID },
    new Error("x"),
  ]) {
    const { permissions, calls } = setup({ id });
    assert.equal(await permissions.revoke("microphone"), "failed", String(id));
    assert.equal(names(calls).includes("exec"), false, String(id));
  }
  for (const id of [ID, "com.apple.Safari", "local.jai.x-1", "a.b"])
    assert.equal(isBundleId(id), true, id);
});

test("a run from source refuses to revoke Microphone, since the bundle id there is Electron's", async () => {
  const { permissions, calls } = setup({ fromSource: true });
  assert.equal(await permissions.revoke("microphone"), "refused");
  assert.deepEqual(calls, [], "the id was not even read");
  // The other rows only open their pane, from source too.
  assert.equal(await permissions.revoke("screen"), "opened");
});

test("revoking any other row opens its pane and runs nothing", async () => {
  for (const row of ["fullDisk", "screen", "accessibility", "automation", "localNetwork"]) {
    const { permissions, calls } = setup();
    assert.equal(await permissions.revoke(row), "opened", row);
    assert.deepEqual(calls, [["open", PANES[row]]], row);
  }
  assert.equal(await setup({ openThrows: true }).permissions.revoke("fullDisk"), "failed");
});

test("the bundle id is read from the Info.plist beside the running executable, with plutil by argument list", async () => {
  const calls = [];
  const reader = createBundleIdReader({
    execPath: "/Applications/JAI.app/Contents/MacOS/Electron",
    timeoutMs: 777,
    execFile: (file, args, opts, callback) => {
      calls.push([file, args, opts]);
      callback(null, `${ID}\n`, "");
    },
  });
  assert.equal(await reader(), ID);
  assert.deepEqual(calls, [
    [
      PLUTIL,
      [
        "-extract",
        "CFBundleIdentifier",
        "raw",
        "-o",
        "-",
        "/Applications/JAI.app/Contents/Info.plist",
      ],
      { timeout: 777, killSignal: "SIGKILL", windowsHide: true },
    ],
  ]);
  const failing = createBundleIdReader({
    execPath: "/x/JAI.app/Contents/MacOS/Electron",
    execFile: (file, args, opts, callback) => callback(new Error("no"), "", ""),
  });
  await assert.rejects(failing(), /no/);
});

/* ---------- reopen ---------- */

test("reopen relaunches and then quits, so the before-quit that runs on quit still runs", () => {
  const { permissions, calls } = setup();
  assert.equal(permissions.reopen(), "ok");
  assert.deepEqual(calls, [["relaunch"], ["quit"]]);
  assert.equal(permissions.reopen(), "ok");
  assert.deepEqual(calls, [["relaunch"], ["quit"], ["quit"]], "one new app, however often");
  const broken = setup({ relaunchThrows: true });
  assert.equal(broken.permissions.reopen(), "failed");
  assert.deepEqual(broken.calls, [["relaunch"]], "no quit without a relaunch");
});

/* ---------- what the module is made of ---------- */

test("the module imports no Electron, runs no shell and reads no TCC database", () => {
  const source = readFileSync(new URL("../src/permissions.ts", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => !/^\s*(\/\*\*|\*|\/\/)/.test(line))
    .join("\n");
  assert.doesNotMatch(source, /from "electron"|require\("electron"\)/);
  assert.doesNotMatch(source, /child_process|\bspawn\b|\/bin\/sh|\bshell:\s*true|\bexec\(/);
  assert.doesNotMatch(source, /TCC\.db|Application Support/);
  assert.doesNotMatch(source, /readFile|readdir|createReadStream|\.read\(/);
});

/* ---------- Info.plist usage descriptions ---------- */

test("the packaging step sets the usage descriptions, reads each back, and does it before the app is signed", () => {
  assert.deepEqual(USAGE_DESCRIPTIONS, {
    NSMicrophoneUsageDescription:
      "JAI listens when you dictate into a chat, and commands that JAI's agents run can record sound.",
    NSAppleEventsUsageDescription: "Commands that JAI's agents run can control other apps.",
    NSLocalNetworkUsageDescription:
      "Commands that JAI's agents run can reach other devices on your local network.",
    NSRemindersFullAccessUsageDescription:
      "JAI lists your reminders, and commands that JAI's agents run can read and change them.",
  });
  const source = readFileSync(
    new URL("../scripts/package-mac.mjs", import.meta.url),
    "utf8",
  ).replace(/\/\/.*$/gm, "");
  const at = (text) => {
    const index = source.indexOf(text);
    assert.ok(index >= 0, `${text} is in package-mac.mjs`);
    return index;
  };
  assert.ok(at("setUsageDescriptions(plist)") < at("signApp(destination, identity,"));
  assert.ok(at('"CFBundleDisplayName"') < at("setUsageDescriptions(plist)"));
});

test("setUsageDescriptions puts the values in, with a build that does not have them failing", () => {
  const ran = [];
  const store = {};
  const run = (file, args) => {
    ran.push([file, args]);
    if (args[0] === "-replace") store[args[1]] = args[3];
    else return store[args[1]] + "\n";
  };
  setUsageDescriptions("/x/Info.plist", run);
  assert.deepEqual(
    ran.map((call) => [call[0], call[1][0], call[1][1]]),
    Object.keys({ ...USAGE_DESCRIPTIONS, ...NOTIFICATION_STYLE }).flatMap((key) => [
      ["/usr/bin/plutil", "-replace", key],
      ["/usr/bin/plutil", "-extract", key],
    ]),
  );
  assert.deepEqual(store, { ...USAGE_DESCRIPTIONS, ...NOTIFICATION_STYLE });
  assert.throws(
    () =>
      setUsageDescriptions("/x/Info.plist", (file, args) =>
        args[0] === "-replace" ? undefined : "something else\n",
      ),
    /NSMicrophoneUsageDescription is not in Info\.plist as set/,
  );
});

test(
  "setUsageDescriptions on a real plist in a temporary folder keeps the apostrophe, replaces one key and adds the other",
  { skip: process.platform !== "darwin" || !existsSync(PLUTIL) },
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "jai-plist-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const plist = join(dir, "Info.plist");
    writeFileSync(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.jai.plist-test</string>
<key>NSMicrophoneUsageDescription</key><string>This app needs access to the microphone</string>
</dict></plist>
`,
    );
    setUsageDescriptions(plist);
    for (const [key, text] of Object.entries(USAGE_DESCRIPTIONS))
      assert.equal(
        execFileSync(PLUTIL, ["-extract", key, "raw", "-o", "-", plist], {
          encoding: "utf8",
        }).trim(),
        text,
      );
    assert.equal(
      execFileSync(PLUTIL, ["-extract", "CFBundleIdentifier", "raw", "-o", "-", plist], {
        encoding: "utf8",
      }).trim(),
      "local.jai.plist-test",
    );
  },
);

test(
  "the bundle id reader gets the id of a real app's Info.plist the way the app reads its own",
  { skip: process.platform !== "darwin" || !existsSync(PLUTIL) },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "jai-bundle-id-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "Fake.app/Contents/MacOS"), { recursive: true });
    writeFileSync(
      join(dir, "Fake.app/Contents/Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.jai.bundle-id-test</string>
</dict></plist>
`,
    );
    const read = createBundleIdReader({
      execFile,
      execPath: join(dir, "Fake.app/Contents/MacOS/Fake"),
    });
    assert.equal(await read(), "local.jai.bundle-id-test");
    assert.equal(isBundleId(await read()), true);
  },
);
