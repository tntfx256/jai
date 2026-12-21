// Runs under the real Electron, started by browser-point-agent-electron.test.mjs: a person's tab on show in the pane, through the real
// manager, driver and view host (browser-driver-harness.cjs). A page's Copy button writes to the clipboard; then the person points while
// an agent reads the tab and clicks a button in it, and picks an element after. It prints one RESULT line. Nothing is shown or focused.
const { app, clipboard } = require("electron");
const http = require("node:http");
const path = require("node:path");
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PAGE = `<!doctype html><meta charset="utf-8"><title>Pricing</title><body style="margin:0;font:16px sans-serif">
<button id="copy" style="position:absolute;left:20px;top:20px;width:160px;height:40px">Copy</button>
<button id="tap" style="position:absolute;left:20px;top:100px;width:160px;height:40px">Tap</button>
<button id="buy" style="position:absolute;left:220px;top:100px;width:160px;height:40px">Buy</button>
<p id="price" style="position:absolute;left:20px;top:200px;width:200px;height:30px;margin:0">$19 / month</p>
<script>
let taps = 0;
document.getElementById("copy").onclick = () =>
  navigator.clipboard.writeText("copied by the page").then(
    () => (document.title = "copied"),
    (error) => (document.title = "refused: " + error.name + " " + error.message),
  );
document.getElementById("tap").onclick = () => (document.title = "taps " + ++taps);
let buys = 0;
document.getElementById("buy").onclick = () => (window.buys = ++buys);
</script>`;

const server = http.createServer((_request, response) => {
  response.setHeader("content-type", "text/html");
  response.end(PAGE);
});

app.whenReady().then(async () => {
  const result = {};
  // The person's own clipboard is put back as it was.
  const kept = await clipboard.readText();
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const h = createHarness({
      electron: require("electron"),
      browser: require("./browser.cjs"),
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
      managerOptions: { rootChatId: (id) => (id.startsWith("agent") ? "c" : id) },
    });
    const manager = h.manager.real;
    const { tabId } = manager.openUrl("c", `${origin}/`);
    await h.until(() => {
      const state = manager.state("c", tabId);
      return state?.page === "page" && !state.loading;
    }, 5000);
    manager.setViewport({
      chatId: "c",
      tabId,
      rect: { x: 0, y: 0, width: 900, height: 600 },
      visible: true,
      still: false,
    });
    await wait(300);
    const contents = () => manager.viewOf(tabId).webContents;
    const title = () => contents().getTitle();
    const pointEvents = () => h.events.filter((event) => event.type === "point");
    const picked = () => h.events.filter((event) => event.type === "pointed");
    // The engine's inspector picks on a press only in a page that has drawn a frame since the hover (browser-point-main.cjs): a capture
    // asks for one, through the debugger the pointer holds.
    const personClick = async (x, y, frame = false) => {
      contents().sendInputEvent({ type: "mouseMove", x, y });
      await wait(150);
      if (frame)
        await contents()
          .debugger.sendCommand("Page.captureScreenshot", { format: "png" })
          .catch(() => {});
      contents().sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      contents().sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    };

    // 1. The person presses a page's Copy button. The window is never focused here, so the page is made to believe it has focus, as
    // the app's window has when the person clicks in it (a debugger of this test's own, let go before pointing).
    await clipboard.writeText("before");
    contents().debugger.attach("1.3");
    await contents().debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    await personClick(100, 40);
    await h.until(() => title() !== "Pricing", 3000);
    contents().debugger.detach();
    result.copy = {
      title: title(),
      clipboard: await clipboard.readText(),
      notices: h.events.filter((event) => event.type === "notice").map((event) => event.text),
    };

    // 2. The person points; an agent reads the tab and clicks Tap in it.
    result.point = await manager.point("c", tabId, true);
    await wait(200);
    const call = manager.agent("agent-1", new AbortController().signal, () => ({ allowed: true }));
    const read = await call.read({ tab: tabId });
    const tap = /\[(\d+) button "Tap"\]/.exec(read.body ?? "");
    result.read = {
      outcome: read.outcome,
      tap: tap ? Number(tap[1]) : null,
      pointing: pointEvents().at(-1)?.on,
    };
    if (!tap) result.read.body = read.body;
    const before = picked().length;
    const debug = contents().debugger;
    const send = debug.sendCommand.bind(debug);
    const dispatchAck = Promise.withResolvers();
    const inputAck = Promise.withResolvers();
    const restoreAck = Promise.withResolvers();
    let delivered = 0;
    let dispatchPending = 0;
    let restoring = false;
    let restored = false;
    // Hold the genuine CDP gesture before dispatch and its acknowledgements after dispatch.
    // A person-first click at the exact agent coordinate and concurrent different-coordinate
    // input are delivered to the actual native cover, never to the underlying page.
    debug.sendCommand = (method, params, ...rest) => {
      if (
        method === "Input.dispatchMouseEvent" &&
        (params.type === "mousePressed" || params.type === "mouseReleased") &&
        delivered < 2
      ) {
        dispatchPending++;
        return dispatchAck.promise
          .then(() => send(method, params, ...rest))
          .then(async (value) => {
            delivered++;
            await inputAck.promise;
            return value;
          });
      }
      const sent = send(method, params, ...rest);
      if (method === "Overlay.enable" && delivered === 2 && !restored) {
        return sent.then(async (value) => {
          restoring = true;
          await restoreAck.promise;
          return value;
        });
      }
      if (method === "Overlay.setInspectMode" && params.mode === "searchForNode" && restoring) {
        return sent.then((value) => {
          restored = true;
          return value;
        });
      }
      return sent;
    };
    const physicalClick = async (x, y) => {
      const shield = h.viewHost.inputShield();
      if (!shield || !shield.getVisible() || !h.pane().contentView.children.includes(shield))
        throw Error("the native input shield is not covering the page");
      const pageBounds = manager.viewOf(tabId).getBounds();
      if (JSON.stringify(shield.getBounds()) !== JSON.stringify(pageBounds))
        throw Error("input shield differs from the page bounds");
      const children = h.pane().contentView.children;
      if (children.indexOf(shield) <= children.indexOf(manager.viewOf(tabId)))
        throw Error("input shield is not above the page");
      shield.webContents.sendInputEvent({
        type: "mouseDown",
        x,
        y,
        button: "left",
        clickCount: 1,
      });
      shield.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
      await wait(100);
      return contents().executeJavaScript("window.buys ?? 0");
    };
    const clicking = tap ? call.click({ n: Number(tap[1]) }) : Promise.resolve(null);
    let clicked;
    try {
      if (!(await h.until(() => dispatchPending === 2, 5000)))
        throw new Error("agent input not queued");
      await physicalClick(100, 120);
      result.beforeAgentTitle = title();
      dispatchAck.resolve();
      if (!(await h.until(() => delivered === 2, 5000)))
        throw new Error("agent input not delivered");
      result.buysInPause = await physicalClick(300, 120);
      inputAck.resolve();
      // The inspector is restoring, but the host has not yet received the enable acknowledgement.
      if (!(await h.until(() => restoring, 5000))) throw new Error("inspector did not restore");
      result.buysInRestore = await physicalClick(300, 120);
      restoreAck.resolve();
      clicked = await clicking;
      if (!(await h.until(() => restored, 5000)))
        throw new Error("inspector restore not delivered");
    } finally {
      dispatchAck.resolve();
      inputAck.resolve();
      restoreAck.resolve();
      debug.sendCommand = send;
    }
    result.agentClick = {
      outcome: clicked?.outcome,
      isError: clicked?.isError ?? false,
      title: title(),
      picked: picked().length - before,
      pointing: pointEvents().at(-1)?.on,
    };

    // 3. The inspector has the mouse again: the person picks the price.
    await wait(500);
    const mark = picked().length;
    await personClick(60, 215, true);
    await h.until(() => picked().length > mark, 5000);
    result.personPick = picked()[mark]?.element?.label ?? null;
    result.attachedAfter = contents().debugger.isAttached();

    // 4. Pointing ended, the agent keeps the debugger: its clicks reach the page as before.
    // The person's pick used the page, so the agent reads it again first, as it is told to.
    const again = await call.read({ tab: tabId });
    const tapAgain = /\[(\d+) button "Tap"\]/.exec(again.body ?? "");
    const after = tapAgain ? await call.click({ n: Number(tapAgain[1]) }) : null;
    await wait(200);
    result.afterPointing = {
      outcome: after?.outcome,
      isError: after?.isError ?? false,
      title: title(),
    };
  } catch (error) {
    result.error = String((error && error.stack) || error);
  } finally {
    await clipboard.writeText(kept);
  }
  console.log("RESULT " + JSON.stringify(result));
  server.close();
  app.quit();
});
