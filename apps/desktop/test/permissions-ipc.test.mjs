import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { build, stop as stopEsbuild } from "esbuild";
import { createPermissionsIpc, registerPermissionsIpc } from "../src/permissions-ipc.ts";
import { PERMISSION_ROWS } from "../src/permissions.ts";
import { desktopRoot } from "./fixtures/renderer-load.mjs";

// Settings > Permissions' IPC (permissions-ipc.ts, the preload's `permissions`, main.ts's registration) over a fake of the module: who may
// call, what a row id may be, what comes back, and that nothing an agent runs can reach it. Nothing here calls macOS.

const trustedFrame = {
  url: "file:///Applications/JAI.app/Contents/Resources/app/dist/renderer.html",
};
const main = { mainFrame: trustedFrame, isDestroyed: () => false };
const trusted = { sender: main, senderFrame: trustedFrame };
const subFrame = { url: trustedFrame.url };
const strangers = {
  "another contents": { sender: {}, senderFrame: trustedFrame },
  "a frame inside the page": { sender: main, senderFrame: subFrame },
  "no frame": { sender: main, senderFrame: null },
};

function setup(overrides = {}) {
  const calls = [];
  const spy =
    (name, answer) =>
    (...args) => {
      calls.push([name, ...args]);
      if (overrides.throws === name) throw new Error("secret: /Users/someone/Library");
      return overrides.rejects === name ? Promise.reject(new Error("secret")) : answer;
    };
  const permissions = {
    status: async (...a) => spy("status", Promise.resolve({ fullDisk: "off" }))(...a),
    request: spy("request", Promise.resolve("opened")),
    revoke: spy("revoke", Promise.resolve("opened")),
    open: spy("open", Promise.resolve("opened")),
    reopen: spy("reopen", "ok"),
  };
  const ipc = createPermissionsIpc({
    permissions,
    mainContents: () => ("contents" in overrides ? overrides.contents : main),
  });
  return { ipc, calls };
}
const channels = ["status", "request", "revoke", "open", "reopen"].map(
  (n) => `jai:permissions-${n}`,
);

test("the channels are the five of the section and nothing more", () => {
  assert.deepEqual(Object.keys(setup().ipc.handle).sort(), [...channels].sort());
});

test("only the main window's own page may call any channel", async () => {
  for (const [who, event] of Object.entries(strangers)) {
    const { ipc, calls } = setup();
    for (const channel of channels)
      await assert.rejects(
        async () => ipc.handle[channel](event, "fullDisk"),
        /Not allowed/,
        `${channel} from ${who}`,
      );
    assert.deepEqual(calls, [], who);
  }
  for (const contents of [null, undefined, { ...main, isDestroyed: () => true }]) {
    const { ipc, calls } = setup({ contents });
    for (const channel of channels)
      await assert.rejects(async () => ipc.handle[channel](trusted, "fullDisk"), /Not allowed/);
    assert.deepEqual(calls, []);
  }
  // The window's own frame, but not loaded from the app's file.
  const webFrame = { url: "https://example.com/" };
  const web = { mainFrame: webFrame, isDestroyed: () => false };
  const { ipc, calls } = setup({ contents: web });
  for (const channel of channels)
    await assert.rejects(
      async () => ipc.handle[channel]({ sender: web, senderFrame: webFrame }, "fullDisk"),
      /Not allowed/,
    );
  assert.deepEqual(calls, []);
});

test("the main window's page gets the module's answer, for a row of the five", async () => {
  const { ipc, calls } = setup();
  assert.deepEqual(await ipc.handle["jai:permissions-status"](trusted), { fullDisk: "off" });
  for (const row of PERMISSION_ROWS) {
    assert.equal(await ipc.handle["jai:permissions-request"](trusted, row), "opened");
    assert.equal(await ipc.handle["jai:permissions-revoke"](trusted, row), "opened");
    assert.equal(await ipc.handle["jai:permissions-open"](trusted, row), "opened");
  }
  assert.equal(await ipc.handle["jai:permissions-reopen"](trusted), "ok");
  assert.equal(calls.length, 1 + PERMISSION_ROWS.length * 3 + 1);
  assert.deepEqual(calls[1], ["request", "fullDisk"]);
});

test("a row id that is not one of the five is failed and never reaches the module", async () => {
  const { ipc, calls } = setup();
  for (const row of [
    undefined,
    null,
    "",
    " fullDisk",
    "FULLDISK",
    "__proto__",
    "constructor",
    "toString",
    1,
    true,
    {},
    ["fullDisk"],
    "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
    "file:///etc/passwd",
    "../../etc/passwd",
    "fullDisk\n",
  ])
    for (const channel of ["request", "revoke", "open"].map((n) => `jai:permissions-${n}`))
      assert.equal(await ipc.handle[channel](trusted, row), "failed", `${channel} ${String(row)}`);
  assert.deepEqual(calls, []);
});

test("what the module throws or rejects with is failed, never its text", async () => {
  for (const name of ["request", "revoke", "open"]) {
    for (const how of ["throws", "rejects"]) {
      const { ipc } = setup({ [how]: name });
      assert.equal(await ipc.handle[`jai:permissions-${name}`](trusted, "screen"), "failed");
    }
  }
});

test("registering puts every handler on ipcMain, and a call goes through with its event", async () => {
  const registered = new Map();
  const { ipc } = setup();
  registerPermissionsIpc({ handle: (channel, listener) => registered.set(channel, listener) }, ipc);
  assert.deepEqual([...registered.keys()].sort(), [...channels].sort());
  assert.equal(await registered.get("jai:permissions-open")(trusted, "automation"), "opened");
  await assert.rejects(
    async () => registered.get("jai:permissions-open")(strangers["no frame"], "automation"),
    /Not allowed/,
  );
});

/* ---------- Wiring: the preload, main, and who cannot reach any of it ---------- */

async function loadPreload() {
  const built = await build({
    entryPoints: [join(desktopRoot, "src", "preload.cts")],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: ["electron"],
    logLevel: "silent",
  });
  const invoked = [];
  let exposed = null;
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => (exposed = { name, api }) },
    ipcRenderer: {
      invoke: (...args) => (invoked.push(args), Promise.resolve(null)),
      send() {},
      on() {},
      removeListener() {},
    },
  };
  new Function("require", "module", "exports", built.outputFiles[0].text)(
    () => electron,
    { exports: {} },
    {},
  );
  return { api: exposed.api, invoked };
}

test("every channel the preload's permissions calls invoke has a handler, and every handler has a way in", async () => {
  const { api, invoked } = await loadPreload();
  await stopEsbuild();
  assert.deepEqual(Object.keys(api.permissions).sort(), [
    "open",
    "reopen",
    "request",
    "revoke",
    "status",
  ]);
  await api.permissions.status();
  for (const name of ["request", "revoke", "open"]) await api.permissions[name]("microphone");
  await api.permissions.reopen();
  assert.deepEqual(invoked.map((call) => call[0]).sort(), [...channels].sort());
  // A row goes through as given, and nothing else is added to the call.
  assert.deepEqual(
    invoked.find((call) => call[0] === "jai:permissions-request"),
    ["jai:permissions-request", "microphone"],
  );
  assert.deepEqual(
    invoked.find((call) => call[0] === "jai:permissions-reopen"),
    ["jai:permissions-reopen"],
  );
  const handled = Object.keys(setup().ipc.handle).sort();
  assert.deepEqual(invoked.map((call) => call[0]).sort(), handled);
});

test("main.ts registers the channels for the main window's contents only, and hands the engine and the tools nothing of it", async () => {
  const main = await readFile(join(desktopRoot, "src", "main.ts"), "utf8");
  assert.match(main, /registerPermissionsIpc\(\s*ipcMain,\s*createPermissionsIpc\(\{/);
  assert.match(main, /createPermissionsIpc\(\{[\s\S]*?mainContents: \(\) => window\?\.webContents/);
  assert.match(main, /fromSource: Boolean\(process\.defaultApp\)/);
  // A reopen quits without asking again: the page asked first (Quit JAI's own question is for the others).
  assert.match(
    main,
    /relaunch: \(\) => app\.relaunch\(\),[^]*?quit: \(\) => \{\s*quitConfirmed = true;\s*app\.quit\(\);\s*\}/,
  );
  const slice = (from, to) => {
    const start = main.indexOf(from);
    const end = main.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `${from} … ${to} is in main.ts`);
    return main.slice(start, end);
  };
  const toolSide = [
    slice("const toolRegistry = installedPluginConfig", "// --jai-memory"),
    slice("engine = createEngine!({", "// Daily-use log"),
  ];
  const coreHost = await readFile(
    join(desktopRoot, "..", "..", "packages", "core-host", "src", "index.ts"),
    "utf8",
  );
  const constructor = coreHost.match(
    /function createEngine\(options: ChatEngineOptions\): ChatEngine \{\s*return new ChatEngine\(\{([^]*?)\n  \}\);/,
  );
  assert.ok(constructor, "the shared host constructs the engine");
  assert.match(constructor[1], /\.\.\.options,\s*$/);
  toolSide.push(constructor[1]);
  assert.match(toolSide[0], /approveShellCommand: bashPermissions\.approve/);
  const installed = slice(
    "installedHost = await startInstalledDesktop({",
    "engine = installedHost.engine",
  );
  assert.match(installed, /approveShellCommand: bashPermissions\.approve/);
  assert.match(
    installed,
    /pathPermissions.allowedFile\(request.canonical, request.execution.chatId, true\)/,
  );
  assert.match(installed, /askNativePermission: async \(request\) => \{/);
  // Installed plugins get scoped path and command approvals, never the Settings permission controller.
  assert.doesNotMatch(
    installed,
    /registerPermissionsIpc|createPermissionsIpc|systemPreferences|tccutil|permissions-request/,
  );
  for (const text of toolSide)
    assert.doesNotMatch(
      text.replace("approveShellCommand: bashPermissions.approve,", ""),
      /permission/i,
    );
});

test("no tool an agent calls, and nothing in the engine, can reach Settings > Permissions", async () => {
  const roots = ["engine", "providers", "core"].map((name) =>
    join(desktopRoot, "..", "..", "packages", name, "src"),
  );
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.(ts|tsx|mjs|js)$/.test(entry.name)) files.push(path);
    }
  };
  for (const root of roots) await walk(root);
  assert.ok(files.length > 20, "the packages were found");
  for (const file of files) {
    const text = await readFile(file, "utf8");
    // `ok`, so that a failure names the file and does not print it.
    assert.ok(
      !/permissions-ipc|jai:permissions-|createPermissions|createBundleIdReader|tccutil|systemPreferences|x-apple\.systempreferences/.test(
        text,
      ),
      file,
    );
  }
});

test("the window's list of rows is the module's", async () => {
  const text = await readFile(
    join(desktopRoot, "renderer", "src", "mac", "Permissions.tsx"),
    "utf8",
  );
  const listed = /PERMISSION_IDS = \[([^\]]*)\]/.exec(text)[1].match(/"[A-Za-z]+"/g);
  assert.deepEqual(
    listed.map((id) => id.slice(1, -1)),
    [...PERMISSION_ROWS],
  );
});
