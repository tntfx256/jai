// Runs under the real Electron, started by cookie-import-electron.test.mjs. The Chrome cookie import against a real cookie store: the REAL
// preload (src/preload.cts) in a window that loads a file: page, the real IPC handlers registered on the real ipcMain by the call main.ts
// makes, the real import service, a real session in a partition made for this run, and a fixture Chrome
// folder that the test wrote. Only the Keychain is a fake: a function that answers the fixture's password, refuses, or waits for Cancel.
//
// The first thing this file does is refuse to go on unless everything it will touch is inside two temporary folders the test made, named
// for it and directly under the system's temporary folder: the fixture folder (the Chrome home, the copies' folder, the manifest and the
// files this writes) and the user-data folder (`--user-data-dir`). Before the app is ready and before any session, it prints why and exits.
// Nothing here reads a real browser's data, runs `security`, or reaches the person's Keychain.
//
// Two phases, as the test starts them: "import" does every scenario once and quits so that the cookies reach the disk; "relaunch" starts
// again over the same user-data folder and reports what the store holds. Each scenario is a step of its own: a step that throws is
// recorded and the next one goes on, so that one run says as much as it can.
//
// What goes to stdout is one RESULT line of counts and booleans: no site, cookie name or value (the test searches stdout for them). The rest is
// written to files in the fixture folder, outside the user-data folder: result-<phase>.json (what happened, with names, no value) and
// collected-<phase>.json (everything the window could see: every answer, every event, every error's message and stack, every log line).
//
// Nothing here shows a window or takes the keyboard: the one window is a background window (electron-background.cjs).
const { app } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/** Why this run must not go on, or null. Looks at nothing but the environment and the paths. */
function guard() {
  try {
    const env = process.env;
    if (!env.JAI_CI_ROOT || !env.JAI_CI_DATA || !env.JAI_CI_HOME || !env.JAI_CI_TMP)
      return "environment";
    const tmp = fs.realpathSync(os.tmpdir());
    const area = (dir, prefix) => {
      const real = fs.realpathSync(dir);
      return path.dirname(real) === tmp && path.basename(real).startsWith(prefix) ? real : null;
    };
    const fixtureRoot = area(env.JAI_CI_ROOT, "jai-cookie-import-fixture-");
    const dataRoot = area(env.JAI_CI_DATA, "jai-cookie-import-data-");
    if (!fixtureRoot || !dataRoot) return "root";
    const inside = (root, target) => {
      const real = fs.realpathSync(target);
      return real.startsWith(root + path.sep);
    };
    if (!inside(fixtureRoot, env.JAI_CI_HOME)) return "home";
    if (!inside(fixtureRoot, env.JAI_CI_TMP)) return "tmp";
    if (!app.commandLine.hasSwitch("user-data-dir")) return "user-data-dir";
    if (!inside(dataRoot, app.commandLine.getSwitchValue("user-data-dir"))) return "user-data";
    return null;
  } catch {
    return "unreadable";
  }
}

const refusal = guard();
if (refusal) {
  fs.writeSync(1, `RESULT ${JSON.stringify({ refused: refusal })}\n`);
  app.exit(3);
} else {
  run();
}

function run() {
  const { ipcMain, session } = require("electron");
  const fsp = require("node:fs/promises");
  const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
  background.background();
  const lib = require("./import.cjs");
  const { DatabaseSync } = require("node:sqlite");

  const E = process.env;
  const PHASE = E.JAI_CI_PHASE;
  const PARTITION = "persist:jai-cookie-import-e2e";
  const manifest = JSON.parse(fs.readFileSync(path.join(E.JAI_CI_ROOT, "manifest.json"), "utf8"));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const waitFor = async (done, ms = 15_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await done()) return true;
      await wait(20);
    }
    return false;
  };

  const result = { phase: PHASE, steps: {}, errors: [] };
  const collected = [];
  const keep = (label, value) => {
    collected.push({ label, value });
    return value;
  };
  const failure = (label, error) => ({
    label,
    message: String(error?.message ?? error),
    stack: String(error?.stack ?? ""),
  });
  const step = async (name, work) => {
    try {
      result.steps[name] = await work();
    } catch (error) {
      result.errors.push(failure(name, error));
      collected.push({ label: `error ${name}`, value: failure(name, error) });
    }
  };

  app.whenReady().then(async () => {
    try {
      const ses = session.fromPartition(PARTITION);
      const real = ses.cookies;
      const key = (cookie) => `${cookie.domain}|${cookie.path}|${cookie.name}`;
      // The manifest says what a cookie's value must be by its domain and name: a path the store writes its own way is not asked for.
      const valueKey = (cookie) => `${cookie.domain}|${cookie.name}`;
      // What is stored, with whether each value is the one the test expects (a boolean, or null for a cookie the test has no value for).
      const stored = async () =>
        (await real.get({})).map((cookie) => ({
          domain: cookie.domain,
          hostOnly: cookie.hostOnly,
          path: cookie.path,
          name: cookie.name,
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
          sameSite: cookie.sameSite,
          session: cookie.session,
          expirationDate: cookie.expirationDate ?? null,
          valueOk: Object.hasOwn(manifest.values, valueKey(cookie))
            ? manifest.values[valueKey(cookie)] === cookie.value
            : null,
        }));
      const names = async () => (await real.get({})).map(key).sort();

      // The store the import writes into: the real one, seen through a record of what it was asked, and with two things the test controls.
      // `mode: "throw"` makes every set throw an error that holds the cookie's value (to see that no error of the import carries it), and the
      // cookie named in the manifest is always refused (the store's own refusal of an oversize cookie is observed, not relied on).
      const jar = { sets: [], removes: [], mode: "normal" };
      const cookies = {
        get: (filter) => real.get(filter),
        set: async (details) => {
          const entry = {
            name: details.name,
            host: new URL(details.url).hostname,
            domain: details.domain ?? null,
            ok: false,
            injected: false,
          };
          jar.sets.push(entry);
          if (jar.mode === "throw") throw new Error(`SENTINEL_SET_FAILED ${details.value}`);
          if (details.name === manifest.rejectName) {
            entry.injected = true;
            throw new Error("injected rejection");
          }
          try {
            await real.set(details);
          } catch (error) {
            // Why the real store refused, as its message says it: with the cookie's name and value taken out of it, so that what is
            // written down holds neither.
            let reason = String(error?.message ?? error).slice(0, 300);
            for (const [secret, label] of [
              [details.value, "<value>"],
              [details.name, "<name>"],
            ])
              if (secret) reason = reason.split(secret).join(label);
            entry.reason = reason;
            throw error;
          }
          entry.ok = true;
        },
        remove: async (url, name) => {
          jar.removes.push({ host: new URL(url).hostname, name });
          return real.remove(url, name);
        },
        flushStore: () => real.flushStore(),
      };

      const keychain = { mode: "allow", asked: 0, killed: 0 };
      const keychainFor = (signal) => async () => {
        keychain.asked += 1;
        if (keychain.mode === "deny") throw Object.assign(new Error("denied"), { code: 128 });
        if (keychain.mode === "hang")
          return new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => {
              keychain.killed += 1;
              reject(new Error("killed"));
            }),
          );
        return { stdout: Buffer.from(`${E.JAI_CI_PASSWORD}\n`) };
      };

      const logs = [];
      const chromeCookies = lib.createChromeCookies({
        fs: {
          copyFile: fsp.copyFile,
          mkdtemp: fsp.mkdtemp,
          rm: fsp.rm,
          readdir: fsp.readdir,
          lstat: fsp.lstat,
          stat: fsp.stat,
        },
        tmpRoot: E.JAI_CI_TMP,
        openDatabase: (file) => new DatabaseSync(file),
        now: () => Date.now(),
        uid: process.getuid(),
      });
      const imp = lib.createCookieImport({
        chromeProfilesEnv: {
          home: E.JAI_CI_HOME,
          readFile: (file) => fsp.readFile(file),
          exists: async (file) => fs.existsSync(file),
        },
        chromeCookies,
        keychain: keychainFor,
        cookies,
        nowSeconds: () => Math.floor(Date.now() / 1000),
        emit: (progress) => {
          const safe = lib.cookieProgressForWindow(progress);
          if (safe) main.webContents.send("jai:cookies-progress", safe);
        },
        // The same line main.ts prints: a code and counts, so that the test can search stdout for anything more.
        log: (code, counts) => {
          const line = `cookie import: ${code}${counts ? ` ${JSON.stringify(counts)}` : ""}`;
          logs.push(line);
          console.log(line);
        },
        encrypted: true,
      });

      const pane = path.join(__dirname, "pane.html");
      fs.writeFileSync(pane, "<!doctype html><title>the app</title><p>the app's own page</p>");
      const windowOptions = {
        width: 600,
        height: 400,
        frame: false,
        webPreferences: {
          preload: path.join(__dirname, "preload.cjs"),
          sandbox: true,
          contextIsolation: true,
        },
      };
      const main = background.backgroundWindow(windowOptions);
      await main.loadFile(pane);
      const stranger = background.backgroundWindow({ ...windowOptions, width: 300, height: 200 });
      await stranger.loadFile(pane);
      // The same calls main.ts makes, on the real ipcMain.
      const ipc = lib.createBrowserIpc({
        manager: {},
        cookies: PHASE === "import" ? imp : undefined,
        mainContents: () => main.webContents,
        browsers: async () => [],
        openLinkWith: async () => true,
        writeClipboard() {},
        popupMenu: async () => null,
      });
      lib.registerBrowserIpc(ipcMain, ipc);

      const run = (code) => main.webContents.executeJavaScript(code);
      const C = "window.jai.browser.cookies";
      const arg = (value) => JSON.stringify(value);
      await run(
        `window.__events = [];
         window.jai.browser.cookies.onProgress((p) => window.__events.push({ kind: "progress", p }));
         0`,
      );
      const events = () => run("window.__events.splice(0)");
      // What a call that is refused says: the message the window would see.
      const attempt = (target, code) =>
        target.webContents.executeJavaScript(
          `${code}.then(() => "resolved", (error) => String(error?.message ?? error))`,
        );
      // Whether the service is between jobs: a scan through the window is not told `busy`.
      const idle = async () => (await run(`${C}.scan("chrome", "Default")`)).code !== "busy";
      const tmpLeft = () =>
        fs.readdirSync(E.JAI_CI_TMP).filter((entry) => entry.startsWith("jai-chrome-cookies-"));
      // One import through the window, with what changed around it.
      const importProfile = async (label, profile) => {
        const before = await names();
        const answer = keep(
          `import ${label}`,
          await run(`${C}.import("chrome", ${arg(profile)}, true)`),
        );
        const seen = keep(`events ${label}`, await events());
        return { answer, events: seen, before, after: await names(), tmpLeft: tmpLeft() };
      };

      if (PHASE === "import") {
        // Cookies that were there before: a stale one, a parent's, an HttpOnly one, and a site with a stale cookie of its own.
        await step("setup", async () => {
          for (const cookie of manifest.pre) await real.set(cookie);
          return { names: await names() };
        });

        // Who may ask: a window that is not the app's page is refused on every cookie channel, and nothing is read or set.
        await step("stranger", async () => {
          const refused = {
            sources: await attempt(stranger, `${C}.sources()`),
            scan: await attempt(stranger, `${C}.scan("chrome", "Default")`),
            import: await attempt(stranger, `${C}.import("chrome", "Default", true)`),
            cancel: await attempt(stranger, `${C}.cancel()`),
          };
          keep("stranger", refused);
          return { refused, names: await names(), asked: keychain.asked };
        });

        await step("sources", async () => keep("sources", await run(`${C}.sources()`)));
        await step("scan", async () => ({
          answer: keep("scan", await run(`${C}.scan("chrome", "Default")`)),
          asked: keychain.asked,
          tmpLeft: tmpLeft(),
        }));
        await step("bad arguments", async () =>
          keep("bad arguments", [
            await run(`${C}.scan("safari", "Default")`),
            await run(`${C}.import("chrome", "../Default", true)`),
            await run(`${C}.import("chrome", 5, true)`),
            // The guidance is the window's word to give: an import with none given is not run.
            await run(`${C}.import("chrome", "Default")`),
            await run(`${C}.import("chrome", "Default", "yes")`),
          ]),
        );
        // The profile needs the key and the window did not say it showed the guidance: nothing is asked of the Keychain.
        await step("unguided", async () => {
          const askedBefore = keychain.asked;
          const before = await names();
          const answer = keep("unguided", await run(`${C}.import("chrome", "Default", false)`));
          return {
            answer,
            asked: keychain.asked - askedBefore,
            events: keep("events unguided", await events()),
            unchanged: JSON.stringify(before) === JSON.stringify(await names()),
            tmpLeft: tmpLeft(),
          };
        });

        // Deny: nothing is set, and the copy of Chrome's file is gone.
        await step("deny", async () => {
          keychain.mode = "deny";
          const out = await importProfile("deny", "Default");
          keychain.mode = "allow";
          return out;
        });

        // Cancel while the prompt is up: the wait ends, the command is told to stop, nothing is set.
        await step("cancel", async () => {
          keychain.mode = "hang";
          const askedBefore = keychain.asked;
          const before = await names();
          const pending = run(`${C}.import("chrome", "Default", true)`);
          const asked = await waitFor(() => keychain.asked > askedBefore);
          const cancelAnswer = keep("cancel", await run(`${C}.cancel()`));
          const answer = keep("import cancelled", await pending);
          keychain.mode = "allow";
          return {
            asked,
            cancelAnswer,
            answer,
            killed: keychain.killed,
            events: keep("events cancel", await events()),
            unchanged: JSON.stringify(before) === JSON.stringify(await names()),
            tmpLeft: tmpLeft(),
            idleAfter: await idle(),
          };
        });

        // The import: every site of the profile.
        await step("import", async () => {
          jar.sets.length = 0;
          jar.removes.length = 0;
          const out = await importProfile("Default", "Default");
          out.sets = jar.sets.map((entry) => ({ ...entry }));
          out.removes = jar.removes.map((entry) => ({ ...entry }));
          out.stored = await stored();
          out.keychainAsked = keychain.asked;
          return out;
        });

        // Chrome has changed (another profile's file with the same sites): a value is replaced and a cookie that is gone is removed.
        await step("re-import", async () => {
          jar.sets.length = 0;
          jar.removes.length = 0;
          const out = await importProfile("Profile 2", "Profile 2");
          out.sets = jar.sets.map((entry) => ({ ...entry }));
          out.removes = jar.removes.map((entry) => ({ ...entry }));
          out.stored = await stored();
          return out;
        });

        // A profile with only plain values asks for no key.
        await step("plain", async () => {
          const asked = keychain.asked;
          const out = await importProfile("Profile 3", "Profile 3");
          out.askedBefore = asked;
          out.askedAfter = keychain.asked;
          out.stored = await stored();
          return out;
        });

        // A key that does not decrypt: nothing is set.
        await step("wrong key", async () => importProfile("Profile 4", "Profile 4"));

        // A store that throws, with an error that holds a value: the import's answers hold none of it.
        await step("throwing store", async () => {
          jar.mode = "throw";
          const out = await importProfile("Profile 5", "Profile 5");
          jar.mode = "normal";
          return out;
        });

        await step("final", async () => ({
          stored: await stored(),
          tmpLeft: tmpLeft(),
          logs: logs.slice(),
          keychain: { ...keychain },
          idle: await idle(),
        }));
      } else if (PHASE === "relaunch") {
        await step("relaunch", async () => ({ stored: await stored() }));
      } else result.errors.push(failure("phase", `unknown phase ${PHASE}`));
    } catch (error) {
      result.errors.push(failure("fatal", error));
      collected.push({ label: "error fatal", value: failure("fatal", error) });
    }
    // What the window could see, and what happened, go to files; stdout gets counts only.
    await session
      .fromPartition(PARTITION)
      .cookies.flushStore()
      .catch(() => {});
    for (const [label, value] of [
      ["collected", collected],
      ["result", result],
    ])
      fs.writeFileSync(path.join(E.JAI_CI_ROOT, `${label}-${PHASE}.json`), JSON.stringify(value));
    fs.writeSync(
      1,
      `RESULT ${JSON.stringify({ phase: PHASE, steps: Object.keys(result.steps).length, errors: result.errors.length })}\n`,
    );
    // A quit lets Chromium close its cookie database; the exit after it only ends a quit that hangs.
    setTimeout(() => app.exit(0), 10_000).unref();
    app.quit();
  });
}
