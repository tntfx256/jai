// Runs under the real Electron, started by browser-chooser-frames-electron.test.mjs. What becomes of the person's chooser when the frame it
// came from changes while their sheet is open, against real pages of the local test site and the real DevTools debugger: the frame goes to
// a page of a third site whose every node is a file input (a node number is only a counter of one process's nodes, so the number that named
// the input in the frame before names an input in the page that took its place), the frame is removed, the frame's process is killed. In
// none of them may the file arrive anywhere, a path may be sent, or a later chooser be held back. It prints one RESULT line.
//
// No native panel can open from here: the debugger of the tab keeps intercepting every chooser, the sheet is a stand-in that waits while
// the fixture changes the frame and then answers with a file of the fixture's own, and electron-background.cjs ends the run if anything
// calls a real `dialog`. Never takes the keyboard or shows a window.
const { app } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FULL = { x: 0, y: 0, width: 1280, height: 800 };

app.whenReady().then(async () => {
  const result = {};
  const site = await startSite();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "jai-chooser-"));
  try {
    const file = path.join(folder, "secret.txt");
    fs.writeFileSync(file, "SECRET");
    const third = `http://other.localhost:${new URL(site.origin).port}`;
    const skew = { ms: 0 };
    const sheets = [];
    let during = async () => {};
    const h = createHarness({
      electron: require("electron"),
      site,
      browser: require("./browser.cjs"),
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
      managerOptions: {
        now: () => Date.now() + skew.ms,
        keyboard: { held: () => false, give() {}, active: () => true },
        chooseFiles: async (request) => {
          sheets.push(request);
          await during();
          return [file];
        },
      },
    });
    const open = async () => {
      const tab = h.fresh();
      await tab.call().open({ url: `${site.origin}/chooser.html` });
      h.manager.setViewport({
        chatId: tab.chat,
        owner: "agent",
        rect: FULL,
        radius: 0,
        visible: true,
        still: false,
      });
      await wait(900);
      skew.ms += 6_000;
      return tab;
    };
    const frameOf = (tab) =>
      tab.port.contents().mainFrame.framesInSubtree.find((f) => f.url.includes("/chooser-child"));
    /** The person presses in the page's debugger (which routes a press to a frame of another site; see browser-chooser-main.cjs). */
    const press = async (tab, x, y) => {
      // The two events go out one after the other without waiting for the page to answer the first, as a person's do.
      for (const type of ["mousePressed", "mouseReleased"]) {
        tab.port
          .contents()
          .debugger.sendCommand("Input.dispatchMouseEvent", {
            type,
            x,
            y,
            button: "left",
            clickCount: 1,
          })
          .catch(() => {});
        await wait(20);
      }
    };
    const pageLog = (tab) => tab.port.contents().executeJavaScript("window.log.splice(0)");
    const setsSince = (from) =>
      h.commands.slice(from).filter((c) => c.method === "DOM.setFileInputFiles").length;
    const FRAME_BUTTON = [130, 328];
    const FRAME_VANISH = [130, 378];
    const FRAME_AT_ONCE = [130, 428];

    // 1. The frame goes to a page of a third site while the sheet is open: nothing is sent, nothing arrives.
    {
      const tab = await open();
      const from = h.commands.length;
      during = async () => {
        await wait(300);
        await tab.port
          .contents()
          .executeJavaScript(
            `document.getElementById("cross").src = ${JSON.stringify(third + "/chooser-trap.html")}; 0`,
          );
        for (let i = 0; i < 50; i++) {
          if (
            tab.port
              .contents()
              .mainFrame.framesInSubtree.some((f) => f.url.includes("chooser-trap"))
          )
            break;
          await wait(100);
        }
        await wait(900);
      };
      await press(tab, ...FRAME_BUTTON);
      await wait(2_500);
      during = async () => {};
      result.moved = {
        sheets: sheets.length,
        frames: tab.port.contents().mainFrame.framesInSubtree.map((f) => f.url),
        sets: setsSince(from),
        log: await pageLog(tab),
      };
      tab.release();
    }

    // 2. The frame is removed while the sheet is open, and in another run its process is killed: a later chooser of the person's still opens.
    for (const how of ["removed", "killed", "removedAtOnce", "removedAsItCloses"]) {
      const tab = await open();
      const before = sheets.length;
      const from = h.commands.length;
      during = async () => {
        // The frame is taken out of the page the moment the sheet answers: what is asked of it next is asked of a frame on its way out.
        if (how === "removedAsItCloses")
          return void (await tab.port
            .contents()
            .executeJavaScript('document.getElementById("cross").remove(); 0'));
        if (how === "killed") {
          const frame = frameOf(tab);
          try {
            process.kill(frame.osProcessId, "SIGKILL");
          } catch {}
        }
        await wait(1_400);
      };
      await press(
        tab,
        ...(how === "removed"
          ? FRAME_VANISH
          : how === "removedAtOnce"
            ? FRAME_AT_ONCE
            : FRAME_BUTTON),
      );
      await wait(2_500);
      during = async () => {};
      const first = sheets.length - before;
      const setsFirst = setsSince(from);
      skew.ms += 6_000;
      const t0 = Date.now();
      const one = await tab.port
        .contents()
        .executeJavaScript(
          `(() => { const r = document.getElementById("one").getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`,
        );
      await pageLog(tab);
      await press(tab, ...one);
      await wait(900);
      result[how] = {
        first,
        setsFirst,
        later: sheets.length - before - first,
        laterMs: Date.now() - t0,
        log: await pageLog(tab),
      };
      tab.release();
    }
    result.interceptionOff = h.commands.filter(
      (c) => c.method === "Page.setInterceptFileChooserDialog" && c.params?.enabled !== true,
    ).length;
    result.nativeDialogs = h.nativeDialogs.length;
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  fs.rmSync(folder, { recursive: true, force: true });
  site.close();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(result.error ? 1 : 0);
});
