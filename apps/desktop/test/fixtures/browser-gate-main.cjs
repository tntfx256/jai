// Runs under the real Electron, started by browser-gate.test.mjs. The production-shape gate of stage C2: can an agent drive a page in a
// view the user never sees, without touching what the user is doing? Two shapes run the same battery:
//   child-view     the shape main.ts has today: a child view of the main window, created hidden, with no bounds
//   hidden-window  the fallback: the agent's view lives in a hidden 1280x800 window and is re-parented into the main window while shown
// It prints one RESULT line.
const { app, WebContentsView } = require("electron");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const { viewWebPreferences } = require("./browser.cjs");
const { createRefTable, renderSnapshot } = require("./snapshot.cjs");

const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);
background();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PAGE = { width: 1280, height: 800 };

const composerPage =
  "data:text/html," +
  encodeURIComponent("<textarea id=c></textarea><script>document.title='composer'</script>");
// Ticks of requestAnimationFrame and of a 50 ms timer over 600 ms; where the page thinks it is.
const probe = `(async () => {
  let raf = 0, timers = 0; const start = performance.now();
  const tick = () => { raf++; if (performance.now() - start < 600) requestAnimationFrame(tick) };
  requestAnimationFrame(tick);
  const interval = setInterval(() => timers++, 50);
  await new Promise((done) => setTimeout(done, 650));
  clearInterval(interval);
  return { raf, timers, visibility: document.visibilityState, focused: document.hasFocus(), width: innerWidth, height: innerHeight };
})()`;

async function battery(shape, site) {
  const r = { shape };
  // The window the person works in: on screen (a 30 px sliver at the right edge, fully transparent) so the page counts as visible, never
  // shown in front of anything and never focusable.
  const main = backgroundWindow(
    { width: 1100, height: 760, frame: false, webPreferences: { sandbox: true } },
    { onScreen: true },
  );
  await main.loadURL(composerPage);
  const composer = main.webContents;
  const holder =
    shape === "hidden-window"
      ? backgroundWindow({
          width: PAGE.width,
          height: PAGE.height,
          webPreferences: { backgroundThrottling: false },
        })
      : null;
  const view = new WebContentsView({
    webPreferences: {
      ...viewWebPreferences("persist:jai-browser-gate", "agent"),
      backgroundThrottling: false,
    },
  });
  if (holder) {
    holder.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, ...PAGE });
  } else {
    view.setVisible(false);
    main.contentView.addChildView(view); // no bounds, as main.ts creates it
  }
  const contents = view.webContents;
  const dbg = contents.debugger;
  const send = (method, params) => dbg.sendCommand(method, params);
  const page = (expression) => contents.executeJavaScript(expression);

  // The keyboard, emulated: the composer is made to believe its window is the one in front (Emulation.setFocusEmulationEnabled), its
  // textarea is focused and holds text, and after each agent action that is still so. Real OS focus is not touched and not observed
  // (a run that took it interrupted a person). What is checked is the page-level focus of the composer, not which NSView the OS
  // would deliver a key to.
  const composerDebugger = composer.debugger;
  composerDebugger.attach("1.3");
  await composerDebugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  await composer.executeJavaScript(
    "document.getElementById('c').focus(); document.getElementById('c').value = 'typing'",
  );
  const keyboard = async () => {
    const state = await composer.executeJavaScript(
      "[document.hasFocus(), document.activeElement.id, document.getElementById('c').value].join()",
    );
    return state === "true,c,typing" ? "kept" : state;
  };
  r.focus = {};
  const checkFocus = async (name, settle = 100) => {
    await wait(settle);
    r.focus[name] = await keyboard();
  };

  const navigate = async (name) => {
    await contents.loadURL(`${site.origin}/${name}`);
    await checkFocus("after navigating " + name, 400);
  };
  await navigate("gate.html");
  dbg.attach("1.3");
  for (const method of ["Page.enable", "DOM.enable", "Accessibility.enable"]) await send(method);
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const override = (scale) =>
    send("Emulation.setDeviceMetricsOverride", {
      ...PAGE,
      deviceScaleFactor: 0,
      mobile: false,
      scale,
    });
  await override(1);
  await checkFocus("after attach and emulation");

  // A hidden page still has a size, and still runs.
  r.hidden = await page(probe);
  const tree = async () => (await send("Accessibility.getFullAXTree")).nodes;
  const shape_ = (nodes) =>
    nodes
      .filter((n) => !n.ignored)
      .map((n) => [n.backendDOMNodeId, n.role?.value, n.name?.value, n.value?.value].join("|"));
  r.axNodes = (await tree()).length;

  // Mouse: by coordinates, in the scale the page is shown at.
  let scale = 1;
  const centre = (id) =>
    page(
      `(() => { const b = document.getElementById('${id}').getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2] })()`,
    );
  const mouseAt = (type, x, y) =>
    send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      clickCount: type === "mouseMoved" ? 0 : 1,
    });
  const mouse = (type, x, y) => mouseAt(type, x * scale, y * scale);
  const click = async (x, y) => {
    await mouse("mouseMoved", x, y);
    await mouse("mousePressed", x, y);
    await mouse("mouseReleased", x, y);
  };
  const clicks = () => page("window.__clicks");
  const [tx, ty] = await centre("target");
  await click(tx, ty);
  r.clickLands = (await clicks()) === 1;
  await checkFocus("after a click");

  // Text and keys: into the page's own focused field, with the composer holding the keyboard.
  await page("document.getElementById('a').focus()");
  await send("Input.insertText", { text: "Ada" });
  r.insertTextLands = (await page("document.getElementById('a').value")) === "Ada";
  const key = async (name, code) => {
    const event = {
      key: name,
      code: name,
      windowsVirtualKeyCode: code,
      nativeVirtualKeyCode: code,
    };
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...event });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
  };
  await key("Tab", 9);
  r.keyLands = (await page("document.activeElement.id")) === "b";
  await checkFocus("after typing and keys");

  // PageDown, no field focused, reaches a lazy list's end.
  await navigate("lazy.html");
  const items = () => page("document.querySelectorAll('li').length");
  const before = await items();
  const afterEach = [];
  for (let i = 0; i < 3; i++) {
    await key("PageDown", 34);
    await wait(900);
    afterEach.push(await items());
  }
  r.lazy = { before, afterEach };
  await checkFocus("after PageDown");

  // Show, resize and hide the view with a click queued first. Moves and clicks share one queue, as the driver will make them, so the
  // queued click always finishes before the first scale change: no click overlaps a scale change here (by design; the hazard is shown
  // by the control below, not tested concurrently).
  await navigate("gate.html");
  await override(1);
  scale = 1;
  // The tree as the model would read it, refs included, rendered by the real renderer.
  const rendered = async () => {
    const frame = { scope: "gate", url: "", nodes: await tree(), iframes: {}, attributes: {} };
    const snapshot = renderSnapshot({ root: "main", frames: { main: frame } }, createRefTable());
    return snapshot.lines.map((l) => l.text).join("\n");
  };
  const axBefore = shape_(await tree());
  const renderedBefore = await rendered();
  let queue = Promise.resolve();
  const serial = (fn) => (queue = queue.then(fn));
  const rects = [
    { x: 700, y: 60, width: 380, height: 600 },
    { x: 600, y: 60, width: 480, height: 500 },
  ];
  const showAt = async (rect) => {
    if (holder) {
      if (!main.contentView.children.includes(view)) {
        holder.contentView.removeChildView(view);
        main.contentView.addChildView(view);
      }
    } else view.setVisible(true);
    view.setBounds(rect);
    scale = rect.width / PAGE.width;
    await override(scale);
  };
  const hide = async () => {
    if (holder) {
      main.contentView.removeChildView(view);
      holder.contentView.addChildView(view);
      view.setBounds({ x: 0, y: 0, ...PAGE });
    } else view.setVisible(false);
    scale = 1;
    await override(1);
  };
  const states = [];
  const pending = serial(() => click(tx, ty));
  serial(() => showAt(rects[0]));
  serial(async () => {
    // A busy machine can starve the whole page for one window, timers too: three windows, of which one must run at the full rate.
    let seen = await page(probe);
    for (let again = 0; again < 2 && seen.raf < 20; again++) seen = await page(probe);
    states.push({ at: "shown", ...seen, clicks: await clicks() });
  });
  serial(() => click(tx, ty));
  serial(() => showAt(rects[1]));
  // While shown and scaled (a pane of another size), the page is still read as it was.
  let renderedWhileShown = "";
  serial(async () => (renderedWhileShown = await rendered()));
  serial(() => click(tx, ty));
  serial(hide);
  serial(() => click(tx, ty));
  await serial(async () => {});
  await pending;
  // Clicks counted since gate.html was loaded again (its counter starts at 0): the pending one, and one after each of show, resize and hide.
  r.pendingClicks = await clicks();
  r.shown = states[0];
  await checkFocus("after show, resize and hide");
  const axAfter = shape_(await tree());
  r.refsAndSnapshotUnchanged = JSON.stringify(axBefore) === JSON.stringify(axAfter);
  r.renderedUnchanged =
    (await rendered()) === renderedBefore && renderedWhileShown === renderedBefore;
  r.rendered = renderedBefore;

  // Control: a scale change between press and release sends the release to a different place.
  scale = 1;
  await override(1);
  const base = await clicks();
  await mouseAt("mousePressed", tx, ty);
  scale = 0.3;
  await override(scale);
  await mouseAt("mouseReleased", tx, ty);
  r.unserializedClickLands = (await clicks()) === base + 1;
  scale = 1;
  await override(1);

  try {
    dbg.detach();
  } catch {}
  try {
    composerDebugger.detach();
  } catch {}
  if (holder) holder.destroy();
  main.destroy();
  return r;
}

app.whenReady().then(async () => {
  const result = {};
  const site = await startSite();
  try {
    result.childView = await battery("child-view", site);
    result.hiddenWindow = await battery("hidden-window", site);
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  site.close();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
