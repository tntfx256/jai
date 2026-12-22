// Runs under the real Electron, started by browser-oopif-electron.test.mjs. The agent driver acts inside frames from another site (each
// in a process, and so a session, of its own): a frame of localhost on a page of 127.0.0.1, a frame inside it from its own origin, and
// a frame of another.localhost inside that, through the real browser manager, the real CDP session and the real accessibility tree, on
// the pages of the local test site (browser-site/oopif*.html). What a page holds is read by the fixture itself, from each frame, and
// what a frame told its own server is read from the server (`site.logs`: the host it came from and what it said). It prints one RESULT
// line.
//
// Never takes the keyboard or shows a window: every window is a background window (electron-background.cjs), the app is never
// activated, and a view "shown in the pane" is moved into a window that is on screen but transparent and never in front. The pages
// hold no select list, file input, date or colour input, and nothing that prints: nothing here can open a native panel.
const { app } = require("electron");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();

// JAI_ONLY=clicks,typing runs only those scenarios: for working on one.
const want = (name) => !process.env.JAI_ONLY || process.env.JAI_ONLY.split(",").includes(name);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The number of the element with this role and a name that starts with `name`, in the text of a page: after the
 * `(iframe "title"` marker that names the frame, when `frame` is given (the first match after it).
 */
function ref(body, role, name, frame) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let text = body ?? "";
  if (frame) {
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
    const insertSince = (index) =>
      h.commands.slice(index).filter((c) => c.method === "Input.insertText").length;
    /** The page's own document: read by the fixture itself. */
    const pageValue = (tab, expression) => tab.port.contents().executeJavaScript(expression);
    /** A frame of the page by its name attribute (any depth, any process), and what its document says. */
    const frameOf = (tab, name) => {
      const frame = tab.port.contents().mainFrame.framesInSubtree.find((f) => f.name === name);
      if (!frame) throw new Error(`no frame ${name}`);
      return frame;
    };
    const inFrame = (tab, name, expression) => frameOf(tab, name).executeJavaScript(expression);
    const REPLACED = "function print() {}";
    /** The state of `print` at the first script of every kind of frame of browser-site/print-frames.html: read, never called. */
    const readKinds = async () => {
      const tab = h.fresh();
      const page = await open(tab, "print-frames.html");
      await wait(900);
      const frames = {};
      for (const f of tab.port.contents().mainFrame.framesInSubtree)
        frames[f.name || "(top)"] = await f
          .executeJavaScript(
            `JSON.stringify({ first: window.__first ?? null, madeIn: window.__madeIn ?? null, kinds: window.__kinds ?? null })`,
          )
          .then(JSON.parse);
      tab.release();
      return { status: page.status, frames };
    };
    /** Why a page that calls print() must not be opened: the first kind of frame that did not have the replacement, or null. */
    const printNotReplaced = (seen) => {
      if (!String(seen?.status).startsWith("loaded · "))
        return `the check page did not load: ${seen?.status}`;
      const frames = seen.frames ?? {};
      const names = [
        "(top)",
        "srcdoc",
        "data",
        "same",
        "cross",
        "sandboxed",
        "nested",
        "later",
        "hop",
        "deep",
      ];
      for (const name of names)
        if (frames[name]?.first !== REPLACED)
          return `frame ${name} had ${JSON.stringify(frames[name]?.first)} at its first script`;
      for (const name of ["made", "blank"])
        if (frames["(top)"].kinds?.[name] !== REPLACED)
          return `the ${name} frame had ${JSON.stringify(frames["(top)"].kinds?.[name])}`;
      for (const name of ["same", "cross", "nested", "later", "hop", "deep"])
        if (frames[name].madeIn !== REPLACED)
          return `a frame made in ${name} had ${JSON.stringify(frames[name].madeIn)}`;
      return null;
    };
    /** What a child page logged, and its field's text. */
    const childState = (tab, name) =>
      inFrame(
        tab,
        name,
        `JSON.stringify({ log: document.getElementById("log")?.textContent ?? null, input: document.getElementById("ci")?.value ?? null, password: document.getElementById("cp")?.value ?? null, box: document.getElementById("box")?.scrollTop ?? null, scrollY, host: location.host, active: document.activeElement?.id ?? null })`,
      ).then(JSON.parse);
    const parentState = (tab) =>
      pageValue(
        tab,
        `JSON.stringify({ log: document.getElementById("pl")?.textContent ?? null, input: document.getElementById("pi")?.value ?? null, scrollY, active: document.activeElement?.id ?? null })`,
      ).then(JSON.parse);
    /** What the pages told their own servers since `index`. */
    const logsSince = (index) => site.logs.slice(index).map((l) => [l.host.split(":")[0], l.text]);

    // The browser can send the first move by where things were before a scroll. The driver then refuses, with no press sent, and says to
    // read the page and try again (seen on the hosted runner). An agent does that once, and so does this test.
    const again = async (act) => {
      const first = await act();
      if (!/did not confirm that its pointer reached/.test(first.outcome)) return first;
      await wait(300);
      return act();
    };
    /** A tab whose clicks and typing are tried again as an agent would. `wrongRoute` takes a plain one: the refusal is what it tests. */
    const asAgent = () => {
      const tab = h.fresh();
      const call = tab.call;
      tab.call = (...args) => {
        const driver = call(...args);
        return {
          ...driver,
          click: (request) => again(() => driver.click(request)),
          type: (request) => again(() => driver.type(request)),
        };
      };
      return tab;
    };

    // 1. Clicks: an element in a frame from another site lands in that frame and is told to its own server; the content box of a frame
    // with a border and padding is where the point is measured from; nothing reaches the page around it. Then the page's own button.
    if (want("clicks")) {
      const tab = asAgent();
      const page = await open(tab, "oopif.html");
      const r = { body: page.body, status: page.status };
      const before = h.commands.length;
      const logs = site.logs.length;
      r.pay = await tab.call().click({ n: ref(page.body, "button", "Child button", "Pay") });
      r.payState = await childState(tab, "cross");
      r.payLogs = logsSince(logs);
      r.borderedBefore = await childState(tab, "bordered");
      r.bordered = await tab
        .call()
        .click({ n: ref(page.body, "button", "Child button", "Bordered") });
      r.borderedState = await childState(tab, "bordered");
      r.payAfter = await childState(tab, "cross");
      r.parent = await parentState(tab);
      r.own = await tab.call().click({ n: ref(page.body, "button", "Parent button") });
      r.ownState = await parentState(tab);
      r.frameBox = await pageValue(
        tab,
        `JSON.stringify(["cross", "bordered"].map((id) => { const r = document.getElementById(id).getBoundingClientRect(); const s = getComputedStyle(document.getElementById(id)); return [id, r.x, r.y, parseFloat(s.borderTopWidth) + parseFloat(s.paddingTop)]; }))`,
      ).then(JSON.parse);
      r.clickCommands = h.commands
        .slice(before)
        .filter((c) => c.method === "Input.dispatchMouseEvent")
        .map((c) => [c.params.type, c.sessionId ?? null]);
      tab.release();
      result.clicks = r;
    }

    // Route the trusted move to the preceding frame while retaining the intended DOM hit.
    // This reproduces the compositor failure independently of platform scheduling.
    if (want("wrongRoute")) {
      const tab = h.fresh();
      const page = await open(tab, "oopif.html");
      const first = ref(page.body, "button", "Child button", "Pay");
      const second = ref(page.body, "button", "Child button", "Bordered");
      const r = {};
      const beforeFirst = h.commands.length;
      r.first = await tab.call().click({ n: first });
      const preceding = h.commands
        .slice(beforeFirst)
        .find((c) => c.params?.type === "mouseMoved").params;
      const capture = `window.__routingEvents = []; for (const type of ["pointermove", "mousemove", "pointerdown", "mousedown", "pointerup", "mouseup"]) window.addEventListener(type, event => { if (event.isTrusted) window.__routingEvents.push({ type, x: event.clientX, y: event.clientY, time: performance.timeOrigin + event.timeStamp }); }, true);`;
      await pageValue(tab, capture);
      await inFrame(tab, "cross", capture);
      await inFrame(tab, "bordered", capture);
      const debuggerPort = tab.port.contents().debugger;
      const send = debuggerPort.sendCommand.bind(debuggerPort);
      let redirected = false;
      debuggerPort.sendCommand = (method, params, sessionId) => {
        if (!redirected && method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") {
          redirected = true;
          return send(method, { ...params, x: preceding.x, y: preceding.y }, sessionId);
        }
        return send(method, params, sessionId);
      };
      const before = h.commands.length;
      try {
        r.refusal = await tab.call().click({ n: second });
      } finally {
        debuggerPort.sendCommand = send;
      }
      r.redirected = redirected;
      r.input = h.commands
        .slice(before)
        .filter((c) => c.method.startsWith("Input."))
        .map((c) => c.params.type);
      r.events = {
        parent: await pageValue(tab, "window.__routingEvents"),
        cross: await inFrame(tab, "cross", "window.__routingEvents"),
        bordered: await inFrame(tab, "bordered", "window.__routingEvents"),
      };
      r.firstState = await childState(tab, "cross");
      r.secondState = await childState(tab, "bordered");
      tab.release();
      result.wrongRoute = r;
    }

    // 1b. A click that navigates the frame itself: the element's world is gone when it is asked whether it heard the press, and the
    // frame's own new document is what says the click landed (the page's document stays).
    if (want("link")) {
      const tab = asAgent();
      const page = await open(tab, "oopif.html");
      const r = {};
      r.click = await tab.call().click({ n: ref(page.body, "link", "Child link", "Pay") });
      r.search = await inFrame(tab, "cross", "location.search");
      r.other = await inFrame(tab, "bordered", "location.search");
      r.parent = await parentState(tab);
      tab.release();
      result.link = r;
    }

    // 1c. A control inside a closed shadow root of a frame from another site: the press reaches it, and the click is said to have
    // landed (a listener outside the root sees only the host).
    if (want("closed")) {
      const tab = asAgent();
      const page = await open(tab, "oopif.html");
      const r = { body: page.body };
      const logs = site.logs.length;
      r.click = await tab.call().click({ n: ref(page.body, "button", "Closed button", "Pay") });
      r.state = await childState(tab, "cross");
      r.logs = logsSince(logs);
      tab.release();
      result.closed = r;
    }

    // 2. Typing: text lands in the field of the frame from another site, never in the field of the page around it, which has the focus
    // first and stays empty. The page's own field is typed into again, and the frame's text stays. A password is refused.
    if (want("typing")) {
      const tab = asAgent();
      const page = await open(tab, "oopif.html");
      const r = {};
      const parentField = ref(page.body, "textbox", "Parent field");
      const frameField = ref(page.body, "textbox", "Child input", "Pay");
      const logs = site.logs.length;
      // The page's own field has the focus, empty: the text meant for the frame must not go there.
      await pageValue(tab, "document.getElementById('pi').focus(); 0");
      r.parentFocused = await parentState(tab);
      r.frame = await tab.call().type({ n: frameField, text: "frame text" });
      r.afterFrame = { parent: await parentState(tab), frame: await childState(tab, "cross") };
      r.frameLogs = logsSince(logs);
      r.parentAgain = await tab.call().type({ n: parentField, text: "parent text" });
      r.afterParentAgain = {
        parent: await parentState(tab),
        frame: await childState(tab, "cross"),
      };
      // The frame again, with the page's field focused: replaced, not appended.
      r.frameAgain = await tab.call().type({ n: frameField, text: "second" });
      r.afterFrameAgain = { parent: await parentState(tab), frame: await childState(tab, "cross") };
      // Enter goes to the field of the frame.
      r.submit = await tab.call().type({ n: frameField, text: "go", submit: true });
      r.afterSubmit = await childState(tab, "cross");
      // fill: a field of the frame and one of the page in one call.
      r.fill = await tab.call().fill({
        fields: [
          { n: frameField, text: "filled in frame" },
          { n: parentField, text: "filled in page" },
        ],
      });
      r.afterFill = { parent: await parentState(tab), frame: await childState(tab, "cross") };
      // The bordered frame as well.
      r.bordered = await tab.call().type({
        n: ref(page.body, "textbox", "Child input", "Bordered"),
        text: "in the bordered one",
      });
      r.afterBordered = {
        parent: await parentState(tab),
        bordered: await childState(tab, "bordered"),
        pay: await childState(tab, "cross"),
      };
      // A password field in the frame: refused, and nothing is sent to it.
      const before = h.commands.length;
      r.password = await tab.call().type({
        n: ref(page.body, "textbox", "Child password", "Pay"),
        text: "hunter2",
      });
      r.passwordState = await childState(tab, "cross");
      r.passwordInsert = insertSince(before);
      r.passwordInput = inputSince(before);
      tab.release();
      result.typing = r;
    }

    // 3. Frames inside each other: a frame from another site holds one of its own origin (its process) and one of another.localhost
    // (a session of its own again), below the fold of the page and of the frame around it.
    if (want("nested")) {
      const tab = asAgent();
      const page = await open(tab, "oopif-nested.html");
      const r = { body: page.body };
      const logs = site.logs.length;
      r.before = await parentState(tab);
      r.mid = await tab.call().click({ n: ref(page.body, "button", "Mid button", "Mid") });
      r.inner = await tab.call().click({ n: ref(page.body, "button", "Child button", "Inner") });
      r.innerState = await childState(tab, "inner");
      r.typedInner = await tab.call().type({
        n: ref(page.body, "textbox", "Child input", "Inner"),
        text: "deep text",
      });
      r.innerAfter = await childState(tab, "inner");
      r.third = await tab.call().click({ n: ref(page.body, "button", "Child button", "Third") });
      r.thirdState = await childState(tab, "third");
      r.typedThird = await tab.call().type({
        n: ref(page.body, "textbox", "Child input", "Third"),
        text: "far text",
      });
      r.thirdAfter = await childState(tab, "third");
      r.midLog = await inFrame(tab, "mid", "document.getElementById('log').textContent");
      r.after = await parentState(tab);
      r.midScroll = await inFrame(tab, "mid", "scrollY");
      r.logs = logsSince(logs);
      tab.release();
      result.nested = r;
    }

    // 4. A frame below the fold of the page, and a tall frame with a low target: the page and the frame are scrolled by the browser.
    if (want("below")) {
      const tab = asAgent();
      const page = await open(tab, "oopif-below.html");
      const r = { body: page.body };
      r.before = await parentState(tab);
      r.click = await tab.call().click({ n: ref(page.body, "button", "Child button", "Below") });
      r.state = await childState(tab, "below");
      r.after = await parentState(tab);
      r.typed = await tab.call().type({
        n: ref(page.body, "textbox", "Child input", "Below"),
        text: "below text",
      });
      r.typedState = await childState(tab, "below");
      tab.release();
      result.below = r;
    }
    if (want("tall")) {
      const tab = asAgent();
      const page = await open(tab, "oopif-tall.html");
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
      const tab = asAgent();
      const page = await open(tab, "oopif-covered.html");
      const before = h.commands.length;
      const r = { body: page.body };
      r.click = await tab.call().click({ n: ref(page.body, "button", "Child button", "Held") });
      r.input = inputSince(before);
      r.state = await childState(tab, "held");
      tab.release();
      result.covered = r;
    }

    // 6. A frame that is scaled is refused; a plain one on the same page is clicked.
    if (want("transformed")) {
      const tab = asAgent();
      const page = await open(tab, "oopif-transformed.html");
      const r = { body: page.body };
      const before = h.commands.length;
      r.scaled = await tab.call().click({ n: ref(page.body, "button", "Child button", "Scaled") });
      r.refusedInput = inputSince(before);
      r.plain = await tab.call().click({ n: ref(page.body, "button", "Child button", "Plain") });
      r.plainState = await childState(tab, "plain");
      r.scaledState = await childState(tab, "scaled");
      tab.release();
      result.transformed = r;
    }

    // 7. The page laid out in a pane of half its size: a click and typing in a frame from another site, one below the fold, and one nested.
    if (want("scaled")) {
      const tab = asAgent();
      const page = await open(tab, "oopif.html");
      const r = {};
      await h.moveIntoPane(tab, { x: 600, y: 60, width: 640, height: 400 });
      const before = h.commands.length;
      r.click = await tab.call().click({ n: ref(page.body, "button", "Child button", "Pay") });
      r.state = await childState(tab, "cross");
      r.typed = await tab.call().type({
        n: ref(page.body, "textbox", "Child input", "Pay"),
        text: "scaled text",
      });
      r.typedState = await childState(tab, "cross");
      r.borderedClick = await tab
        .call()
        .click({ n: ref(page.body, "button", "Child button", "Bordered") });
      r.borderedState = await childState(tab, "bordered");
      r.parent = await parentState(tab);
      r.mouse = h.commands
        .slice(before)
        .filter((c) => c.method === "Input.dispatchMouseEvent")
        .map((c) => [c.params.type, Math.round(c.params.x), Math.round(c.params.y)]);
      r.layout = h.commands
        .filter((c) => c.method === "Emulation.setDeviceMetricsOverride")
        .map((c) => [c.params.width, c.params.height, c.params.scale])
        .at(-1);
      // A page that is scrolled as well, and a frame inside a frame, both from other sites.
      const nested = await open(tab, "oopif-nested.html");
      r.thirdClick = await tab
        .call()
        .click({ n: ref(nested.body, "button", "Child button", "Third") });
      r.thirdState = await childState(tab, "third");
      r.thirdScroll = await pageValue(tab, "scrollY");
      const below = await open(tab, "oopif-below.html");
      r.belowClick = await tab
        .call()
        .click({ n: ref(below.body, "button", "Child button", "Below") });
      r.belowState = await childState(tab, "below");
      await h.moveOutOfPane();
      tab.release();
      result.scaled = r;
    }

    // 8. A frame that navigates or is removed: the refs of its old document are gone, and the page around it is not.
    if (want("gone")) {
      const tab = asAgent();
      const page = await open(tab, "oopif.html");
      const r = {};
      const payButton = ref(page.body, "button", "Child button", "Pay");
      const payField = ref(page.body, "textbox", "Child input", "Pay");
      const borderedButton = ref(page.body, "button", "Child button", "Bordered");
      const ownButton = ref(page.body, "button", "Parent button");
      await inFrame(tab, "cross", "location.href = '/oopif-child.html?again'; 0");
      await wait(1000);
      const before = h.commands.length;
      r.navigatedClick = await tab.call().click({ n: payButton });
      r.navigatedType = await tab.call().type({ n: payField, text: "x" });
      r.navigatedInput = inputSince(before);
      await pageValue(tab, "document.getElementById('bordered').remove(); 0");
      await wait(500);
      r.removedClick = await tab.call().click({ n: borderedButton });
      // The page's own element is still there.
      r.ownClick = await tab.call().click({ n: ownButton });
      r.ownState = await parentState(tab);
      // The new document of the frame is read, and acted on.
      const again = await tab.call().read({});
      r.again = again.body;
      r.newClick = await tab.call().click({ n: ref(again.body, "button", "Child button", "Pay") });
      r.newState = await childState(tab, "cross");
      tab.release();
      result.gone = r;
    }

    // 9. press with an element number in a frame from another site scrolls the box of the frame, with no input event, and not the page.
    if (want("press")) {
      const tab = asAgent();
      const page = await open(tab, "oopif.html");
      const r = {};
      const row = ref(page.body, "button", "Row 1", "Pay");
      const before = h.commands.length;
      const start = await parentState(tab);
      r.down = await tab.call().press({ key: "PageDown", n: row });
      r.state = await childState(tab, "cross");
      r.page = await parentState(tab);
      r.pageStart = start.scrollY;
      r.end = await tab.call().press({ key: "End", n: row });
      r.endState = await childState(tab, "cross");
      r.borderedState = await childState(tab, "bordered");
      r.input = inputSince(before);
      tab.release();
      result.press = r;
    }

    // 10. Where a frame comes from: the marker names the host of a frame from another origin (the port counts), in punycode, and says
    // `sandboxed` for an opaque one; frames of the page's own origin, a srcdoc and a blob frame say nothing.
    if (want("markers")) {
      const tab = asAgent();
      const page = await open(tab, "oopif-markers.html");
      result.markers = { body: page.body, origin: site.origin, sibling: site.sibling };
      tab.release();
    }

    // 11. Frames start paused and are set up before their first script: every frame session is sent its setup and its resume in one turn
    // (a few ms apart at most, not one answer after another: those come about 50 ms apart), the page loads as before, and every
    // auto-attach asks for the pause. Pages with a frame of another site, two sites, a third one inside the first, and one of each kind.
    if (want("attach")) {
      const r = {};
      for (const page of ["oopif.html", "oopif-two.html", "oopif-nested.html", "iframe.html"]) {
        const tab = asAgent();
        const before = h.commands.length;
        const started = Date.now();
        const opened = await open(tab, page);
        const openMs = Date.now() - started;
        // The steps that come after the resume have finished.
        await wait(300);
        const sent = h.commands.slice(before);
        const sessions = {};
        for (const c of sent) if (c.sessionId) (sessions[c.sessionId] ??= []).push(c);
        r[page] = {
          status: opened.status,
          openMs,
          autoAttach: sent
            .filter((c) => c.method === "Target.setAutoAttach")
            .map((c) => [c.sessionId ?? null, c.params.waitForDebuggerOnStart]),
          sessions: Object.values(sessions).map((list) => ({
            methods: list.map((c) => c.method),
            // From the first command to the resume (ms): one turn, not one answer after another.
            spanMs:
              list.find((c) => c.method === "Runtime.runIfWaitingForDebugger").at - list[0].at,
          })),
          resumes: sent.filter((c) => c.method === "Runtime.runIfWaitingForDebugger").length,
        };
        tab.release();
      }
      result.attach = r;
    }

    // 12. Where the replacement of window.print is in place at a frame's first script: read in every kind of frame, never called (the
    // page, a frame made by script and `about:blank`, srcdoc, `data:`, the same origin, another site, a sandboxed one, a frame of another
    // site inside one, a frame that is `about:blank` and then goes to another site, one that goes from one site to another). The
    // scenario after this one calls print() only if this shows the replacement in every one of them.
    if (want("kinds")) result.kinds = await readKinds();

    // 13. window.print() called in a frame of another site (and in one inside it) at the frame's first script, so nothing freezes and no
    // print process starts. Under Electron 45.5 an unguarded call freezes the renderer and starts the print machinery, so the page that
    // calls it is opened only when the replacement was just read in every kind of frame (the scenario above, read again here when that
    // one did not run) and is present in each; otherwise nothing is opened and the result says what was seen.
    if (want("print")) {
      const seen = (result.kinds ??= await readKinds());
      const problem = printNotReplaced(seen);
      if (problem) result.print = { skipped: problem };
      else {
        const tab = asAgent();
        const started = Date.now();
        const page = await open(tab, "print-cross.html");
        const r = { openMs: Date.now() - started, status: page.status, body: page.body };
        r.printed = {
          frame: await inFrame(tab, "pf", "window.__printed === true"),
          deep: await frameOf(tab, "deep").executeJavaScript("window.__printed === true"),
        };
        const timed = async (promise) => {
          const at = Date.now();
          const value = await promise;
          return { ...value, ms: Date.now() - at };
        };
        r.topClick = await timed(tab.call().click({ n: ref(page.body, "button", "Top button") }));
        r.frameClick = await timed(
          tab.call().click({ n: ref(page.body, "button", "Print from the frame", "Printing") }),
        );
        r.frameLog = await inFrame(tab, "pf", `document.getElementById("log").textContent`);
        r.answers = await pageValue(tab, "1 + 1");
        r.read = await timed(tab.call().read({}));
        const dataDir = app.getPath("userData");
        r.printProcesses = execFileSync("ps", ["-axo", "command"], { encoding: "utf8" })
          .split("\n")
          .filter(
            (line) => line.includes(dataDir) && /printing|PrintBackend|printtool/i.test(line),
          ).length;
        tab.release();
        result.print = r;
      }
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
