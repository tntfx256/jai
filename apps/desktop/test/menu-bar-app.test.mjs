import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { build, stop as stopEsbuild } from "esbuild";
import { createScreenIpc } from "../src/screen-ipc.ts";
import { desktopRoot } from "./fixtures/renderer-load.mjs";

// JAI in the Dock and in the menu bar (docs/design/fullscreen-overlay.md), read from main.ts and the preload: no switch of the app's
// kind, closing that hides, opening again that shows, Quit JAI's question, the picture of the screen, and who can reach it.
// What these lines do on a Mac is for a run of the app; here they are held in place.
const main = await readFile(join(desktopRoot, "src", "main.ts"), "utf8");

const sources = async () => {
  const dir = join(desktopRoot, "src");
  const names = (await readdir(dir)).filter((entry) => /\.(ts|cts)$/.test(entry));
  return Promise.all(names.map(async (name) => [name, await readFile(join(dir, name), "utf8")]));
};

test("JAI is a regular app: in the Dock and in ⌘Tab, and nothing in its source takes it out", async () => {
  // Only the isolated test profile may suppress app activation.
  assert.match(
    main,
    /const hiddenInstalledFixture =\s*Boolean\(installedPluginConfig\) &&\s*\(!installed \|\| app.getName\(\).startsWith\("jai-fork-"\)\) &&\s*app.commandLine.hasSwitch\("jai-hidden-test"\)/,
  );
  assert.match(main, /function showWindow\(\) \{\s*if \(hiddenInstalledFixture\) return;/);
  for (const [name, source] of await sources()) {
    const text =
      name === "main.ts"
        ? source.replace(
            /if \(hiddenInstalledFixture && process.platform === "darwin"\)\s*app.setActivationPolicy\("prohibited"\);/,
            "",
          )
        : source;
    assert.ok(
      !/setActivationPolicy|dock\??\.hide\(|LSUIElement|setSkipTaskbar\(true/.test(text),
      name,
    );
  }
});

test("no window's visibility over full-screen apps switches the process type, which hides the window and Dock", async () => {
  let calls = 0;
  for (const [name, text] of await sources())
    for (const [, options] of text.matchAll(/\.setVisibleOnAllWorkspaces\(true, \{([^}]*)\}/g)) {
      calls++;
      assert.match(options, /skipTransformProcessType: true/, name);
    }
  assert.equal(calls, 2, "the window and the Ghost mode HUD");
});

test("closing the window hides it and JAI keeps running; reopening it shows it", () => {
  assert.match(
    main,
    /window\.on\("close", \(event\) => \{\s*if \(appQuitting\) return;\s*event\.preventDefault\(\);\s*window\?\.hide\(\);/,
  );
  // With no listener Electron quits when the last window is gone: there is one, and it does nothing.
  assert.match(main, /app\.on\("window-all-closed", \(\) => \{\}\)/);
  assert.doesNotMatch(main, /window-all-closed", \(\) => app\.quit/);
  // Finder, Spotlight and Launchpad reach a running JAI as `activate`; a second launch as `second-instance`: one way to show the window.
  assert.match(
    main,
    /app\.on\("second-instance", \(_event, argv\) => \{[^]*?\bshowWindow\(\);\s*\}\);\s*app\.on\("activate", showWindow\);/,
  );
  const show = /function showWindow\(\) \{([^]*?)\n\}/.exec(main)[1];
  assert.match(show, /isMinimized\(\)\) window\.restore\(\)/);
  assert.match(
    show,
    /window\.show\(\);\s*if \(process\.platform === "darwin"\) app\.focus\(\{ steal: true \}\);\s*window\.focus\(\)/,
  );
});

test("a click on a macOS banner brings JAI forward the same way as the icon's Open JAI, and the HUD does not switch the process type", async () => {
  assert.match(
    main,
    /createSystemNotifications\(\{\s*window: \(\) => window,[^]*?show: showWindow,/,
  );
  const hud = await readFile(join(desktopRoot, "src", "ghost-hud.ts"), "utf8");
  assert.match(
    hud,
    /setVisibleOnAllWorkspaces\(true, \{\s*visibleOnFullScreen: true,\s*skipTransformProcessType: true,\s*\}\)/,
  );
});

test("opened at login, JAI starts with no window; opened by a person, it shows one", () => {
  assert.match(
    main,
    /const openedAtLogin = installed && app\.getLoginItemSettings\(\)\.wasOpenedAtLogin === true/,
  );
  assert.match(main, /if \(!openedAtLogin\) showWindow\(\);/);
});

test("Quit JAI asks first, once, and only through the one gate; a reopen and a shutdown do not ask", () => {
  const gate = /app\.on\("before-quit", \(event\) => \{([^]*?)quitting = true;/.exec(main)?.[1];
  assert.ok(gate, "before-quit");
  assert.match(
    gate,
    /if \(cleanupComplete\) return;\s*event\.preventDefault\(\);\s*if \(quitting\) return;/,
  );
  assert.match(
    gate,
    /if \(!quitConfirmed\) \{\s*const answer = quitGuard\?\.check\(\);\s*if \(answer\) \{\s*void answer\.then\(\(quit\) => \{\s*if \(!quit\) return;\s*quitConfirmed = true;\s*app\.quit\(\);/,
  );
  // Work is counted from the engine, as the Permissions page counts it, not from a window that may be hidden.
  assert.match(
    main,
    /work: \(\) => countWork\(engine\.quitCheckChats\(\), \(id\) => engine\.listAgents\(id\)\)/,
  );
  assert.match(main, /buttons: \["Cancel", "Quit JAI"\],\s*defaultId: 0,\s*cancelId: 0,/);
  assert.match(main, /powerMonitor\.on\("shutdown", \(\) => \{\s*quitConfirmed = true;/);
  // The icon's Quit JAI and ⌘Q are both plain app.quit(): the gate is what asks.
  assert.match(main, /quit: \(\) => app\.quit\(\),/);
});

test("the picture of the screen: Electron's calls are given to modules that never import it, and only the window's page can call them", () => {
  assert.match(main, /access: \(\) => systemPreferences\.getMediaAccessStatus\("screen"\)/);
  assert.match(
    main,
    /desktopCapturer\.getSources\(\{ types: \["screen"\], thumbnailSize, fetchWindowIcons: false \}\)/,
  );
  assert.match(main, /windowDisplay: \(\) => screen\.getDisplayMatching\(window\.getBounds\(\)\)/);
  assert.match(
    main,
    /pointerDisplay: \(\) => screen\.getDisplayNearestPoint\(screen\.getCursorScreenPoint\(\)\)/,
  );
  assert.match(main, /mainContents: \(\) => window\?\.webContents,\s*windowDisplay/);
  assert.match(main, /stepAside: async \(\) => \{\s*window\.setOpacity\(0\);/);
  assert.match(main, /registerScreenIpc\(ipcMain, screenFlow\);/);
  // The menu bar item and the screen's state reach the tray.
  assert.match(
    main,
    /screenReady: \(\) => systemPreferences\.getMediaAccessStatus\("screen"\) === "granted",\s*askScreen: \(\) => void screenFlow\.ask\(\),/,
  );
  assert.match(main, /window\.on\("focus", \(\) => menuBarIcon\.refresh\(\)\)/);
});

test("the preload's screen calls are the module's channels, and nothing else", async () => {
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
  const listened = [];
  let exposed = null;
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => (exposed = api) },
    ipcRenderer: {
      invoke: (...args) => (invoked.push(args), Promise.resolve(null)),
      send() {},
      on: (channel) => listened.push(channel),
      removeListener() {},
    },
  };
  new Function("require", "module", "exports", built.outputFiles[0].text)(
    () => electron,
    { exports: {} },
    {},
  );
  await stopEsbuild();
  assert.deepEqual(Object.keys(exposed.screen).sort(), [
    "attach",
    "attachPending",
    "cancel",
    "onAsk",
    "pending",
  ]);
  await exposed.screen.attach("c1");
  await exposed.screen.cancel();
  await exposed.screen.pending();
  await exposed.screen.attachPending("c2");
  exposed.screen.onAsk(() => {});
  const ipc = createScreenIpc({ mainContents: () => null });
  assert.deepEqual(invoked.map((call) => call[0]).sort(), Object.keys(ipc.handle).sort());
  assert.deepEqual(
    invoked.find((call) => call[0] === "jai:screen-attach"),
    ["jai:screen-attach", "c1"],
  );
  assert.deepEqual(listened, ["jai:core-event", "jai:screen-ask"]);
  assert.match(main, /sendToWindow\("jai:screen-ask", null\)/);
});

test("the modules that take the picture, and quit, import nothing of Electron", async () => {
  for (const file of ["screen-capture.ts", "screen-ipc.ts", "quit-guard.ts"]) {
    const text = await readFile(join(desktopRoot, "src", file), "utf8");
    assert.ok(!/from "electron"|require\("electron"\)/.test(text), file);
  }
});

test("no tool an agent calls, and nothing in the engine, can reach the screen's channels or take a picture", async () => {
  const roots = ["engine", "providers"].map((name) =>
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
      !/screen-ipc|screen-capture|jai:screen-|desktopCapturer|getMediaAccessStatus/.test(text),
      file,
    );
  }
  const engineSide = main.slice(
    main.indexOf("const toolRegistry = createMacTools("),
    main.indexOf("// --jai-memory"),
  );
  assert.doesNotMatch(engineSide, /screen/i);
});
