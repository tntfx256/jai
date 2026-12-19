// Runs under the real Electron, started by browser-downloads-agent-electron.test.mjs. An agent clicks a link that downloads a file, through
// the real browser manager, the real driver and the real CDP session (the harness: browser-driver-harness.cjs), on a page of a local
// server. The files go to a folder the test made (JAI_TEST_DOWNLOADS), never the person's Downloads. It prints one RESULT line of what the
// agent was told in the outcome of each call, and what the pane was told.
//
// Never takes the keyboard or shows a window: every window is a background window (electron-background.cjs) and the app is never activated.
const { app } = require("electron");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));
const { createExists, createStat, createXattr } = require("./downloads.cjs");

background.background();

/** The number of the element with this role and a name that starts with `name`, in the text of a page. */
function ref(body, role, name) {
  const match = new RegExp(`(?<!\\\\)\\[(\\d+) ${role} "${name}`).exec(body ?? "");
  if (!match) throw new Error(`no ${role} "${name}" in:\n${body}`);
  return Number(match[1]);
}

app
  .whenReady()
  .then(async () => {
    const folder = process.env.JAI_TEST_DOWNLOADS;
    if (!folder) throw new Error("JAI_TEST_DOWNLOADS is the folder this run saves downloads in");
    fs.mkdirSync(folder, { recursive: true });
    const result = {};
    const server = http.createServer((req, res) => {
      if (req.url === "/") {
        res.setHeader("content-type", "text/html");
        return res.end(
          '<!doctype html><title>files</title><h1>Files</h1><a href="/fast">Get the report</a> <a href="/slow">Get the big one</a>',
        );
      }
      if (req.url === "/fast") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="report.txt"',
        });
        return res.end("agent report");
      }
      // The answer starts at once (some bytes with it: a body that sends none keeps the page loading, which is not what a download does) and
      // ends after the agent's call has ended and written its outcome.
      if (req.url === "/slow") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="big.bin"',
          "content-length": "1200",
        });
        res.write(Buffer.alloc(600, 97));
        return setTimeout(() => res.end(Buffer.alloc(600, 98)), 4000);
      }
      res.statusCode = 404;
      res.end("not found");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;

    const h = createHarness({
      electron: require("electron"),
      browser: require("./browser.cjs"),
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
      managerOptions: {
        downloads: {
          folder,
          exists: createExists(fs.lstatSync),
          stat: createStat(fs.lstatSync),
          ...createXattr(require("node:child_process").execFile),
          remove: (file) => fs.promises.rm(file, { force: true }),
        },
      },
    });
    const tab = h.fresh();
    const noticesOfPane = () =>
      h.events.filter((event) => event.type === "notice").map((event) => [event.kind, event.text]);

    const page = await tab.call().open({ url: `${origin}/` });
    // A download that is over by the time the click's outcome is written: told once, as saved.
    result.fast = await tab.call().click({ n: ref(page.body, "link", "Get the report") });
    // One that is still running then: told as begun, and its end comes in the outcome of a later call.
    result.slow = await tab.call().click({ n: ref(page.body, "link", "Get the big one") });
    result.filesWhileRunning = fs.readdirSync(folder).sort();
    await h.until(() => noticesOfPane().some(([, text]) => text.includes("big.bin")), 15000);
    result.read = await tab.call().read({});
    result.again = await tab.call().read({});
    result.files = fs.readdirSync(folder).sort();
    result.pane = noticesOfPane();
    result.url = tab.port.contents().getURL() === `${origin}/`;
    result.folder = folder;
    console.log("RESULT " + JSON.stringify(result));
    tab.release();
    h.manager.dispose();
    server.close();
    app.quit();
  })
  .catch((error) => {
    console.log("RESULT " + JSON.stringify({ error: String((error && error.stack) || error) }));
    app.exit(1);
  });
