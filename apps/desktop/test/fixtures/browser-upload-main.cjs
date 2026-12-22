// Runs under the real Electron, started by browser-upload-electron.test.mjs: an agent's upload through the real manager, driver and
// debugger on a page of the local test site (upload.html): a file field, one behind a button (hidden, late, made by script and in no
// document), one of a label, one in a frame of the same process and in a frame of another site, and what is refused. No native panel may
// open: every chooser is intercepted, and electron-background.cjs ends the run if anything calls a real `dialog`. Prints one RESULT line.
// Never takes the keyboard or shows a window.
const { app } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

app.whenReady().then(async () => {
  const result = {};
  const site = await startSite();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "jai-upload-"));
  try {
    const file = (name) => {
      const at = path.join(folder, name);
      fs.writeFileSync(at, name);
      return at;
    };
    const hello = file("hello.txt");
    const photo = file("photo.png");
    const sheets = [];
    const h = createHarness({
      electron: require("electron"),
      site,
      browser: require("./browser.cjs"),
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
      managerOptions: { chooseFiles: async (request) => (sheets.push(request), null) },
    });
    const tab = h.fresh();
    const contents = () => tab.port.contents();
    const log = () => contents().executeJavaScript("window.log.splice(0)");
    let body;
    const open = async () => {
      await tab.call().open({ url: `${site.origin}/upload.html` });
      await wait(600);
      body = (await tab.call().read({})).body;
    };
    const n = (name) => {
      const match = new RegExp(`(?<!\\\\)\\[(\\d+) [a-z]+ "${name}`).exec(body);
      // What the steps before answered, and how long each took, says why something is not on the page.
      const before = Object.entries(result)
        .filter(([, step]) => step && step.outcome)
        .map(([key, step]) => `${key} ${step.ms} ms: ${String(step.outcome).split("\n")[0]}`);
      if (!match)
        throw new Error(
          `no ${name} in:\n${body}\nafter:\n${before.join("\n")}\nmoves:\n${(globalThis.__moves ?? []).join("\n")}`,
        );
      return Number(match[1]);
    };
    const upload = async (name, ...files) => {
      const started = Date.now();
      const send = () => tab.call().upload({ n: n(name), files });
      let answer = await send();
      // The browser can send the first move by where things were before a scroll. The driver then refuses, with no press sent, and says to
      // read the page and try again (seen on the hosted runner). An agent does that once, and so does this test.
      if (/did not confirm that its pointer reached/.test(answer.outcome)) {
        await wait(300);
        answer = await send();
      }
      return {
        outcome: answer.outcome,
        isError: answer.isError ?? false,
        ms: Date.now() - started,
        log: await log(),
      };
    };
    await open();
    result.body = body;
    result.single = await upload("One file", hello);
    result.again = await upload("One file", photo);
    result.several = await upload("Some files", hello, photo);
    result.tooMany = await upload("One file", hello, photo);
    result.folder = await upload("A folder", hello);
    result.off = await upload("Off", hello);
    result.clears = await upload("Clears", hello);
    result.hidden = await upload("Attach hidden", hello);
    result.late = await upload("Attach late", photo);
    result.made = await upload("Attach made", hello, photo);
    result.label = await upload("Attach label", hello);
    result.hiddenTooMany = await upload("Attach hidden", hello, photo);
    result.two = await upload("Two fields", hello);
    result.menu = await upload("Open menu", hello);
    body = (await tab.call().read({})).body;
    result.item = await upload("From this Mac", hello);
    result.picker = await upload("Attach picker", hello);
    result.through = await upload("Attach through a frame", hello);
    result.sameFrame = await upload("Same frame", hello);
    result.sameFrame.files = await contents().executeJavaScript(
      `Array.from(document.getElementById("same").contentDocument.querySelector("input").files, (f) => f.name)`,
    );
    const child = () =>
      contents().mainFrame.framesInSubtree.find((f) => f.url.includes("chooser-child"));
    result.cross = await upload("Frame file", hello);
    result.cross.frame = await child().executeJavaScript("window.log.splice(0)");
    result.crossButton = await upload("Choose in the frame", photo);
    result.crossButton.frame = await child().executeJavaScript("window.log.splice(0)");
    result.under = await upload("Attach under", hello);
    const beforeVictim = h.commands.length;
    result.victim = await upload("Victim", hello);
    result.victim.presses = h.commands
      .slice(beforeVictim)
      .filter(
        ({ method, params }) =>
          method === "Input.dispatchMouseEvent" && params.type === "mousePressed",
      ).length;
    // The person presses another button while an upload waits: what it asks for is not given the agent's file.
    const waiting = upload("Open menu", hello);
    await wait(900);
    for (const type of ["mouseDown", "mouseUp"])
      contents().sendInputEvent({ type, x: 675, y: 100, button: "left", clickCount: 1 });
    result.pressed = await waiting;
    result.held = await tab.call().read({});
    result.held = result.held.outcome;
    // A plain click still finds no chooser to use, and says what to do.
    result.click = (await tab.call().click({ n: n("Attach hidden") })).outcome;
    result.clickField = (await tab.call().click({ n: n("One file") })).outcome;
    // A click that leaves the page gives the next one nothing.
    const before = h.commands.filter((c) => c.method === "DOM.setFileInputFiles").length;
    result.leave = (await tab.call().upload({ n: n("Leave"), files: [hello] })).outcome;
    await open();
    result.chooseLeave = (
      await tab.call().upload({ n: n("Attach and leave"), files: [hello] })
    ).outcome;
    result.leaveSet =
      h.commands.filter((c) => c.method === "DOM.setFileInputFiles").length - before;
    result.off2 = h.commands
      .filter((c) => c.method === "Page.setInterceptFileChooserDialog")
      .every((c) => c.params.enabled === true);
    result.sheets = sheets.length;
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
