// Runs under the real Electron, started by browser-point-electron.test.mjs: the real manager (bundled from src/browser.ts) with the real
// pointer (src/browser-point.ts) over a page served on 127.0.0.1 and a local HTML file (src/browser-local.ts). The person's pointer is
// driven with sendInputEvent, as a mouse over the page is. It prints one RESULT line. Nothing is shown; the partitions are this run's own.
const { app, protocol, WebContentsView, session } = require("electron");
const http = require("node:http");
const path = require("node:path");
const { createBrowserManager, viewWebPreferences } = require("./browser.cjs");
const { createLocalPages, localPrivileges, localPartition } = require("./local.cjs");
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end)
      throw new Error(
        "timed out waiting for " +
          what +
          " | " +
          JSON.stringify((globalThis.__events ?? []).slice(-4)),
      );
    await wait(25);
  }
}

const page = `<!doctype html><meta charset="utf-8"><title>Pricing</title><body style="margin:0;font:16px sans-serif">
<main><section class="plans">
<p id="price" class="price" style="position:absolute;left:20px;top:20px;width:200px;height:30px;margin:0">$19 / month</p>
<input id="pw" type="password" value="PASSWORD-SECRET" style="position:absolute;left:20px;top:80px;width:200px;height:30px">
<input id="em" name="email" aria-label="Email" value="INPUT-SECRET" style="position:absolute;left:20px;top:130px;width:200px;height:30px">
<div id="box" style="position:absolute;left:20px;top:200px;width:400px;height:220px">Plan details
<div contenteditable="true">TYPED-SECRET</div><textarea>AREA-SECRET</textarea><select><option>SELECT-SECRET</option></select>
<input value="INNER-SECRET"></div>
</section></main>
<table style="position:absolute;left:500px;top:20px;border-spacing:0"><tr><td id="td" style="width:200px;height:30px;padding:0">Qty <input id="tdin" style="width:60px"></td></tr></table>
<a id="go" href="#" style="position:absolute;left:500px;top:80px;width:200px;height:30px;display:block">Go <select><option>SEL-SECRET</option></select></a>
<div contenteditable="true" style="position:absolute;left:500px;top:140px;width:300px"><h2 id="eh" style="margin:0;font-size:20px">EDIT-SECRET</h2></div>
<input id="q" style="position:absolute;left:500px;top:200px;width:100px">
<button aria-labelledby="q" style="position:absolute;left:620px;top:200px;width:80px;height:30px">Ask</button>
<div id="sh" role="button" style="position:absolute;left:500px;top:260px;width:200px;height:30px">Shadow</div>
<label for="note" style="position:absolute;left:500px;top:320px">Note <span contenteditable="true">LABELCE-SECRET</span></label>
<input id="note" style="position:absolute;left:500px;top:360px;width:120px;height:24px">
<table style="position:absolute;left:500px;top:420px;border-spacing:0"><tr><td style="width:200px;height:30px;padding:0">PIN <input type="password" id="pin" style="width:80px"></td></tr></table>
<script>
document.getElementById("sh").attachShadow({ mode: "open" }).innerHTML = '<slot></slot> <input value="SHADOW-SECRET">';
// As typing leaves them: values set on the live fields, not attributes.
document.getElementById("tdin").value = "TD-SECRET";
document.getElementById("q").value = "LBL-SECRET";
document.getElementById("pin").value = "PW-SECRET";
</script>`;

protocol.registerSchemesAsPrivileged([localPrivileges]);
background.background();
app
  .whenReady()
  .then(async () => {
    const result = {};
    const server = http.createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(req.url === "/next" ? "<!doctype html><title>Next</title><p>next</p>" : page);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const partition = `persist:jai-point-e2e-${process.pid}`;
    const pages = createLocalPages({
      home: process.env.JAI_POINT_HOME,
      session: () => session.fromPartition(localPartition),
    });
    const events = [];
    globalThis.__events = events;
    const window = background.backgroundWindow({ width: 900, height: 700 });
    const views = [];
    const manager = createBrowserManager({
      partition,
      getSession: (name) => session.fromPartition(name),
      createView: (name) => {
        const view = new WebContentsView({ webPreferences: viewWebPreferences(name) });
        view.setBounds({ x: 0, y: 0, width: 900, height: 700 });
        window.contentView.addChildView(view);
        views.push(view);
        return view;
      },
      removeView: (view) => window.contentView.removeChildView(view),
      zoomFactor: () => window.webContents.getZoomFactor(),
      emit: (event) => events.push(event),
      background: () => "#ffffff",
      placeView: () => {},
      local: pages,
    });
    const opened = manager.go("chat", base + "/", null);
    const tabId = opened.tabId;
    const state = () => manager.state("chat", tabId);
    const loaded = (url) =>
      until(() => {
        const s = state();
        return s && s.url === url && !s.loading && s.page === "page" ? s : null;
      }, "loading " + url);
    await loaded(base + "/");
    // On show in the pane, as the person sees it: a hidden view gets no pointer.
    manager.setViewport({
      chatId: "chat",
      tabId,
      rect: { x: 0, y: 0, width: 900, height: 700 },
      visible: true,
      still: false,
    });
    await wait(200);
    const view = () => manager.viewOf(tabId);
    const move = (x, y) => view().webContents.sendInputEvent({ type: "mouseMove", x, y });
    // The engine's inspector picks on a press only in a page that has drawn a frame since the hover (measured 2026-12-09): a page in the
    // pane draws all the time, but this window is never drawn, so a frame is asked for (a capture, through the pointer's own debugger).
    const click = async (x, y) => {
      view().webContents.sendInputEvent({ type: "mouseMove", x, y });
      await wait(150);
      await view()
        .webContents.debugger.sendCommand("Page.captureScreenshot", { format: "png" })
        .catch(() => {});
      view().webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      view().webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    };
    const last = (type) => events.filter((event) => event.type === type).at(-1);
    const since = (count, type, check = () => true) =>
      until(() => events.slice(count).find((event) => event.type === type && check(event)), type);
    const point = async () => {
      const answer = await manager.point("chat", tabId, true);
      if (!answer.ok) throw new Error("pointing refused: " + answer.reason);
      await wait(150);
    };

    // Hover, then a click: a reference, and pointing goes on until Esc; then the debugger is let go.
    await point();
    let mark = events.length;
    move(60, 35);
    result.hover = (await since(mark, "point", (event) => event.hover)).hover;
    mark = events.length;
    await click(60, 35);
    result.price = (await since(mark, "pointed")).element;
    await wait(150);
    result.onAfterPick = last("point")?.on;
    manager.pointKey("chat", tabId, "escape");
    await until(() => last("point")?.on === false, "pointing to end");
    result.attachedAfter = view().webContents.debugger.isAttached();

    // A password field cannot be picked: pointing stays on, and says why.
    await point();
    mark = events.length;
    await click(60, 95);
    result.password = (await since(mark, "point", (event) => event.refused)).refused;
    result.stillOn = last("point").on;
    // ↑ from the price: its parent.
    mark = events.length;
    move(60, 35);
    await since(mark, "point", (event) => event.hover);
    mark = events.length;
    manager.pointKey("chat", tabId, "up");
    result.parent = (await since(mark, "point", (event) => event.hover)).hover;
    manager.pointKey("chat", tabId, "escape");
    await until(() => last("point")?.on === false, "Esc to end pointing");

    // A field: named, never its value.
    await point();
    mark = events.length;
    await click(60, 145);
    result.field = (await since(mark, "pointed")).element;

    // A container holding what the person typed: none of it.
    await point();
    mark = events.length;
    await click(400, 400);
    result.box = (await since(mark, "pointed")).element;

    // Elements whose accessible name holds what is typed, chosen or written in them: their words come from the page alone.
    result.named = {};
    for (const [name, x, y] of [
      ["cell", 505, 30],
      ["link", 505, 90],
      ["editorHeading", 510, 150],
      ["labelledButton", 640, 210],
      ["shadowHost", 505, 270],
      ["fieldLabelledByEditor", 520, 370],
      ["passwordCell", 505, 430],
    ]) {
      await point();
      mark = events.length;
      await click(x, y);
      const picked = await since(mark, "pointed");
      result.named[name] = {
        role: picked.element.role,
        label: picked.element.label,
        text: picked.element.text,
      };
    }

    // A navigation ends pointing.
    await point();
    manager.go("chat", base + "/next", tabId);
    await until(() => last("point")?.on === false, "a navigation to end pointing");
    await loaded(base + "/next");
    result.endedByNavigation = true;

    // A file on this Mac: its reference names the file, never the page's private address.
    manager.go("chat", process.env.JAI_POINT_FILE, tabId);
    await until(
      () => state()?.url?.startsWith("file://") && !state().loading && state().page === "page",
      "the file",
    );
    await point();
    mark = events.length;
    await click(60, 35);
    result.local = (await since(mark, "pointed")).element;

    result.leaked = JSON.stringify(events).match(/[A-Z]+-SECRET|•/g) ?? [];
    console.log("RESULT " + JSON.stringify(result));
    manager.dispose();
    server.close();
    app.quit();
  })
  .catch((error) => {
    console.log("RESULT " + JSON.stringify({ error: String((error && error.stack) || error) }));
    app.exit(1);
  });
