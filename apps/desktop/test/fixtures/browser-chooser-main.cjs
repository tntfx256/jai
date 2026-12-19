// Runs under the real Electron, started by browser-chooser-electron.test.mjs. The person's file chooser in an agent's tab, through the real
// browser manager, the real driver and the real DevTools debugger on pages of the local test site: a press of the person's (sent with
// `webContents.sendInputEvent`, which is not the manager's debugger) in a page the agent works in opens the sheet and puts the files in
// the input, in the page and in a frame of another site (a process of its own); the agent's own click, a press while a call runs, a press
// while the agent's last click may still activate the page, a chooser the page asks for on its own more than a second after the press, a
// folder input, are refused as before and the agent hears of each. It prints one RESULT line.
//
// No native panel can open from here, and none is allowed to: the debugger of the tab keeps intercepting every chooser (every
// `Page.setInterceptFileChooserDialog` the run sent is read back and says `enabled: true`), the sheet is a stand-in that records what it
// was asked and answers with a file of the fixture's own, and electron-background.cjs ends the run if anything calls a real `dialog`. A
// panel that Chromium opens from its own C++ is not covered by that guard, which is why interception is never switched off. Never takes
// the keyboard or shows a window: every window is a background window, the app is never activated, and the view "in the pane" is in a
// window that is on screen but transparent and never in front.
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

/** The number of the element with this role and a name that starts with `name`, in the text of a page. */
function ref(body, role, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?<!\\\\)\\[(\\d+) ${role} "${escaped}`).exec(body ?? "");
  if (!match) throw new Error(`no ${role} "${name}" in:\n${body}`);
  return Number(match[1]);
}

app.whenReady().then(async () => {
  const result = {};
  const site = await startSite();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "jai-chooser-"));
  try {
    const files = {};
    for (const name of ["hello.txt", "photo.png", "form.pdf"]) {
      files[name] = path.join(folder, name);
      fs.writeFileSync(files[name], name);
    }
    // The manager's clock runs ahead by `skew`: the agent's last input is 5.5 s old without the run waiting for it.
    const skew = { ms: 0 };
    const sheets = [];
    let answer = () => [files["hello.txt"]];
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
          return answer(request);
        },
      },
    });
    const tab = h.fresh();
    const contents = () => tab.port.contents();
    const open = async (page) => {
      const opened = await tab.call().open({ url: `${site.origin}/${page}` });
      h.manager.setViewport({
        chatId: tab.chat,
        owner: "agent",
        rect: FULL,
        radius: 0,
        visible: true,
        still: false,
      });
      await wait(700);
      return opened;
    };
    const centre = (id) =>
      contents().executeJavaScript(
        `(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`,
      );
    /** The person presses and lets go at a point of the page: input that is not the manager's own debugger's. */
    const person = async ([x, y]) => {
      contents().sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      await wait(25);
      contents().sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
      await wait(450);
    };
    const pageLog = () => contents().executeJavaScript("window.log.splice(0)");
    const frameLog = () =>
      contents()
        .mainFrame.framesInSubtree.find((f) => f.url.includes("chooser-child"))
        .executeJavaScript("window.log.splice(0)");
    const heard = (outcome) => /file chooser was requested and not opened/.test(String(outcome));

    // 1. The agent's own click on a button that opens a chooser: the debugger refuses it and says so; no sheet.
    const first = await open("chooser.html");
    const read = await tab.call().read({});
    const body = read.body ?? first.body;
    const click = await tab.call().click({ n: ref(body, "button", "Choose one") });
    result.agentClick = {
      outcome: click.outcome,
      heard: heard(click.outcome),
      sheets: sheets.length,
      log: await pageLog(),
    };

    // 2. The person presses the same button at once: the agent's click may still be activating the page, so it is refused too.
    const notices = () =>
      h.events.filter((e) => e.type === "notice" && e.kind === "busy").map((e) => e.text);
    await person(await centre("one"));
    const early = await tab.call().read({});
    result.earlyPress = {
      sheets: sheets.length,
      heard: heard(early.outcome),
      log: await pageLog(),
      // The pane is told an agent is at work; the agent's own note for the same chooser would be false: it is not given one.
      notices: notices(),
    };

    // 3. The agent's last input is 5.5 s old: the person's press opens the sheet, and the file goes into the input.
    skew.ms += 6_000;
    await person(await centre("one"));
    result.person = { sheets: sheets.slice(), log: await pageLog() };
    const after = await tab.call().read({});
    result.person.heardByAgent = heard(after.outcome);

    // 4. An input that takes several files and says what it accepts.
    answer = () => [files["photo.png"], files["form.pdf"]];
    await person(await centre("many"));
    result.several = { sheets: sheets.slice(1), log: await pageLog() };
    answer = () => [files["hello.txt"]];

    // 5. A folder input stays refused (nothing opens), and the agent hears of it.
    const before5 = sheets.length;
    await person(await centre("dir"));
    const folderRead = await tab.call().read({});
    result.folder = {
      sheets: sheets.length - before5,
      heard: heard(folderRead.outcome),
      log: await pageLog(),
    };

    // 6. A chooser of the page's own, a second and a half after a press: not the person's.
    const before6 = sheets.length;
    skew.ms += 6_000;
    await person(await centre("later"));
    await wait(1_400);
    const laterRead = await tab.call().read({});
    result.later = {
      sheets: sheets.length - before6,
      heard: heard(laterRead.outcome),
      log: await pageLog(),
    };

    // 7. A frame of another site, a process of its own: its input answers on its own session.
    skew.ms += 6_000;
    const [fx, fy] = await contents().executeJavaScript(
      `(() => { const r = document.getElementById("cross").getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y)]; })()`,
    );
    const before7 = sheets.length;
    const commands7 = h.commands.length;
    // Not `sendInputEvent`: in a window nothing is drawn in, the page's own routing finds no frame of another process under a point
    // (measured: the press went to the page around it). The page's debugger routes it to the frame, as the person-fixture's control does;
    // it is not the manager's wrapper, so the manager sees it as it sees any press it did not send.
    for (const type of ["mousePressed", "mouseReleased"])
      await contents().debugger.sendCommand("Input.dispatchMouseEvent", {
        type,
        x: fx + 110,
        y: fy + 28,
        button: "left",
        clickCount: 1,
      });
    await wait(450);
    result.frame = {
      sheets: sheets.slice(before7),
      log: await frameLog().catch((error) => String(error.message)),
      frames: contents().mainFrame.framesInSubtree.map((f) => f.url),
      commands: h.commands.slice(commands7).map((c) => [c.method, c.sessionId ?? ""]),
    };

    // 8. A call is running (a navigation that takes a while): the page's chooser is the agent's, whoever pressed.
    skew.ms += 6_000;
    const before8 = sheets.length;
    const point = await centre("one");
    const running = tab.call().open({ url: `${site.origin}/slow?ms=2500` });
    await wait(400);
    await person(point);
    result.whileCalling = { sheets: sheets.length - before8, notices: notices().length };
    await running;
    await open("chooser.html");
    skew.ms += 6_000;
    await person(await centre("one"));
    result.afterCalling = { sheets: sheets.length - before8, log: await pageLog() };

    // The debugger kept intercepting: every command that said so said `enabled: true`, on the page's session and on the frame's.
    const intercepts = h.commands.filter((c) => c.method === "Page.setInterceptFileChooserDialog");
    result.interception = {
      count: intercepts.length,
      sessions: new Set(intercepts.map((c) => c.sessionId ?? "")).size,
      off: intercepts.filter((c) => c.params?.enabled !== true).length,
    };
    result.filled = h.commands
      .filter((c) => c.method === "DOM.setFileInputFiles")
      .map((c) => [c.params.files.map((f) => path.basename(f)), c.sessionId ? "frame" : "page"]);
    result.nativeDialogs = h.nativeDialogs.length;
    tab.release();
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  fs.rmSync(folder, { recursive: true, force: true });
  site.close();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(result.error ? 1 : 0);
});
