import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  PAGE_DIALOG_MARK,
  WINDOW_EVENTS,
  appKeyboard,
  createViewHost,
  processBytes,
  rootChatOf,
  watchWindow,
  windowOnScreen,
} from "../src/browser-host.ts";
import { setup as managerSetup } from "./fixtures/fake-views.mjs";

// The view host puts the manager's views in Electron windows. Here the windows are fakes, so what it asks of Electron can be read.

class FakeWindow {
  constructor(options) {
    this.options = options;
    this.destroyed = false;
    this.children = [];
    this.size = [options.width ?? 800, options.height ?? 600];
    this.contentView = {
      // Electron moves a view that has another parent, and one added again becomes the topmost: a view is in one place, once.
      addChildView: (view) => {
        this.children = this.children.filter((child) => child !== view);
        this.children.push(view);
      },
      removeChildView: (view) => {
        this.children = this.children.filter((child) => child !== view);
      },
    };
  }
  getContentSize() {
    return this.size;
  }
  setContentSize(width, height) {
    this.size = [width, height];
  }
  isDestroyed() {
    return this.destroyed;
  }
  destroy() {
    this.destroyed = true;
  }
}
/**
 * A view's contents as far as the host reads them: an emitter that starts with Electron's own `-run-dialog` listener (as a new view has
 * exactly one) and the contents calls. `FakeView.listeners` is how many it starts with, for the tripwire.
 */
class FakeContents extends EventEmitter {
  constructor(electronsOwn) {
    super();
    this.destroyed = false;
    this.closed = false;
    // What the covers ask of theirs.
    this.loads = [];
    this.muted = false;
    this.openHandler = null;
    this.mainFrame = { origin: "https://ferries.example", isMain: true };
    this.electronsOwn = electronsOwn;
    for (let i = 0; i < FakeView.listeners; i++) this.on("-run-dialog", electronsOwn);
    // Electron's own `-cancel-dialogs` listener, which the takeover leaves where it is.
    this.on("-cancel-dialogs", () => {});
  }
  loadURL(url) {
    this.loads.push(url);
    return Promise.resolve();
  }
  setAudioMuted(muted) {
    this.muted = muted;
  }
  setWindowOpenHandler(handler) {
    this.openHandler = handler;
  }
  isDestroyed() {
    return this.destroyed;
  }
  close() {
    this.closed = true;
    this.destroyed = true;
  }
}
class FakeView {
  /** How many `-run-dialog` listeners the next views start with; a real view has one. */
  static listeners = 1;
  constructor(options) {
    this.options = options;
    this.bounds = null;
    this.visibleCalls = [];
    this.electronsListener = () => assert.fail("Electron's own listener must never run");
    this.webContents = new FakeContents(this.electronsListener);
  }
  setBounds(bounds) {
    this.bounds = bounds;
  }
  setVisible(visible) {
    this.visibleCalls.push(visible);
  }
  setBackgroundColor(color) {
    this.background = color;
  }
}

function setup(extra = {}) {
  const windows = [];
  class Windows extends FakeWindow {
    constructor(options) {
      super(options);
      windows.push(this);
    }
  }
  const main = new FakeWindow({ main: true });
  const host = createViewHost({
    electron: { BrowserWindow: Windows, WebContentsView: FakeView },
    window: () => main,
    ...extra,
  });
  return { host, main, windows };
}

test("a person's view is hidden in the main window, with the web preferences every view has; no holder window is made", () => {
  const { host, main, windows } = setup();
  const view = host.createView("persist:jai-browser", "window");
  assert.deepEqual(main.children, [view]);
  assert.deepEqual(view.visibleCalls, [false]);
  assert.equal(view.options.webPreferences.partition, "persist:jai-browser");
  assert.equal(view.options.webPreferences.sandbox, true);
  assert.equal("preload" in view.options.webPreferences, false);
  assert.equal("backgroundThrottling" in view.options.webPreferences, false);
  assert.equal(
    view.options.webPreferences.disableDialogs,
    false,
    "a person's view keeps Electron's listener until the host takes its place (see the dialog tests below)",
  );
  assert.deepEqual(windows, [], "with no agent view there is no holder window");
});

test("an agent's view is made in a holder window that is never shown, at the size the page is laid out at, and is not hidden", () => {
  const { host, main, windows } = setup();
  const view = host.createView("persist:jai-browser", "holder");
  assert.equal(windows.length, 1, "made when the first agent view needs it");
  const [holder] = windows;
  assert.equal(holder.options.show, false);
  assert.equal(holder.options.width, 1280);
  assert.equal(holder.options.height, 800);
  assert.equal(holder.options.webPreferences.backgroundThrottling, false);
  assert.equal(holder.options.focusable, false);
  assert.deepEqual(holder.children, [view]);
  assert.deepEqual(main.children, []);
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 1280, height: 800 });
  assert.deepEqual(view.visibleCalls, []);
  assert.equal(view.options.webPreferences.backgroundThrottling, false);
  assert.equal(view.options.webPreferences.sandbox, true);
  assert.equal("preload" in view.options.webPreferences, false);
  // A page's alert() and confirm() go to the manager, as any view's do (below).
  assert.equal(view.options.webPreferences.disableDialogs, false);
  // A second one shares the holder.
  host.createView("persist:jai-browser", "holder");
  assert.equal(windows.length, 1);
});

test("the holder is made at least as large as the view put in it, never smaller, whether the view is made there or moved in", () => {
  const { host, windows } = setup();
  const view = host.createView("p", "holder", { width: 1800, height: 900 });
  const [holder] = windows;
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 1800, height: 900 });
  assert.deepEqual(holder.size, [1800, 900], "grown to the view");
  host.createView("p", "holder", { width: 400, height: 300 });
  assert.deepEqual(holder.size, [1800, 900], "a smaller view does not shrink it");
  host.placeView(view, "pane");
  host.placeView(view, "holder", { width: 2000, height: 700 });
  assert.deepEqual(holder.size, [2000, 900], "a larger view is moved in: each way it is larger");
  assert.deepEqual(holder.children.length, 2);
});

test("an agent's view moves between the pane and the holder, once per move, and is removed from wherever it is", () => {
  const { host, main, windows } = setup();
  const view = host.createView("p", "holder");
  const [holder] = windows;
  host.placeView(view, "holder");
  assert.deepEqual(holder.children, [view], "already there: nothing moves");
  host.placeView(view, "pane");
  assert.deepEqual(main.children, [view]);
  assert.deepEqual(holder.children, []);
  host.placeView(view, "pane");
  assert.deepEqual(main.children, [view], "not added twice");
  host.placeView(view, "holder");
  assert.deepEqual(main.children, []);
  assert.deepEqual(holder.children, [view]);
  host.placeView(view, "pane");
  host.removeView(view);
  assert.deepEqual(main.children, []);
  assert.deepEqual(holder.children, []);
  assert.deepEqual(view.visibleCalls, [], "never hidden on the way");
  // A person's view is removed from the main window.
  const mine = host.createView("p", "window");
  host.removeView(mine);
  assert.deepEqual(main.children, []);
});

test("the holder window goes with the main window, and is not made again", () => {
  const { host, windows } = setup();
  const view = host.createView("p", "holder");
  const [holder] = windows;
  host.closeHolder();
  assert.equal(holder.destroyed, true);
  assert.doesNotThrow(() => host.removeView(view));
  assert.throws(() => host.createView("p", "holder"), /holder window is closed/);
  assert.doesNotThrow(() => host.closeHolder());
  assert.equal(windows.length, 1);
});

test("a destroyed main window is not asked to remove a view", () => {
  const { host, main } = setup();
  const view = host.createView("p", "window");
  main.destroyed = true;
  main.contentView.removeChildView = () => assert.fail("a destroyed window is not asked");
  assert.doesNotThrow(() => host.removeView(view));
});

test("a test can supply the holder window", () => {
  const made = [];
  const { host, windows } = setup({
    createHolder: () => {
      const holder = new FakeWindow({ mine: true });
      made.push(holder);
      return holder;
    },
  });
  const view = host.createView("p", "holder");
  assert.equal(windows.length, 0);
  assert.deepEqual(made[0].children, [view]);
});

/* ---------- The corners ---------- */

// Two small views over the page view's bottom corners, which draw the container's rounded bottom (the page's view is square). They are made
// when the first one is asked for, are the same two for every page, and are above whichever page view is shown.
const SPEC = {
  bounds: { x: 101, y: 50, width: 398, height: 499 },
  radius: 7,
  ring: 1,
  ground: "#f6f6f7",
  hairline: "#dddddf",
};
const pageOf = (cover) =>
  decodeURIComponent(cover.webContents.loads.at(-1).replace(/^data:text\/html[^,]*,/, ""));

test("no corner views are made until a page needs them; then two, over the bottom corners, and the same two afterwards", () => {
  const { host, main } = setup();
  const page = host.createView("persist:jai-browser", "window");
  assert.deepEqual(main.children, [page], "nothing but the page's view yet");
  host.corners(null);
  assert.deepEqual(main.children, [page], "taking away what is not there makes nothing");
  host.corners(SPEC);
  const [left, right] = main.children.slice(1);
  assert.equal(main.children.length, 3);
  // Each is radius + hairline square: the corner of the page's rectangle, and the hairline's band outside it.
  assert.deepEqual(left.bounds, { x: 100, y: 542, width: 8, height: 8 });
  assert.deepEqual(right.bounds, { x: 492, y: 542, width: 8, height: 8 });
  assert.deepEqual(left.visibleCalls.at(-1), true);
  host.corners({ ...SPEC, bounds: { ...SPEC.bounds, width: 300 } });
  assert.deepEqual(main.children, [page, left, right], "the same two");
  assert.deepEqual(right.bounds, { x: 394, y: 542, width: 8, height: 8 });
  // Away and back: hidden and shown, not made again.
  host.corners(null);
  assert.deepEqual([left.visibleCalls.at(-1), right.visibleCalls.at(-1)], [false, false]);
  host.corners(SPEC);
  assert.deepEqual([left.visibleCalls.at(-1), right.visibleCalls.at(-1)], [true, true]);
  assert.deepEqual(main.children, [page, left, right]);
});

test("a corner view has no preload, no node, no cookies of the browser's, no script, and a page that draws and does nothing", () => {
  const { host, main } = setup();
  host.corners(SPEC);
  const [left, right] = main.children;
  for (const cover of [left, right]) {
    const prefs = cover.options.webPreferences;
    assert.equal(prefs.sandbox, true);
    assert.equal(prefs.contextIsolation, true);
    assert.equal(prefs.nodeIntegration, false);
    assert.equal(prefs.javascript, false);
    // A page that is loaded again (a theme, a zoom) must not take the keyboard for it: that is `focusOnNavigation`, true unless said.
    assert.equal(prefs.focusOnNavigation, false);
    assert.equal(prefs.disableDialogs, true);
    assert.equal("preload" in prefs, false);
    // A partition of its own, kept in memory (no "persist:"): the browser's cookies are in another.
    assert.match(prefs.partition, /^[a-z-]+$/);
    assert.notEqual(prefs.partition, "persist:jai-browser");
    assert.equal(cover.background, "#00000000", "transparent where the page shows through");
    assert.equal(cover.webContents.muted, true);
    assert.deepEqual(cover.webContents.openHandler({ url: "https://example.com/" }), {
      action: "deny",
    });
    for (const event of [
      "will-navigate",
      "will-frame-navigate",
      "before-input-event",
      "before-mouse-event",
    ]) {
      let prevented = false;
      cover.webContents.emit(event, { preventDefault: () => (prevented = true) });
      assert.equal(prevented, true, `${event} is stopped`);
    }
    const html = pageOf(cover);
    assert.match(
      html,
      /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"/,
    );
    assert.equal(/<script|<img|<link|url\(|@import/i.test(html), false, "a page that only paints");
  }
  assert.equal(left.options.webPreferences.partition, right.options.webPreferences.partition);
});

test("the two covers paint the ground outside the arc and the hairline on it, mirrored; the page is loaded again only when a colour or the size changes", () => {
  const { host, main } = setup();
  host.corners(SPEC);
  const [left, right] = main.children;
  const l = pageOf(left);
  const r = pageOf(right);
  assert.match(l, /circle at 100% 0/);
  assert.match(r, /circle at 0 0/);
  for (const html of [l, r]) {
    assert.match(html, /#f6f6f7/);
    assert.match(html, /#dddddf/);
    // The arc is the container's inner radius: clear inside it, the hairline across the next pixel, the ground beyond.
    assert.match(html, /transparent 6\.5px, #dddddf 7\.5px/);
  }
  host.corners({ ...SPEC, bounds: { ...SPEC.bounds, y: 80 } });
  assert.equal(left.webContents.loads.length, 1, "moving is not a reason to paint again");
  host.corners({ ...SPEC, ground: "#2f2f30", hairline: "#444445" });
  assert.equal(left.webContents.loads.length, 2, "the theme changed");
  assert.equal(right.webContents.loads.length, 2);
  assert.match(pageOf(left), /#2f2f30/);
  assert.equal(/#f6f6f7/.test(pageOf(left)), false);
  host.corners({ ...SPEC, ground: "#2f2f30", hairline: "#444445", radius: 9, ring: 2 });
  assert.equal(left.webContents.loads.length, 3, "another size");
  assert.deepEqual(left.bounds, { x: 99, y: 540, width: 11, height: 11 });
});

test("something that is not a plain colour or a size is never put in a page", () => {
  const { host, main } = setup();
  for (const bad of [
    { ground: "red" },
    { hairline: "#f6f6f7;}</style><script>" },
    { radius: 0 },
    { radius: 1.5 },
    { ring: 0 },
    { radius: 7e9 },
  ])
    host.corners({ ...SPEC, ...bad });
  assert.deepEqual(main.children, [], `nothing was made for them`);
});

test("a page view made or moved into the window afterwards goes below the corners", () => {
  const { host, main } = setup();
  const mine = host.createView("p", "window");
  host.corners(SPEC);
  const [left, right] = main.children.slice(1);
  const another = host.createView("p", "window");
  assert.deepEqual(main.children, [mine, another, left, right], "a person's view made later");
  const agent = host.createView("p", "holder");
  host.placeView(agent, "pane");
  assert.deepEqual(main.children, [mine, another, agent, left, right], "an agent's view moved in");
  host.removeView(agent);
  host.removeView(another);
  assert.deepEqual(main.children, [mine, left, right]);
});

test("a corner that takes the keyboard gives it back; the corners go with the main window and are not made again", () => {
  let given = 0;
  const { host, main } = setup({ keyboard: { give: () => given++ } });
  host.corners(SPEC);
  const [left, right] = main.children;
  left.webContents.emit("focus");
  right.webContents.emit("focus");
  assert.equal(given, 2);
  host.closeHolder();
  assert.deepEqual(main.children, [], "removed from the window");
  assert.deepEqual([left.webContents.closed, right.webContents.closed], [true, true]);
  host.corners(SPEC);
  host.corners(null);
  assert.deepEqual(main.children, [], "and not made again");
  assert.doesNotThrow(() => host.closeHolder());
});

test("a key that reaches a cover is not lost: it is stopped there, and the keyboard goes back at once", () => {
  let given = 0;
  const { host, main } = setup({ keyboard: { give: () => given++ } });
  host.corners(SPEC);
  const [left, right] = main.children;
  for (const cover of [left, right]) {
    let prevented = false;
    cover.webContents.emit("before-input-event", { preventDefault: () => (prevented = true) });
    assert.equal(prevented, true);
  }
  assert.equal(given, 2, "the next key is the app's or the page's, and so are its shortcuts");
});

test("a cover whose page crashed is painted again the next time the corners are asked for, and not at once", () => {
  const { host, main } = setup();
  host.corners(SPEC);
  const [left, right] = main.children;
  left.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.deepEqual(
    [left.webContents.loads.length, right.webContents.loads.length],
    [1, 1],
    "no loop",
  );
  host.corners(SPEC);
  assert.deepEqual([left.webContents.loads.length, right.webContents.loads.length], [2, 1]);
  host.corners(SPEC);
  assert.deepEqual([left.webContents.loads.length, right.webContents.loads.length], [2, 1], "once");
});

test("a cover whose contents are gone is not used: the pair is made again, and nothing throws on the way", () => {
  const { host, main } = setup();
  host.corners(SPEC);
  const [left, right] = main.children;
  // Destroyed under it (Electron leaves no `webContents` on a view that was destroyed), or closed.
  left.webContents = undefined;
  assert.doesNotThrow(
    () => host.createView("p", "window"),
    "a page view made while a cover is gone",
  );
  assert.doesNotThrow(() => host.corners(SPEC));
  const made = main.children.filter((view) => view !== left && view !== right).slice(-2);
  assert.equal(made.length, 2);
  assert.equal(
    main.children.includes(left) || main.children.includes(right),
    false,
    "the old pair is out",
  );
  assert.equal(right.webContents.closed, true, "and the one that was left is closed");
  assert.deepEqual(main.children.slice(-2), made, "the new pair is over the page views");
  assert.equal(made[0].webContents.loads.length, 1);
  assert.equal(made[1].webContents.loads.length, 1);
  made[1].webContents.close();
  host.corners(SPEC);
  assert.equal(main.children.includes(made[0]), false, "also when it is the other one");
  host.corners(null);
});

test("closing the window closes the holder even when a cover cannot be closed", () => {
  const { host, main, windows } = setup();
  const view = host.createView("p", "holder");
  assert.ok(view);
  host.corners(SPEC);
  const covers = main.children.slice(-2);
  covers[0].webContents.close = () => {
    throw new Error("Object has been destroyed");
  };
  covers[1].webContents = undefined;
  assert.doesNotThrow(() => host.closeHolder());
  assert.equal(windows[0].destroyed, true, "the holder is closed");
});

test("a destroyed main window is not asked for corners", () => {
  const { host, main } = setup();
  main.destroyed = true;
  assert.doesNotThrow(() => host.corners(SPEC));
  assert.deepEqual(main.children, []);
});

/* ---------- The root chat ---------- */

test("the root chat is found by walking up from the chat, once for each", () => {
  const parents = { inner: "agent", agent: "chat", chat: null, plain: undefined };
  const asked = [];
  const parentOf = (id) => {
    asked.push(id);
    if (!(id in parents)) throw new Error("Chat not found");
    return parents[id];
  };
  assert.equal(rootChatOf("inner", parentOf), "chat");
  assert.deepEqual(asked, ["inner", "agent", "chat"]);
  assert.equal(rootChatOf("plain", parentOf), "plain");
  assert.equal(rootChatOf("chat", parentOf), "chat");
});

test("a loop of parents ends the walk, and a chat that is not known throws", () => {
  const loop = { a: "b", b: "c", c: "a" };
  // A walk that did not end would never return (and no timeout can stop it): it is stopped here by a bound on the lookups.
  let asked = 0;
  assert.equal(
    rootChatOf("a", (id) => {
      if (++asked > 50) throw new Error("the walk does not end");
      return loop[id];
    }),
    "c",
  );
  assert.equal(asked, 3);
  assert.throws(
    () =>
      rootChatOf("ghost", () => {
        throw new Error("Chat not found");
      }),
    /Chat not found/,
  );
  // A parent that is not known throws too: the tab is not put on a guess.
  assert.throws(
    () =>
      rootChatOf("agent", (id) => {
        if (id === "agent") return "gone";
        throw new Error("Chat not found");
      }),
    /Chat not found/,
  );
});

/* ---------- A person's page dialogs ---------- */

/** The listener of `-run-dialog` that the host left on a person's view. */
const dialogListener = (view) => {
  const all = view.webContents.listeners("-run-dialog");
  assert.equal(all.length, 1, "exactly one listener");
  return all[0];
};
/** A dialog as Electron's `info`, and the callback it is given, recording every call. */
function dialogOf(contents, extra = {}) {
  const calls = [];
  const info = {
    dialogType: "confirm",
    messageText: "Remove the sailing?",
    defaultPromptText: "",
    frame: contents.mainFrame,
    ...extra,
  };
  return { info, callback: (...args) => calls.push(args), calls };
}
/** What `console.error` was given while `fn` ran. */
function logged(fn) {
  const lines = [];
  const real = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try {
    fn();
  } finally {
    console.error = real;
  }
  return lines;
}

test("a person's view has exactly one -run-dialog listener when createView returns, and it is JAI's, not Electron's", () => {
  const { host, main } = setup();
  const view = host.createView("persist:jai-browser", "window");
  const listener = dialogListener(view);
  assert.equal(listener[PAGE_DIALOG_MARK], true, "marked as JAI's");
  assert.notEqual(listener, view.electronsListener);
  assert.equal(view.options.webPreferences.disableDialogs, false);
  assert.equal(host.dialogMode(), "jai");
  assert.equal(view.webContents.listenerCount("-cancel-dialogs"), 1, "Electron's own stays");
  assert.deepEqual(main.children, [view]);
  assert.equal(view.webContents.closed, false);
});

test("a count of 0 or 2 makes the view again with disableDialogs, closes the first and never puts it in the window, and says so once", () => {
  for (const count of [0, 2]) {
    const { host, main } = setup();
    FakeView.listeners = count;
    const made = [];
    try {
      const lines = logged(() => {
        made.push(host.createView("persist:jai-browser", "window"));
        made.push(host.createView("persist:jai-browser", "window"));
      });
      assert.equal(lines.length, 1, `count ${count}: logged once, not for every view`);
      assert.match(lines[0], /not 1/);
      assert.equal(host.dialogMode(), "quiet-only");
    } finally {
      FakeView.listeners = 1;
    }
    for (const view of made) {
      assert.equal(
        view.options.webPreferences.disableDialogs,
        true,
        `count ${count}: quiet always`,
      );
      assert.equal(view.options.webPreferences.partition, "persist:jai-browser");
      assert.equal(view.options.webPreferences.sandbox, true);
      assert.deepEqual(view.visibleCalls, [false]);
      assert.equal(view.webContents.closed, false, "the remade view is the one that stays");
    }
    assert.deepEqual(main.children, made, "only the remade views are in the window");
  }
});

test("the bad view of a tripwire is closed before it is ever shown", () => {
  const closed = [];
  const { host, main } = setup();
  const originalClose = FakeContents.prototype.close;
  FakeContents.prototype.close = function () {
    closed.push({ wasInWindow: main.children.some((view) => view.webContents === this) });
    return originalClose.call(this);
  };
  FakeView.listeners = 2;
  try {
    logged(() => host.createView("p", "window"));
  } finally {
    FakeView.listeners = 1;
    FakeContents.prototype.close = originalClose;
  }
  assert.deepEqual(closed, [{ wasInWindow: false }]);
});

test("JAI's listener hands a checked dialog to the manager with a callback that answers the page once", () => {
  const given = [];
  const { host } = setup({ onPageDialog: (event) => given.push(event) });
  const view = host.createView("p", "window");
  const { info, callback, calls } = dialogOf(view.webContents);
  dialogListener(view)(info, callback);
  assert.equal(given.length, 1);
  const [event] = given;
  assert.equal(event.contents, view.webContents);
  assert.deepEqual(event.dialog, {
    type: "confirm",
    message: "Remove the sailing?",
    origin: "https://ferries.example",
    embedded: false,
  });
  assert.deepEqual(calls, [], "held: the page is not answered");
  event.answer(true, "");
  event.answer(false, "");
  event.answer(true, "again");
  assert.deepEqual(calls, [[true, ""]], "answered once, whatever is asked after");
});

test("a frame of the page's own site speaks as the page; another site's frame, and a sandboxed one, are embedded", () => {
  const given = [];
  const { host } = setup({ onPageDialog: (event) => given.push(event.dialog) });
  const view = host.createView("p", "window");
  const listener = dialogListener(view);
  const ask = (frame) => listener(dialogOf(view.webContents, { frame }).info, () => {});
  ask(view.webContents.mainFrame);
  ask({ origin: "https://ferries.example" });
  ask({ origin: "https://departures.example" });
  ask({ origin: "null" });
  assert.deepEqual(
    given.map((dialog) => [dialog.origin, dialog.embedded]),
    [
      ["https://ferries.example", false],
      ["https://ferries.example", false],
      ["https://departures.example", true],
      ["null", true],
    ],
  );
  // The main frame of a page with an opaque origin (a data: page, about:blank) is the page, not an embedded one.
  view.webContents.mainFrame = { origin: "null" };
  given.length = 0;
  ask(view.webContents.mainFrame);
  ask({ origin: "null" });
  assert.deepEqual(
    given.map((dialog) => [dialog.origin, dialog.embedded]),
    [
      ["null", false],
      ["null", true],
    ],
  );
});

test('a dialog the listener cannot make sense of is answered (false, "") and logged once, however many come', () => {
  const given = [];
  const { host } = setup({ onPageDialog: (event) => given.push(event) });
  const view = host.createView("p", "window");
  const listener = dialogListener(view);
  const shapes = [
    undefined,
    null,
    "a string",
    { dialogType: "beforeunload", messageText: "x", frame: { origin: "https://a.example" } },
    { dialogType: "confirm", messageText: 42, frame: { origin: "https://a.example" } },
    { dialogType: "confirm", messageText: "x", frame: { origin: 5 } },
    { dialogType: "confirm", messageText: "x" },
  ];
  const lines = logged(() => {
    for (const shape of shapes) {
      const { callback, calls } = dialogOf(view.webContents);
      listener(shape, callback);
      assert.deepEqual(calls, [[false, ""]], JSON.stringify(shape));
    }
  });
  assert.deepEqual(given, [], "nothing reached the manager");
  assert.ok(
    lines.length >= 1 && lines.length <= 3,
    `logged once per kind of fault: ${lines.length}`,
  );
});

test('a frame whose origin cannot be read is answered (false, "")', () => {
  const given = [];
  const { host } = setup({ onPageDialog: (event) => given.push(event) });
  const view = host.createView("p", "window");
  const frame = {
    get origin() {
      throw new Error("Render frame was disposed before WebFrameMain could be accessed");
    },
  };
  const { info, callback, calls } = dialogOf(view.webContents, { frame });
  const lines = logged(() => dialogListener(view)(info, callback));
  assert.deepEqual(calls, [[false, ""]]);
  assert.deepEqual(given, []);
  assert.match(lines.join(), /could not be handled: Render frame was disposed/);
});

test("a callback that is not a function cannot be answered: it is logged, and nothing throws", () => {
  const { host } = setup({ onPageDialog: () => assert.fail("not asked") });
  const view = host.createView("p", "window");
  const { info } = dialogOf(view.webContents);
  const lines = logged(() => {
    assert.doesNotThrow(() => dialogListener(view)(info, undefined));
    assert.doesNotThrow(() => dialogListener(view)(info, "no"));
  });
  assert.equal(lines.length, 1);
});

test("a dialog with no handler yet, or whose handler throws, is answered quietly: a page is never left waiting without an owner", () => {
  const none = setup();
  const view = none.host.createView("p", "window");
  for (const [type, expected] of [
    ["alert", [true, ""]],
    ["confirm", [false, ""]],
    ["prompt", [false, ""]],
  ]) {
    const { info, callback, calls } = dialogOf(view.webContents, { dialogType: type });
    dialogListener(view)(info, callback);
    assert.deepEqual(calls, [expected], `no handler: ${type}`);
  }
  const throwing = setup({
    onPageDialog: () => {
      throw new Error("the manager failed");
    },
  });
  const other = throwing.host.createView("p", "window");
  const { info, callback, calls } = dialogOf(other.webContents);
  const lines = logged(() => dialogListener(other)(info, callback));
  assert.deepEqual(calls, [[false, ""]]);
  assert.match(lines.join(), /the manager failed/);
  // A handler that answered and then threw does not answer twice.
  const both = setup({
    onPageDialog: (event) => {
      event.answer(true, "");
      throw new Error("late");
    },
  });
  const third = both.host.createView("p", "window");
  const late = dialogOf(third.webContents);
  logged(() => dialogListener(third)(late.info, late.callback));
  assert.deepEqual(late.calls, [[true, ""]]);
});

test("the handler is looked up when the dialog arrives, so a manager made after the host is found", () => {
  const main = new FakeWindow({ main: true });
  const options = {
    electron: { BrowserWindow: FakeWindow, WebContentsView: FakeView },
    window: () => main,
  };
  const host = createViewHost(options);
  const view = host.createView("p", "window");
  const first = dialogOf(view.webContents);
  dialogListener(view)(first.info, first.callback);
  assert.deepEqual(first.calls, [[false, ""]], "no manager yet: quiet");
  const given = [];
  options.onPageDialog = (event) => given.push(event);
  const second = dialogOf(view.webContents);
  dialogListener(view)(second.info, second.callback);
  assert.equal(given.length, 1);
  assert.deepEqual(second.calls, []);
});

test("the callback is never called after the view is destroyed, and a throwing late call is swallowed", () => {
  const given = [];
  const { host } = setup({ onPageDialog: (event) => given.push(event) });
  const view = host.createView("p", "window");
  const held = dialogOf(view.webContents);
  dialogListener(view)(held.info, held.callback);
  view.webContents.destroyed = true;
  given[0].answer(true, "");
  assert.deepEqual(held.calls, [], "nothing is answered once the page is gone");
  // A call that throws, as Electron's does for a second call or for a page that went away, is not an error.
  view.webContents.destroyed = false;
  const throwing = dialogOf(view.webContents);
  dialogListener(view)(throwing.info, () => {
    throw new Error("One-time callback was called more than once");
  });
  assert.doesNotThrow(() => given[1].answer(false, ""));
});

test("a view made in the holder is given JAI's listener too: one kind of view, wherever it is made", () => {
  const { host } = setup();
  const view = host.createView("p", "holder");
  assert.equal(view.webContents.listenerCount("-run-dialog"), 1);
  assert.equal(view.webContents.listeners("-run-dialog")[0][PAGE_DIALOG_MARK], true);
  assert.equal(view.options.webPreferences.disableDialogs, false);
  assert.equal(host.dialogMode(), "jai");
});

/* ---------- The keyboard ---------- */

function keyboardOf({ focused = true, appFocus = false } = {}) {
  const calls = [];
  const win = {
    destroyed: false,
    isDestroyed: () => win.destroyed,
    isFocused: () => focused,
    webContents: { isFocused: () => appFocus, focus: () => calls.push("app") },
  };
  const page = {
    destroyed: false,
    focus: false,
    isDestroyed: () => page.destroyed,
    isFocused: () => page.focus,
    focus_: () => {},
  };
  const given = {
    isDestroyed: () => page.destroyed,
    isFocused: () => page.focus,
    focus: () => calls.push("page"),
  };
  return { keyboard: appKeyboard(() => win), calls, win, page, given };
}

test("the keyboard goes to the app's page, and back to the person's page, only while the window is the active one", () => {
  const unfocused = keyboardOf({ focused: false });
  unfocused.keyboard.give();
  unfocused.keyboard.giveToPage(unfocused.given);
  assert.deepEqual(
    unfocused.calls,
    [],
    "an unfocused window is never focused: macOS would bring it to the front",
  );
  const focused = keyboardOf({ focused: true });
  focused.keyboard.give();
  focused.keyboard.giveToPage(focused.given);
  assert.deepEqual(focused.calls, ["app", "page"]);
});

test("the keyboard is not given to a page that is gone or already has it, or when there is no window", () => {
  const gone = keyboardOf();
  gone.page.destroyed = true;
  gone.keyboard.giveToPage(gone.given);
  const has = keyboardOf();
  has.page.focus = true;
  has.keyboard.giveToPage(has.given);
  const closed = keyboardOf();
  closed.win.destroyed = true;
  closed.keyboard.giveToPage(closed.given);
  const none = appKeyboard(() => null);
  assert.doesNotThrow(() => none.giveToPage(gone.given));
  assert.deepEqual([...gone.calls, ...has.calls, ...closed.calls], []);
});

/* ---------- The window: what hides a person's tab ---------- */

/** A window and an app as main.ts hands them over, with what the dialog rules read. */
function screen() {
  const win = new EventEmitter();
  Object.assign(win, {
    state: { destroyed: false, minimized: false, visible: true },
    isDestroyed: () => win.state.destroyed,
    isMinimized: () => win.state.minimized,
    isVisible: () => win.state.visible,
  });
  const app = { hidden: false, isHidden: () => app.hidden };
  return { win, app };
}

test("a window is on screen unless it is gone, minimized, hidden, or the app is hidden (⌘H)", () => {
  const { win, app } = screen();
  assert.equal(windowOnScreen(win, app), true);
  win.state.minimized = true;
  assert.equal(windowOnScreen(win, app), false);
  win.state.minimized = false;
  win.state.visible = false;
  assert.equal(windowOnScreen(win, app), false);
  win.state.visible = true;
  app.hidden = true;
  assert.equal(windowOnScreen(win, app), false, "⌘H");
  app.hidden = false;
  win.state.destroyed = true;
  assert.equal(windowOnScreen(win, app), false);
  assert.equal(windowOnScreen(null, app), false);
  assert.equal(windowOnScreen(undefined), false);
  assert.equal(
    windowOnScreen({
      ...win,
      isDestroyed: () => false,
      isMinimized: () => {
        throw new Error("Object has been destroyed");
      },
      isVisible: () => true,
    }),
    false,
  );
  // An app that cannot say whether it is hidden (not macOS) is not hidden.
  win.state.destroyed = false;
  assert.equal(windowOnScreen(win, {}), true);
  assert.equal(windowOnScreen(win), true);
});

test("the window's minimize, restore, hide and show each tell the manager to look again, and listening stops on request", () => {
  const { win } = screen();
  let told = 0;
  const off = watchWindow(win, () => told++);
  assert.deepEqual([...WINDOW_EVENTS].sort(), ["hide", "minimize", "restore", "show"]);
  for (const event of WINDOW_EVENTS) win.emit(event);
  assert.equal(told, 4);
  win.emit("focus");
  win.emit("blur");
  win.emit("move");
  assert.equal(told, 4, "no other window event is a reason");
  off();
  for (const event of WINDOW_EVENTS) win.emit(event);
  assert.equal(told, 4);
  for (const event of WINDOW_EVENTS) assert.equal(win.listenerCount(event), 0);
});

test("through the window's events a dialog is answered quietly for a minimize and for a hidden app, and not for occlusion, a Space switch or another app in front", () => {
  const { win, app } = screen();
  const t = managerSetup({ windowShown: () => windowOnScreen(win, app) });
  watchWindow(win, () => t.manager.windowChanged());
  t.manager.go("chat", "ferries.example/");
  const contents = t.manager.viewOf("chat").webContents;
  contents.commit("https://ferries.example/");
  t.manager.setViewport({
    chatId: "chat",
    owner: "user",
    rect: { x: 0, y: 0, width: 400, height: 300 },
    visible: true,
    still: false,
  });
  const closed = () => t.events.filter((event) => event.type === "dialog-closed").length;
  const ask = () => {
    const answers = [];
    t.manager.pageDialog(
      contents,
      { type: "confirm", message: "Stay?", origin: "https://ferries.example", embedded: false },
      (...args) => answers.push(args),
    );
    return answers;
  };
  // macOS sends `hide` and `show` when the window is covered or the Space changes, and the app is in the background: the window is still
  // ordered in and not minimized, so the person's tab is still shown and the dialog waits for them.
  const waiting = ask();
  win.emit("hide");
  win.emit("show");
  win.emit("blur");
  assert.deepEqual(waiting, []);
  assert.equal(closed(), 0);
  // A minimize hides the tab.
  win.state.minimized = true;
  win.emit("minimize");
  assert.deepEqual(waiting, [[false, ""]]);
  assert.equal(closed(), 1);
  // Restored, and a new dialog is held again.
  win.state.minimized = false;
  win.emit("restore");
  const again = ask();
  assert.deepEqual(again, []);
  // ⌘H: the app is hidden and the window with it.
  app.hidden = true;
  win.state.visible = false;
  win.emit("hide");
  assert.deepEqual(again, [[false, ""]]);
  // While the window is not on screen a dialog is quiet at once.
  assert.deepEqual(ask(), [[false, ""]]);
});

test("the memory of the web views' processes is read from Electron's metrics, which count kilobytes", () => {
  const metrics = [
    { pid: 1, type: "Browser", memory: { workingSetSize: 100_000 } },
    { pid: 2, type: "Tab", memory: { workingSetSize: 200_000 } },
    { pid: 3, type: "Tab", memory: { workingSetSize: 300 } },
    { pid: 4, type: "GPU", memory: { workingSetSize: 50_000 } },
  ];
  assert.equal(processBytes(metrics, [2, 3]), 200_300 * 1024, "only the processes asked about");
  assert.equal(processBytes(metrics, [99]), 0, "a process the metrics do not list holds nothing");
  assert.equal(processBytes(metrics, []), 0);
});
