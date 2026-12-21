// The folders' calls, from the window's api to the engine: the preload's names and channels, and the method main.ts gives each channel.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, stop as stopEsbuild } from "esbuild";
import { bindCore } from "@jai/core-host";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const main = readFileSync(join(desktop, "src", "main.ts"), "utf8");
const preload = readFileSync(join(desktop, "src", "preload.cts"), "utf8");
after(() => stopEsbuild());

/** The preload as the app runs it, over a stand-in for Electron that records what it is asked. */
async function loadPreload() {
  const built = await build({
    entryPoints: [join(desktop, "src", "preload.cts")],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: ["electron"],
    logLevel: "silent",
  });
  const invoked = [];
  let api;
  const electron = {
    contextBridge: { exposeInMainWorld: (_name, value) => (api = value) },
    ipcRenderer: {
      async invoke(...args) {
        invoked.push(args);
        if (args[0] === "jai:core-hello")
          return {
            ok: true,
            value: {
              version: args[1],
              instanceId: "fixture",
              sessionId: "fixture:1",
              sequence: 0,
              capabilities: calls.map((call) => call[2]),
            },
          };
        return { ok: true, value: undefined };
      },
      on() {},
      send() {},
    },
  };
  const require = createRequire(import.meta.url);
  new Function("require", "module", "exports", built.outputFiles[0].text)(
    (name) => (name === "electron" ? electron : require(name)),
    { exports: {} },
    {},
  );
  return { api, invoked };
}

const calls = [
  ["layout", [], "jai:layout", "getLayout"],
  ["createFolder", ["Name", null, "/work"], "jai:folder-create", "createFolder"],
  ["renameFolder", ["f", "Name"], "jai:folder-rename", "renameFolder"],
  ["removeFolder", ["f"], "jai:folder-remove", "removeFolder"],
  ["restoreFolder", ["f"], "jai:folder-restore", "restoreFolder"],
  ["moveFolder", ["f", "g", null], "jai:folder-move", "moveFolder"],
  ["setFolderWorkspace", ["f", "/work"], "jai:folder-workspace", "setFolderWorkspace"],
  ["folderWorksIn", ["f"], "jai:folder-works-in", "folderWorksIn"],
  ["chatWorkspace", ["c"], "jai:chat-works-in", "chatWorkspace"],
  ["moveChat", ["c", "f", "d"], "jai:chat-move", "moveChat"],
];

test("each folder call goes through its channel to the engine's method of that name", async () => {
  const { api, invoked } = await loadPreload();
  assert.match(main, /const core = bindNeutralCore\(engine,/);
  assert.match(main, /const \{ chat, chatHandler \} = core/);
  for (const [name, args, channel, method] of calls) {
    await api[name](...args);
    assert.deepEqual(invoked.at(-1), [channel, "fixture:1", ...args], name);
    const handled = main.indexOf(`ipcMain.handle("${channel}"`);
    assert.ok(handled >= 0, `${channel} is handled`);
    // Evaluate the desktop registration over the actual shared Core binding and a fake engine.
    // The engine's method still gets the exact arguments in their original order.
    const start = handled + `ipcMain.handle("${channel}",`.length;
    const end =
      channel === "jai:folder-workspace"
        ? main.indexOf("\n  });", start) + 4
        : main.indexOf(");\n", start);
    const source = main.slice(start, end).trim().replace(/,$/, "");
    let given;
    const engine = new Proxy(
      { on() {} },
      {
        get: (target, called) =>
          called === "on"
            ? target.on
            : (...a) => {
                given = [called, ...a];
                return called === "folderWorksIn" ? { own: true, folder: "/work" } : undefined;
              },
      },
    );
    const core = bindCore(engine, () => {});
    const pathPermissions = { allowedFolder: async (folder) => folder };
    try {
      await new Function("engine", "chat", "pathPermissions", `return (${source})`)(
        engine,
        core.chat,
        pathPermissions,
      )({}, ...args);
      assert.deepEqual(given, [method, ...args], name);
    } finally {
      core.changes.dispose();
    }
  }
});

test("every channel the window invokes is handled, and none is handled that it does not invoke", () => {
  const names = (text, pattern) => new Set([...text.matchAll(pattern)].map((found) => found[1]));
  const invoked = names(preload, /ipcRenderer\.invoke\(\s*"(jai:[\w-]+)"/g);
  const registered = [
    "plugin-marketplace-ipc.ts",
    "browser-ipc.ts",
    "files-ipc.ts",
    "terminal-ipc.ts",
    "permissions-ipc.ts",
    "screen-ipc.ts",
    "speech.ts",
    "schedules-host.ts",
    "../../../packages/accounts/src/accounts.ts",
    "planner-ipc.ts",
    "reminders.ts",
    "tool-plugins.ts",
  ].map((file) => readFileSync(join(desktop, "src", file), "utf8"));
  const handled = names([main, ...registered].join("\n"), /"(jai:[\w-]+)"/g);
  for (const channel of invoked) assert.ok(handled.has(channel), `${channel} is not handled`);
  invoked.add("jai:core-hello");
  invoked.add("jai:core-snapshot");
  for (const channel of names(main, /ipcMain\.handle\(\s*"(jai:[\w-]+)"/g))
    assert.ok(invoked.has(channel), `${channel} is never asked`);
});
