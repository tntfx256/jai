// Runs under the real Electron, started by browser-device-agent-electron.test.mjs: an agent's tab drawn as a phone, through the real
// manager, driver and view host (browser-driver-harness.cjs). The agent clicks at full size (the tab not on show) and on the scaled page
// in the pane, in the page and in a frame of another site; the person points at the scaled page; the agent leaves while they still point.
// It prints one RESULT line. Nothing is shown or focused.
const { app } = require("electron");
const http = require("node:http");
const path = require("node:path");
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const META =
  '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">';
const button = (name, left, top, press) =>
  `<button style="position:absolute;left:${left}px;top:${top}px;width:120px;height:60px" onclick="${press}">${name}</button>`;

let other;
const pages = {
  "/meta": () =>
    `<!doctype html>${META}<title>m</title><body style="margin:0">${button("near", 200, 500, "document.title='near ' + ++window.n")}<p id="price" style="position:absolute;left:100px;top:300px;width:200px;height:40px;margin:0">$19 / month</p><script>window.n=0</script>`,
  "/plain": () =>
    `<!doctype html><meta charset="utf-8"><title>p</title><body style="margin:0;height:2600px">${button("far", 700, 1500, "document.title='far'")}`,
  "/frames": () =>
    `<!doctype html>${META}<title>f</title><body style="margin:0"><iframe src="${other}/inner" style="position:absolute;left:40px;top:300px;width:300px;height:200px;border:0"></iframe><script>onmessage=(e)=>document.title=e.data</script>`,
  // What the page's first script finds `print` to be.
  "/print": () =>
    `<!doctype html>${META}<script>document.title=String(window.print).includes("[native code]")?"native":"replaced"</script>`,
  "/inner": () =>
    `<!doctype html>${META}<body style="margin:0">${button("inner", 120, 100, "parent.postMessage('inner ' + navigator.maxTouchPoints + ' ' + /iPhone/.test(navigator.userAgent), '*')")}`,
};
const server = http.createServer((request, response) => {
  response.setHeader("content-type", "text/html");
  response.end(pages[request.url.split("?")[0]]?.() ?? "<title>none</title>");
});

const READ = "[innerWidth, navigator.maxTouchPoints, /iPhone/.test(navigator.userAgent)]";

app.whenReady().then(async () => {
  const result = {};
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    other = `http://localhost:${server.address().port}`;
    const h = createHarness({
      electron: require("electron"),
      browser: require("./browser.cjs"),
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
      managerOptions: { rootChatId: (id) => (id.startsWith("agent") ? "c" : id) },
    });
    const manager = h.manager.real;
    const call = manager.agent("agent-1", new AbortController().signal, () => ({ allowed: true }));
    await call.open({ url: `${origin}/meta` });
    const port = h.manager.agentPort("agent-1");
    const view = () => h.manager.viewOf("agent-1", "agent");
    const contents = () => view().webContents;
    const tabId = manager.tabs()[0].tabId;
    const page = () => contents().executeJavaScript(READ);
    const click = async (name) => {
      const read = await call.read({});
      const found = new RegExp(`\\[(\\d+) button "${name}"\\]`).exec(read.body ?? "");
      if (!found) return { missing: read.body };
      const start = h.commands.length;
      const clicked = await call.click({ n: Number(found[1]) });
      await wait(400);
      return {
        outcome: clicked.outcome,
        isError: clicked.isError ?? false,
        title: contents().getTitle(),
        presses: h.commands
          .slice(start)
          .filter(
            ({ method, params }) =>
              method === "Input.dispatchMouseEvent" && params.type === "mousePressed",
          ).length,
      };
    };

    // 1. Not on show: the view keeps the pane's size, the page is a phone's.
    port.resize({ id: "iphone-18-pro" });
    await wait(600);
    result.hidden = { page: await page(), view: view().getBounds() };
    result.hiddenClick = await click("near");

    // 2. On show in a short pane: the view and the page are scaled down, and a click lands.
    const rect = { x: 0, y: 0, width: 420, height: 400 };
    manager.setViewport({ chatId: "c", tabId, rect, visible: true, still: false });
    await wait(600);
    result.shown = { page: await page(), view: view().getBounds() };
    result.shownClick = await click("near");

    // 3. The person points at the price on the scaled page.
    await manager.point("c", tabId, true);
    await wait(300);
    const scale = view().getBounds().height / 714;
    const x = 160 * scale;
    const y = 320 * scale;
    contents().sendInputEvent({ type: "mouseMove", x, y });
    await wait(200);
    await contents()
      .debugger.sendCommand("Page.captureScreenshot", { format: "png" })
      .catch(() => {});
    contents().sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
    contents().sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    await h.until(() => h.events.some((event) => event.type === "pointed"), 5000);
    result.picked = h.events.find((event) => event.type === "pointed")?.element?.label ?? null;

    // 4. A frame of another site, and a page with no viewport tag, both on the scaled page.
    await call.open({ url: `${origin}/frames` });
    await wait(600);
    result.frameClick = await click("inner");
    await call.open({ url: `${origin}/plain` });
    await wait(600);
    result.plainClick = await click("far");

    // 5. The person gives the pane its size back while the agent has the tab.
    await call.open({ url: `${origin}/meta` });
    await wait(300);
    manager.setDevice("c", tabId, null);
    await wait(600);
    result.reset = { page: await page(), view: view().getBounds() };

    // The tool's own action: a device by name, what it says, and a tall page in pictures.
    const named = await call.resize({ device: "pixel-10" });
    result.named = { outcome: named.outcome, page: await page() };
    await call.resize({ width: 402, height: 8192 });
    const taken = await call.screenshot({});
    result.tall = (taken.pictures ?? []).map((data) => {
      const png = Buffer.from(data, "base64");
      return [png.readUInt32BE(16), png.readUInt32BE(20)];
    });
    const off = await call.resize({ device: "pane" });
    result.off = { outcome: off.outcome, page: await page() };

    // 6. The agent sets a phone again and leaves while the person points: nothing of the phone stays.
    port.resize({ id: "iphone-18-pro" });
    await wait(600);
    await manager.point("c", tabId, true);
    await wait(300);
    const before = contents();
    manager.releaseChats(["agent-1"]);
    await wait(800);
    result.released = {
      attached: before.debugger.isAttached(),
      page: await before.executeJavaScript(READ),
      device: h.events.filter((event) => event.type === "state").at(-1)?.tab.device ?? null,
    };

    // 7. The person's device stays on their tab through an agent's visit: nothing else of the visit does.
    await manager.point("c", tabId, false);
    manager.setDevice("c", tabId, { id: "iphone-18-pro" });
    await wait(600);
    const visitor = manager.agent("agent-2", new AbortController().signal, () => ({
      allowed: true,
    }));
    await visitor.read({ tab: tabId });
    manager.releaseChats(["agent-2"]);
    await wait(600);
    const reports = [];
    before.debugger.on("message", (_event, method) => reports.push(method.split(".")[0]));
    await before.loadURL(`${origin}/print`);
    await wait(400);
    result.after = {
      attached: before.debugger.isAttached(),
      print: before.getTitle(),
      touch: await before.executeJavaScript("navigator.maxTouchPoints"),
      reports: [...new Set(reports)],
    };
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  console.log("RESULT " + JSON.stringify(result));
  server.close();
  app.quit();
});
