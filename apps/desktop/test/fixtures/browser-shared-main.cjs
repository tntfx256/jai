// Runs under the real Electron, started by browser-shared-electron.test.mjs: one tab, the person's and an agent's by turns. It opens as a
// person's does (hidden in the main window), an agent is given it by its id (the view moves to the holder window, the debugger attaches),
// leaves it, and is given it again; and what the page holds (a half-filled form, its scroll, a question it asks) is looked at on the way.
// Then the icons of real pages. It prints one RESULT line. Never takes the keyboard or shows a window (electron-background.cjs).
const { app, net, session, dialog } = require("electron");
const http = require("node:http");
const zlib = require("node:zlib");
const path = require("node:path");
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));
const { createIcons } = require("./favicon.cjs");

background.background();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A PNG of one colour, `side` pixels square. */
function png(side, [r, g, b]) {
  const row = Buffer.concat([
    Buffer.from([0]),
    Buffer.concat(Array.from({ length: side }, () => Buffer.from([r, g, b]))),
  ]);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(Array.from({ length: side }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
/** The PNG inside an ICO file, as many sites serve it. */
function ico(image) {
  const head = Buffer.alloc(22);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(1, 4);
  head.set([16, 16, 0, 0], 6);
  head.writeUInt16LE(1, 10);
  head.writeUInt16LE(32, 12);
  head.writeUInt32LE(image.length, 14);
  head.writeUInt32LE(22, 18);
  return Buffer.concat([head, image]);
}

const hits = [];
const FORM = `<!doctype html><title>Form</title><link rel="icon" href="/red.png"><body style="margin:0;height:6000px">
<input id="name" aria-label="Name"><input id="pass" type="password" aria-label="Password"><button id="go" onclick="document.title='gone'">Go</button>
<script>
  window.frames = 0;
  (function f() { frames++; requestAnimationFrame(f); })();
</script>`;
const ICONS = {
  "/green": `<link rel="icon" href="/green.ico">`,
  "/svg": `<link rel="icon" type="image/svg+xml" href="/shape.svg">`,
  "/lies": `<link rel="icon" href="/lies.png">`,
  "/moved": `<link rel="icon" href="/moved.png">`,
  "/csp": `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src *; script-src 'none'"><link rel="icon" href="/blue.png">`,
};
const server = http.createServer((request, response) => {
  hits.push({ url: request.url, cookie: request.headers.cookie, referer: request.headers.referer });
  const send = (type, body) => {
    response.setHeader("content-type", type);
    response.end(body);
  };
  if (request.url === "/form") {
    response.setHeader("set-cookie", "seen=1; Path=/");
    return send("text/html", FORM);
  }
  if (ICONS[request.url])
    return send("text/html", `<!doctype html><title>x</title>${ICONS[request.url]}<p>x`);
  if (request.url === "/red.png") return send("image/png", png(64, [255, 0, 0]));
  if (request.url === "/blue.png") return send("image/png", png(16, [0, 0, 255]));
  if (request.url === "/green.ico") return send("image/x-icon", ico(png(16, [0, 255, 0])));
  if (request.url === "/shape.svg")
    return send(
      "image/svg+xml",
      `<svg xmlns="http://www.w3.org/2000/svg"><rect width="9" height="9"/></svg>`,
    );
  if (request.url === "/lies.png")
    return send("image/png", `<svg xmlns="http://www.w3.org/2000/svg"/>`);
  if (request.url === "/moved.png") {
    response.statusCode = 302;
    response.setHeader("location", "/red.png");
    return response.end();
  }
  response.statusCode = 404;
  response.end();
});

app.whenReady().then(async () => {
  const result = {};
  try {
    // Electron's own dialog path must never be reached: counted, and it shows nothing.
    result.boxes = 0;
    dialog.showMessageBox = async () => (result.boxes++, { response: 0 });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const h = createHarness({
      electron: require("electron"),
      browser: require("./browser.cjs"),
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
      managerOptions: {
        rootChatId: (id) => (id.startsWith("agent") ? "c" : id),
        agentIdleMs: 1500,
        icons: createIcons((url) =>
          net.request({
            url,
            session: session.fromPartition("persist:jai-browser"),
            credentials: "omit",
            redirect: "manual",
            referrerPolicy: "no-referrer",
            cache: "no-store",
          }),
        ),
      },
    });
    const manager = h.manager.real;
    const call = (chat, signal = new AbortController().signal) =>
      manager.agent(chat, signal, () => ({ allowed: true }));
    const { tabId } = manager.openUrl("c", `${origin}/form`);
    const loaded = (id) =>
      h.until(() => {
        const state = manager.state("c", id);
        return state?.page === "page" && !state.loading;
      }, 5000);
    await loaded(tabId);
    const view = manager.viewOf(tabId);
    const page = (code) => view.webContents.executeJavaScript(code);
    const inMain = () => h.pane().contentView.children.includes(view);
    const held = () =>
      page(`[document.getElementById("name").value, scrollY, document.activeElement.id]`);
    const frames = async () => {
      const before = await page("window.frames");
      await wait(500);
      return (await page("window.frames")) - before;
    };
    await page(
      `document.getElementById("name").value = "half"; document.getElementById("name").focus(); scrollTo(0, 333); 0`,
    );
    result.person = {
      inMain: inMain(),
      visible: view.getVisible(),
      held: await held(),
      attached: view.webContents.debugger.isAttached(),
    };

    // An agent is given the tab by its id, and reads it at once.
    const read = await call("agent-1").read({ tab: tabId });
    result.given = {
      outcome: read.outcome,
      tab: read.tab,
      isError: read.isError ?? false,
      body: read.body,
      inMain: inMain(),
      visible: view.getVisible(),
      held: await held(),
      attached: view.webContents.debugger.isAttached(),
      frames: await frames(),
    };
    const scrolled = await call("agent-1").press({ key: "PageDown" });
    await wait(300);
    result.pageDown = { isError: scrolled.isError ?? false, scroll: await page("scrollY") };

    // Between its calls the page asks: the person's, held for the card, with the debugger attached.
    manager.setViewport({
      chatId: "c",
      tabId,
      rect: { x: 10, y: 10, width: 420, height: 300 },
      visible: true,
      still: false,
    });
    await wait(200);
    result.shown = { inMain: inMain(), visible: view.getVisible() };
    const asking = page(
      `(() => { const t = performance.now(); const v = confirm("Sure?"); return [v, performance.now() - t]; })()`,
    );
    asking.catch(() => {});
    const asked = await h.until(() => h.events.some((event) => event.type === "dialog"), 3000);
    const card = h.events.findLast((event) => event.type === "dialog");
    await wait(300);
    // An agent's call meanwhile is refused at once, and the page is still there, held.
    const refusedAt = Date.now();
    const refused = await call("agent-1").click({ n: 1 });
    result.card = {
      asked: Boolean(asked),
      refused: refused.outcome,
      refusedMs: Date.now() - refusedAt,
      alive: !view.webContents.isDestroyed() && manager.viewOf(tabId) === view,
      answered: manager.answerDialog("c", tabId, card?.dialog.id, true, false),
    };
    result.card.page = await Promise.race([asking, wait(3000).then(() => "held")]);
    // During a call it is answered quietly, and the agent is told.
    const quiet = call("agent-1").read({});
    const inCall = page(`confirm("During?")`);
    const [told, value] = await Promise.all([
      quiet,
      Promise.race([inCall, wait(3000).then(() => "held")]),
    ]);
    result.during = {
      value,
      outcome: told.outcome,
      dialogs: h.events.filter((event) => event.type === "dialog").length,
    };
    manager.hideViews();

    // Idle: the agent leaves it. The page is an ordinary hidden one again, as it was.
    await h.until(() => !manager.state("c", tabId)?.agent, 6000);
    await wait(200);
    result.left = {
      inMain: inMain(),
      visible: view.getVisible(),
      attached: view.webContents.debugger.isAttached(),
      value: (await held())[0],
      frames: await frames(),
    };
    // Another agent is given it, then the first again: one debugger at a time, the same page.
    const second = await call("agent-2").read({ tab: tabId });
    const first = await call("agent-1").read({ tab: tabId });
    const again = await call("agent-2").read({});
    result.taken = {
      outcomes: [second, first, again].map((r) => r.outcome),
      errors: [second, first, again].map((r) => r.isError ?? false),
      same: manager.viewOf(tabId) === view,
      value: (await held())[0],
    };
    // The numbers of two tabs are never the same.
    const other = await call("agent-1").open({ url: `${origin}/form` });
    const numbers = (body) =>
      [...(body ?? "").matchAll(/(?<!\\)\[(\d+) /g)].map((m) => Number(m[1]));
    result.numbers = {
      tab: again && numbers(again.body),
      other: numbers(other.body),
      otherTab: other.tab,
    };
    result.listed = (await call("agent-1").tabs()).body;

    // Icons.
    const iconOf = async (route) => {
      const { tabId: id } = manager.openUrl("icons", `${origin}${route}`);
      const at = () => manager.icons().find((icon) => icon.tabId === id)?.pixels;
      await h.until(() => Boolean(at()), 2500);
      const pixels = at();
      manager.close("icons", id);
      return pixels
        ? [pixels.length, ...pixels.subarray(4 * (16 * 32 + 16), 4 * (16 * 32 + 16) + 4)]
        : null;
    };
    result.icons = {};
    for (const route of ["/form", "/green", "/svg", "/lies", "/moved", "/csp"])
      result.icons[route] = await iconOf(route);
    result.iconRequests = hits
      .filter((hit) => /\.(png|ico)$/.test(hit.url))
      .map(({ cookie, referer }) => [cookie ?? null, referer ?? null]);
    // A page whose process is gone, in a tab no agent has: an agent's call makes it again, and waits on nothing.
    const { tabId: dead } = manager.openUrl("c", `${origin}/csp`);
    await loaded(dead);
    manager.viewOf(dead).webContents.forcefullyCrashRenderer();
    await h.until(() => manager.state("c", dead)?.page === "failed", 3000);
    const at = Date.now();
    const revived = await call("agent-1").read({ tab: dead });
    result.crashed = { isError: revived.isError ?? false, body: revived.body, ms: Date.now() - at };
    result.hooks = h.hooks;
    manager.dispose();
  } catch (error) {
    result.error = String((error && error.stack) || error);
  } finally {
    server.close();
    console.log("RESULT " + JSON.stringify(result));
    app.exit(result.error ? 1 : 0);
  }
});
