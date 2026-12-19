// Runs under the real Electron, started by browser-device-person-electron.test.mjs: a person's tab drawn as a phone, through the real
// manager and view host (browser-driver-harness.cjs): told to the page, kept on another site, taken off while the person points, a page's
// confirm on a phone, a page closed to save memory coming back, and a crashed page. It prints one RESULT line. Nothing is shown or focused.
const { app } = require("electron");
const http = require("node:http");
const path = require("node:path");
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// What the page's first script saw, kept in the title.
const PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<script>document.title = JSON.stringify([innerWidth, navigator.maxTouchPoints, /iPhone/.test(navigator.userAgent)])</script>
<button id="ask" onclick="window.answer = confirm('sure?')">Ask</button>`;
const requests = [];
const server = http.createServer((request, response) => {
  requests.push([request.url, /iPhone/.test(request.headers["user-agent"])]);
  response.setHeader("content-type", "text/html");
  response.end(PAGE);
});
const READ =
  "JSON.stringify([innerWidth, navigator.maxTouchPoints, /iPhone/.test(navigator.userAgent)])";

app.whenReady().then(async () => {
  const result = {};
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const other = `http://localhost:${server.address().port}`;
    const h = createHarness({
      electron: require("electron"),
      browser: require("./browser.cjs"),
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
    });
    const manager = h.manager.real;
    const rect = { x: 0, y: 0, width: 900, height: 800 };
    const show = (tabId) =>
      manager.setViewport({ chatId: "c", tabId, rect, visible: true, still: false });
    const loaded = async (tabId) => {
      await h.until(() => {
        const state = manager.state("c", tabId);
        return state?.page === "page" && !state.loading;
      }, 8000);
      await wait(400);
    };
    const { tabId } = manager.openUrl("c", `${origin}/first`);
    await loaded(tabId);
    show(tabId);
    const contents = () => manager.viewOf(tabId).webContents;
    const page = () => contents().executeJavaScript(READ);
    // The view's box, and the size of what it draws: in screen pixels, so twice the box on a Retina screen.
    const drawn = async () => {
      let size;
      for (let n = 0; n < 12 && !size?.width; n++) {
        await contents().executeJavaScript(`document.body.style.opacity = ${n % 2 ? 1 : 0.99}`);
        size = await contents()
          .capturePage(undefined, { stayHidden: true })
          .then(
            (image) => image.getSize(),
            () => undefined,
          );
        if (!size?.width) await wait(400);
      }
      const box = manager.viewOf(tabId).getBounds();
      return { box: [box.width, box.height], drawn: size && [size.width, size.height] };
    };

    manager.setDevice("c", tabId, { id: "iphone-18-pro" });
    await wait(600);
    result.set = { page: await page(), stale: manager.state("c", tabId).reload ?? false };
    result.sizes = [await drawn()];
    // Far taller than the pane: the whole of it is in the box, on this page and on the next one.
    manager.setDevice("c", tabId, { width: 718, height: 4000 });
    await wait(600);
    result.sizes.push(await drawn());
    // The pane changes its height and back: the size is told again at a new scale, with no new page.
    for (const height of [500, 800]) {
      manager.setViewport({
        chatId: "c",
        tabId,
        rect: { ...rect, height },
        visible: true,
        still: false,
      });
      await wait(600);
      result.sizes.push(await drawn());
    }
    await contents().loadURL(`${other}/tall`);
    await wait(600);
    result.sizes.push(await drawn());
    manager.setDevice("c", tabId, { id: "iphone-18-pro" });
    await wait(600);
    await contents().loadURL(`${other}/second`);
    await wait(600);
    result.elsewhere = {
      page: await page(),
      title: contents().getTitle(),
      stale: manager.state("c", tabId).reload ?? false,
    };

    // A confirm on a phone is still JAI's card.
    contents()
      .executeJavaScript("document.getElementById('ask').click()", true)
      .catch(() => {});
    await h.until(() => h.events.some((event) => event.type === "dialog"), 4000);
    const card = h.events.find((event) => event.type === "dialog");
    result.answered = card ? manager.answerDialog("c", tabId, card.dialog.id, true, false) : false;
    await wait(300);
    result.answer = await contents().executeJavaScript("window.answer");

    // Taken off while the person points: the pointer keeps the debugger, and nothing of the phone stays.
    await manager.point("c", tabId, true);
    await wait(300);
    manager.setDevice("c", tabId, null);
    await wait(600);
    result.off = { attached: contents().debugger.isAttached(), page: await page() };
    manager.pointKey("c", tabId, "escape");
    await wait(300);
    result.after = contents().debugger.isAttached();

    // A page closed to save memory comes back as its device.
    manager.setDevice("c", tabId, { id: "iphone-18-pro" });
    await wait(600);
    const first = manager.viewOf(tabId);
    for (let n = 0; n < 8 && manager.viewOf(tabId) === first; n++) {
      const next = manager.openUrl("c", `${origin}/more${n}`).tabId;
      await loaded(next);
      show(next);
      await wait(200);
    }
    result.givenUp = manager.viewOf(tabId) === null;
    requests.length = 0;
    manager.reload("c", tabId);
    show(tabId);
    await loaded(tabId);
    result.revived = {
      title: contents().getTitle(),
      request: requests.find(([url]) => url === "/second" || url === "/more0"),
      back: manager.state("c", tabId).canGoBack,
      url: manager.state("c", tabId).url.replace(other, ""),
    };

    // A page whose process died and was loaded again.
    contents().forcefullyCrashRenderer();
    await wait(800);
    manager.reload("c", tabId);
    await loaded(tabId);
    await wait(600);
    result.crashed = await page();
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  console.log("RESULT " + JSON.stringify(result));
  server.close();
  app.quit();
});
