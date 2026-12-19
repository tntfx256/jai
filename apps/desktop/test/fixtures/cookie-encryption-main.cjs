// Runs under a copy of Electron whose cookie-encryption fuse is on (cookie-encryption-electron.test.mjs). It stores one cookie from a
// local test server in a persistent partition, or, on the relaunch, reads it back and has the page send it, and prints one RESULT line.
//
// A copy with the fuse on encrypts cookies with a key from the login Keychain, and nothing in a test may reach the person's.
// `--use-mock-keychain` swaps it for a fixed in-memory one, so the first thing this file does is refuse to go on without that switch:
// before the app is ready and before any session exists, it prints why and exits. The test starts the fused copy only with the switch,
// and runs this refusal on the stock Electron (fuse off, so no Keychain either way) to show it works.
//
// Nothing here shows a window or takes the keyboard: the one window is a background window (electron-background.cjs). The only page is
// the local server's. A cookie's value is never printed, only whether it matched.
const { app, session } = require("electron");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

if (!app.commandLine.hasSwitch("use-mock-keychain")) {
  fs.writeSync(1, `RESULT ${JSON.stringify({ refused: "no --use-mock-keychain" })}\n`);
  app.exit(3);
} else {
  run();
}

function run() {
  const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
  background.background();
  const PHASE = process.env.JAI_E1_PHASE; // "set": store the cookie. "get": read it back after a relaunch.
  const NAME = process.env.JAI_E1_NAME;
  const VALUE = process.env.JAI_E1_VALUE;

  // What the page is sent is answered as a yes or no, never as the cookie.
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/set") {
      res.setHeader("set-cookie", `${NAME}=${VALUE}; Max-Age=3600; Path=/`);
      return res.end("set");
    }
    if (url.pathname === "/echo") {
      const sent = String(req.headers.cookie ?? "").split("; ");
      res.setHeader("content-type", "text/plain");
      return res.end(JSON.stringify({ has: sent.includes(`${NAME}=${VALUE}`) }));
    }
    res.statusCode = 404;
    res.end();
  });
  const listen = () =>
    new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

  app.whenReady().then(async () => {
    const result = {
      ready: true,
      phase: PHASE,
      appName: app.getName(),
      defaultApp: process.defaultApp === true,
    };
    try {
      const ses = session.fromPartition("persist:jai-e1");
      const origin = `http://127.0.0.1:${await listen()}`;
      const window = background.backgroundWindow({
        width: 300,
        height: 200,
        webPreferences: { session: ses, sandbox: true, contextIsolation: true },
      });
      if (PHASE === "set") {
        await window.loadURL(`${origin}/set`);
        result.stored = (await ses.cookies.get({ name: NAME })).length;
        await ses.cookies.flushStore();
      } else if (PHASE === "get") {
        const cookies = await ses.cookies.get({ name: NAME });
        result.stored = cookies.length;
        result.readBack = cookies.length === 1 && cookies[0].value === VALUE;
        await window.loadURL(`${origin}/echo`);
        const body = await window.webContents.executeJavaScript("document.body.innerText");
        result.sent = JSON.parse(body).has === true;
      } else result.error = `unknown phase ${PHASE}`;
    } catch (error) {
      result.error = String(error?.message ?? error);
    }
    server.closeAllConnections();
    server.close();
    fs.writeSync(1, `RESULT ${JSON.stringify(result)}\n`);
    // A quit lets Chromium close its cookie database; the exit after it only ends a quit that hangs.
    setTimeout(() => app.exit(0), 10_000).unref();
    app.quit();
  });
}
