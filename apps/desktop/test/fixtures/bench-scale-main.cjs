// Runs under the real Electron, started by scripts/bench-scale.mjs (pnpm --filter @jai/desktop bench:scale). It is the window half of the
// benchmark: it loads the renderer, built with the benchmark hooks on, against the stub window.jai of bench-scale-page.js, and runs the
// measurements (d) to (h) in that page. Windows are never shown and cannot take focus (electron-background.cjs), so a run does not
// interrupt whoever is using the Mac. It prints one RESULT line.
//
// JAI_BENCH_PAGE is the folder with renderer.html (and the files it loads); JAI_BENCH_PLAN is { bootRounds, switchRounds } as JSON.
const { app } = require("electron");
const path = require("node:path");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);

background();

const page = process.env.JAI_BENCH_PAGE;
const plan = JSON.parse(process.env.JAI_BENCH_PLAN);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (text) => console.error(`[bench] ${text}`);

/**
 * A window that is never shown and cannot take focus. Its page still runs animation frames (about 120 a second on this Mac) and lays out:
 * Step 0's spike tried six option sets (off screen and on screen, with and without backgroundThrottling, paintWhenInitiallyHidden and
 * offscreen rendering), and the plain never-shown window already does. backgroundThrottling is off only so that load on the Mac does not
 * slow the page's frames.
 */
async function open(query) {
  const window = backgroundWindow(
    { width: 1280, height: 800, webPreferences: { backgroundThrottling: false } },
    { onScreen: false },
  );
  const problems = { console: [], gone: [] };
  window.webContents.on("console-message", (event) => {
    if (event.level === "error" || event.level === 3) problems.console.push(event.message);
  });
  window.webContents.on("render-process-gone", (_event, details) =>
    problems.gone.push(details.reason),
  );
  await window.loadFile(path.join(page, "renderer.html"), query ? { query } : undefined);
  return {
    problems,
    run: (code) => window.webContents.executeJavaScript(code),
    close: () => window.destroy(),
  };
}
const call = (view, name, args) =>
  view.run(`window.__bench.${name}(${args === undefined ? "" : JSON.stringify(args)})`);

app.whenReady().then(async () => {
  const started = Date.now();
  const result = { electron: process.versions.electron, chrome: process.versions.chrome };
  const problems = [];
  try {
    // (d): the page loads from nothing, a window of its own each time.
    result.boot = [];
    for (let i = 0; i < plan.bootRounds; i++) {
      const view = await open();
      result.boot.push(await call(view, "boot"));
      problems.push(...view.problems.console, ...view.problems.gone);
      view.close();
      await wait(300);
    }
    log(`(d) ${result.boot.length} loads`);

    // (e): a page of its own, as before the chats it goes to were part of the seed, so that (f) and (g) start from a page that has not been
    // switched about. Each size has plan.switchRounds + 1 chats (the first is the switch that is not counted), each shown once.
    const switching = await open();
    await call(switching, "boot");
    result.frame = await call(switching, "frameRate");
    const ids = await switching.run("window.__bench.ids");
    const neutral = ids.plain.find((id) => id !== ids.first);
    for (const targets of [ids.medium, ids.long])
      if (targets.length !== plan.switchRounds + 1)
        throw new Error(
          `the seed has ${targets.length} chats to switch to, not ${plan.switchRounds + 1}`,
        );
    result.switch = {
      medium: await call(switching, "switches", { targets: ids.medium, neutral }),
    };
    result.switch.long = await call(switching, "switches", { targets: ids.long, neutral });
    result.switchProblems = await call(switching, "problems");
    problems.push(...switching.problems.console, ...switching.problems.gone);
    switching.close();
    log("(e) done");

    // (f), (g): one page, used in turn, with the chat that opens at boot shown.
    const view = await open();
    await call(view, "boot");
    const background10 = ids.plain.filter((id) => id !== ids.first && id !== neutral).slice(0, 10);
    result.stream = {
      background: await call(view, "stream", { chatIds: background10, deltas: 40, bytes: 120 }),
    };
    result.stream.active = await call(view, "stream", {
      chatIds: [ids.first],
      deltas: 100,
      bytes: 120,
    });
    log("(f) done");
    result.markdown = await call(view, "markdown", {
      chatId: ids.first,
      chunkBytes: 200,
      chunks: 150,
    });
    log("(g) done");
    result.problems = await call(view, "problems");
    problems.push(...view.problems.console, ...view.problems.gone);
    view.close();

    // (h): the Browser pane open (the page sets the setting that opens it, from ?browser=1).
    const browser = await open({ browser: "1" });
    await call(browser, "boot");
    result.tick = {
      idle: await call(browser, "tick", { ms: 3000, streaming: false }),
      streaming: await call(browser, "tick", { ms: 3000, streaming: true, chatId: ids.first }),
    };
    result.browserProblems = await call(browser, "problems");
    problems.push(...browser.problems.console, ...browser.problems.gone);
    browser.close();
    log("(h) done");
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  result.consoleErrors = problems;
  result.durationMs = Date.now() - started;
  console.log("RESULT " + JSON.stringify(result));
  app.exit(result.error ? 1 : 0);
});
