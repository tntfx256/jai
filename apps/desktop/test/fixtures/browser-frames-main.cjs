// Runs under the real Electron, started by browser-frames-electron.test.mjs. The agent driver acts inside frames of the page's own
// process (a same-origin frame, a srcdoc frame, a frame from another origin of the same site, a frame inside a frame) through the
// real browser manager, the real CDP session and the real accessibility tree, on pages of the local test site
// (browser-site/frames*.html). What a page holds is read by the fixture itself, from each frame, not through the driver. Frames of
// another site are browser-oopif-main.cjs. It prints one RESULT line.
//
// Never takes the keyboard or shows a window: every window is a background window (electron-background.cjs), the app is never
// activated, and a view "shown in the pane" is moved into a window that is on screen but transparent and never in front. The pages
// hold no select list, file input, date or colour input, and nothing that prints: nothing here can open a native panel.
const { app } = require("electron");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();

// JAI_ONLY=clicks,typing runs only those scenarios: for working on one.
const want = (name) => !process.env.JAI_ONLY || process.env.JAI_ONLY.split(",").includes(name);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The number of the element with this role and a name that starts with `name`, in the text of a page: inside the frame the
 * `(iframe "title")` marker names when `frame` is given (the first match after the marker).
 */
function ref(body, role, name, frame) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let text = body ?? "";
  if (frame) {
    // The marker may name where the frame is from after its name: `(iframe "Sibling" 127.0.0.1:1234)`.
    const at = text.indexOf(`(iframe "${frame}"`);
    if (at < 0) throw new Error(`no frame "${frame}" in:\n${body}`);
    text = text.slice(at);
  }
  const match = new RegExp(`(?<!\\\\)\\[(\\d+) ${role} "${escaped}`).exec(text);
  if (!match)
    throw new Error(`no ${role} "${name}"${frame ? ` in frame ${frame}` : ""} in:\n${body}`);
  return Number(match[1]);
}

let current = "";
const T0 = Date.now();
app.whenReady().then(async () => {
  const result = { readyMs: Date.now() - T0 };
  const site = await startSite();
  try {
    const h = createHarness({
      electron: require("electron"),
      site,
      browser: require("./browser.cjs"),
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
    });
    const open = async (tab, page, origin = site.origin) => {
      current = page;
      return tab.call().open({ url: `${origin}/${page}` });
    };
    const inputSince = (index) =>
      h.commands.slice(index).filter((c) => c.method.startsWith("Input.")).length;
    /** The page's own document: read by the fixture itself. */
    const pageValue = (tab, expression) => tab.port.contents().executeJavaScript(expression);
    /** A frame of the page by its name attribute (any depth), and what its document says. */
    const frameOf = (tab, name) => {
      const frame = tab.port.contents().mainFrame.framesInSubtree.find((f) => f.name === name);
      if (!frame) throw new Error(`no frame ${name}`);
      return frame;
    };
    const inFrame = (tab, name, expression) => frameOf(tab, name).executeJavaScript(expression);
    /** What a child page logged, and its field's text. */
    const childState = (tab, name) =>
      inFrame(
        tab,
        name,
        `JSON.stringify({ log: document.getElementById("log")?.textContent ?? null, input: document.getElementById("ci")?.value ?? null, password: document.getElementById("cp")?.value ?? null, box: document.getElementById("box")?.scrollTop ?? null, host: location.host })`,
      ).then(JSON.parse);
    const parentState = (tab) =>
      pageValue(
        tab,
        `JSON.stringify({ log: document.getElementById("pl")?.textContent ?? null, input: document.getElementById("pi")?.value ?? null, scrollY, active: document.activeElement?.id ?? null })`,
      ).then(JSON.parse);

    // 1. Clicks: an element in a same-origin frame, a srcdoc frame and a frame from another origin of the same site lands in that
    // frame and logs there, and nothing reaches the page around it. Then a click on the page's own button (still the page's).
    if (want("clicks")) {
      const tab = h.fresh();
      const page = await open(tab, "frames.html");
      const r = { open: page.status, body: page.body };
      const before = h.commands.length;
      r.same = await tab
        .call()
        .click({ n: ref(page.body, "button", "Child button", "Same origin") });
      r.sameState = await childState(tab, "same");
      r.siblingBefore = await childState(tab, "sibling");
      r.sibling = await tab
        .call()
        .click({ n: ref(page.body, "button", "Child button", "Sibling") });
      r.siblingState = await childState(tab, "sibling");
      // A custom element whose inside is in its shadow tree: the element on top of the click is inside the shadow tree.
      r.card = await tab
        .call()
        .click({ n: ref(page.body, "button", "Card button", "Same origin") });
      r.cardState = await childState(tab, "same");
      r.srcdoc = await tab.call().click({ n: ref(page.body, "button", "Srcdoc button", "Srcdoc") });
      r.srcdocLog = await inFrame(tab, "srcdoc", "document.getElementById('o').textContent");
      r.sameAfter = await childState(tab, "same");
      r.parent = await parentState(tab);
      r.own = await tab.call().click({ n: ref(page.body, "button", "Parent button") });
      r.ownState = await parentState(tab);
      r.clickCommands = h.commands
        .slice(before)
        .filter((c) => c.method === "Input.dispatchMouseEvent")
        .map((c) => [c.params.type, c.sessionId ?? null]);
      tab.release();
      result.clicks = r;
    }

    // 2. Typing: text lands in the field the agent named, in the frame that holds it, and not in the field of the page around it,
    // whichever of them had the focus before. The password field of a frame is refused.
    if (want("typing")) {
      const tab = h.fresh();
      const page = await open(tab, "frames.html");
      const r = {};
      const parentField = ref(page.body, "textbox", "Parent field");
      const sameField = ref(page.body, "textbox", "Child input", "Same origin");
      const siblingField = ref(page.body, "textbox", "Child input", "Sibling");
      const srcdocField = ref(page.body, "textbox", "Srcdoc input", "Srcdoc");
      // The page's own field has the focus first: text meant for the frame must not go there.
      r.parentFirst = await tab.call().type({ n: parentField, text: "parent text" });
      r.afterParentFirst = await parentState(tab);
      r.same = await tab.call().type({ n: sameField, text: "frame text" });
      r.afterSame = { parent: await parentState(tab), same: await childState(tab, "same") };
      // The frame has the focus now; the page's field is typed into again, and the frame's text stays.
      r.parentAgain = await tab.call().type({ n: parentField, text: "parent again" });
      r.afterParentAgain = { parent: await parentState(tab), same: await childState(tab, "same") };
      r.sibling = await tab.call().type({ n: siblingField, text: "from the sibling" });
      r.afterSibling = {
        parent: await parentState(tab),
        same: await childState(tab, "same"),
        sibling: await childState(tab, "sibling"),
      };
      r.srcdoc = await tab.call().type({ n: srcdocField, text: "from srcdoc" });
      r.srcdocLog = await inFrame(tab, "srcdoc", "document.getElementById('o').textContent");
      r.afterSrcdoc = { parent: await parentState(tab), same: await childState(tab, "same") };
      // A password field in a frame: refused, and nothing is sent to it.
      const before = h.commands.length;
      r.password = await tab.call().type({
        n: ref(page.body, "textbox", "Child password", "Same origin"),
        text: "hunter2",
      });
      r.passwordState = await childState(tab, "same");
      r.passwordInput = inputSince(before);
      // Enter after typing goes to the field of the frame that has the focus (a keydown handler there logs it).
      r.submit = await tab.call().type({ n: sameField, text: "go", submit: true });
      r.afterSubmit = await childState(tab, "same");
      // fill: a field of the frame and one of the page in one call.
      r.fill = await tab.call().fill({
        fields: [
          { n: sameField, text: "filled in frame" },
          { n: parentField, text: "filled in page" },
        ],
      });
      r.afterFill = { parent: await parentState(tab), same: await childState(tab, "same") };
      tab.release();
      result.typing = r;
    }

    // 2b. A page that takes the focus back from the frame's field: the frame's own document says its field is the active element, the
    // page's focus is on the page's field, and text meant for the frame must not go into the page's field.
    if (want("steal")) {
      const tab = h.fresh();
      const page = await open(tab, "frames-steal.html");
      const r = {};
      r.before = await parentState(tab);
      const before = h.commands.length;
      r.type = await tab.call().type({
        n: ref(page.body, "textbox", "Child input", "Same origin"),
        text: "meant for the frame",
      });
      r.insertText = h.commands.slice(before).filter((c) => c.method === "Input.insertText").length;
      r.parent = await parentState(tab);
      r.frame = await childState(tab, "same");
      tab.release();
      // The page takes the focus as the text arrives: the text is in the frame's field, and the call says the focus moved.
      const late = h.fresh();
      const later = await open(late, "frames-steal.html#after");
      r.afterType = await late.call().type({
        n: ref(later.body, "textbox", "Child input", "Same origin"),
        text: "meant for the frame",
      });
      r.afterParent = await parentState(late);
      r.afterFrame = await childState(late, "same");
      late.release();
      result.steal = r;
    }

    // 3. A frame inside a frame: both levels are acted on, the click lands in the innermost frame.
    if (want("nested")) {
      const tab = h.fresh();
      const page = await open(tab, "frames-nested.html");
      const r = { body: page.body };
      r.inner = await tab.call().click({ n: ref(page.body, "button", "Child button", "Inner") });
      r.innerState = await childState(tab, "inner");
      r.mid = await tab.call().click({ n: ref(page.body, "button", "Mid button", "Mid") });
      r.midLog = await inFrame(tab, "mid", "document.getElementById('ml').textContent");
      r.typed = await tab.call().type({
        n: ref(page.body, "textbox", "Child input", "Inner"),
        text: "deep text",
      });
      r.innerAfter = await childState(tab, "inner");
      tab.release();
      result.nested = r;
    }

    // 4. A low element in a tall frame, low in the page: the page and the frame are scrolled by the browser, and the click lands.
    if (want("tall")) {
      const tab = h.fresh();
      const page = await open(tab, "frames-tall.html");
      const r = { body: page.body };
      r.before = { parent: await parentState(tab), tall: await inFrame(tab, "tall", "scrollY") };
      r.click = await tab.call().click({ n: ref(page.body, "button", "Low button", "Tall") });
      r.after = { parent: await parentState(tab), tall: await inFrame(tab, "tall", "scrollY") };
      r.log = await inFrame(tab, "tall", "document.getElementById('log').textContent");
      r.typed = await tab.call().type({
        n: ref(page.body, "textbox", "Low input", "Tall"),
        text: "low text",
      });
      r.typedLog = await inFrame(tab, "tall", "document.getElementById('log').textContent");
      tab.release();
      result.tall = r;
    }

    // 5. Covered: the page's banner is over the frame; a click on the frame's button is refused and sends no input.
    if (want("covered")) {
      const tab = h.fresh();
      const page = await open(tab, "frames-covered.html");
      const before = h.commands.length;
      const r = { body: page.body };
      r.click = await tab.call().click({ n: ref(page.body, "button", "Child button", "Held") });
      r.input = inputSince(before);
      r.state = await childState(tab, "held");
      tab.release();
      result.covered = r;
    }

    // 6. A frame that is scaled or rotated is refused, and a plain one on the same page is clicked.
    if (want("transformed")) {
      const tab = h.fresh();
      const page = await open(tab, "frames-transformed.html");
      const r = { body: page.body };
      const before = h.commands.length;
      r.scaled = await tab.call().click({ n: ref(page.body, "button", "Child button", "Scaled") });
      r.turned = await tab.call().click({ n: ref(page.body, "button", "Child button", "Turned") });
      r.refusedInput = inputSince(before);
      r.plain = await tab.call().click({ n: ref(page.body, "button", "Child button", "Plain") });
      r.plainState = await childState(tab, "plain");
      r.scaledState = await childState(tab, "scaled");
      tab.release();
      result.transformed = r;
    }

    // 7. The page laid out in a pane of half its size: a click and typing in a frame far from the origin land where they were meant.
    if (want("scaled")) {
      const tab = h.fresh();
      const page = await open(tab, "frames.html");
      const r = {};
      await h.moveIntoPane(tab, { x: 600, y: 60, width: 640, height: 400 });
      const before = h.commands.length;
      r.click = await tab.call().click({ n: ref(page.body, "button", "Child button", "Sibling") });
      r.sibling = await childState(tab, "sibling");
      r.same = await tab
        .call()
        .click({ n: ref(page.body, "button", "Child button", "Same origin") });
      r.sameState = await childState(tab, "same");
      r.typed = await tab.call().type({
        n: ref(page.body, "textbox", "Child input", "Sibling"),
        text: "scaled text",
      });
      r.siblingTyped = await childState(tab, "sibling");
      r.parent = await parentState(tab);
      r.mouse = h.commands
        .slice(before)
        .filter((c) => c.method === "Input.dispatchMouseEvent")
        .map((c) => [c.params.type, Math.round(c.params.x), Math.round(c.params.y)]);
      r.layout = h.commands
        .filter((c) => c.method === "Emulation.setDeviceMetricsOverride")
        .map((c) => [c.params.width, c.params.height, c.params.scale])
        .at(-1);
      // A page that is scrolled as well: the tall frame's low button, in the narrow pane.
      const tall = await open(tab, "frames-tall.html");
      r.tallClick = await tab.call().click({ n: ref(tall.body, "button", "Low button", "Tall") });
      r.tallLog = await inFrame(tab, "tall", "document.getElementById('log').textContent");
      r.tallScroll = await pageValue(tab, "scrollY");
      await h.moveOutOfPane();
      tab.release();
      result.scaled = r;
    }

    // 8. A frame that navigates or is removed: the refs of its old document are gone, and the page around it is not.
    if (want("gone")) {
      const tab = h.fresh();
      const page = await open(tab, "frames.html");
      const r = {};
      const sameButton = ref(page.body, "button", "Child button", "Same origin");
      const sameField = ref(page.body, "textbox", "Child input", "Same origin");
      const srcdocButton = ref(page.body, "button", "Srcdoc button", "Srcdoc");
      const siblingButton = ref(page.body, "button", "Child button", "Sibling");
      await inFrame(tab, "same", "location.href = '/blank.html'; 0");
      await wait(800);
      const before = h.commands.length;
      r.navigatedClick = await tab.call().click({ n: sameButton });
      r.navigatedType = await tab.call().type({ n: sameField, text: "x" });
      r.navigatedInput = inputSince(before);
      await pageValue(tab, "document.getElementById('srcdoc').remove(); 0");
      await wait(300);
      r.removedClick = await tab.call().click({ n: srcdocButton });
      // The other frame and the page are still there.
      r.siblingClick = await tab.call().click({ n: siblingButton });
      r.siblingState = await childState(tab, "sibling");
      tab.release();
      result.gone = r;
    }

    // 9. press with an element number in a frame scrolls the box of the frame, with no input event, and not the page.
    if (want("press")) {
      const tab = h.fresh();
      const page = await open(tab, "frames.html");
      const r = {};
      const row = ref(page.body, "button", "Row 1", "Same origin");
      const before = h.commands.length;
      const start = await parentState(tab);
      r.down = await tab.call().press({ key: "PageDown", n: row });
      r.state = await childState(tab, "same");
      r.page = await parentState(tab);
      r.pageStart = start.scrollY;
      r.end = await tab.call().press({ key: "End", n: row });
      r.endState = await childState(tab, "same");
      r.input = inputSince(before);
      tab.release();
      result.press = r;
    }

    result.scenariosMs = Date.now() - T0 - result.readyMs;
    result.commandsTotal = h.commands.length;
    result.runtimeEnable = h.commands.some((c) => c.method === "Runtime.enable");
    result.nativeDialogs = h.nativeDialogs.length;
  } catch (error) {
    result.error = `while on ${current}: ` + String((error && error.stack) || error);
  }
  site.close();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
