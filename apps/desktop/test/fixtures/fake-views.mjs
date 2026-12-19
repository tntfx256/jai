// Fake web views, a fake session and a `setup()` that makes the browser manager (src/browser.ts) over them: what the manager's unit
// tests (browser.test.mjs, browser-agent.test.mjs) stand on. No Electron: the manager imports none.
import { EventEmitter } from "node:events";
import { createBrowserManager } from "../../src/browser.ts";
import { fakeFiles } from "./fake-downloads.mjs";
import owners from "./owned-tabs.cjs";

/** The part of Electron's `webContents.debugger` the manager hands on: it records every command and every call. */
export class FakeDebugger extends EventEmitter {
  constructor() {
    super();
    this.attached = false;
    /** Every sendCommand's arguments exactly as they arrived (so an empty session id that was passed on shows). */
    this.commands = [];
    this.calls = [];
  }
  attach(version) {
    // As Electron's: a view's debugger attaches once.
    if (this.attached) throw new Error("Another debugger is already attached to this target");
    this.calls.push(["attach", version]);
    this.attached = true;
  }
  detach() {
    this.calls.push(["detach"]);
    this.attached = false;
  }
  isAttached() {
    return this.attached;
  }
  async sendCommand(...args) {
    this.commands.push(args);
    return {};
  }
}

export class FakeContents extends EventEmitter {
  static made = 0;
  constructor() {
    super();
    this.url = "";
    this.title = "";
    this.loading = false;
    this.destroyed = false;
    this.loads = [];
    this.closed = false;
    this.history = [];
    this.index = -1;
    this.openHandler = null;
    this.muted = false;
    this.muteCalls = [];
    this.focused = false;
    this.focusCalls = 0;
    /** The page's main frame, as Electron's `info.frame` of a dialog names it. */
    this.mainFrame = { origin: "https://ferries.example" };
    /** What the manager last allowed the page in the background (undefined: never said; Electron's default is to allow it). */
    this.throttled = undefined;
    this.throttleCalls = [];
    this.processId = 1000 + FakeContents.made++;
    this.debugger = new FakeDebugger();
    // A new view has exactly one listener of Electron's private `-run-dialog` event, and Electron's own `-cancel-dialogs`; the view host
    // takes the first over (browser-host.ts). Nothing here ever answers: a test that wants an answer installs the host.
    this.on("-run-dialog", () => {});
    this.on("-cancel-dialogs", () => {});
    /** What a load does: returns the promise loadURL gives back. Replace it to hold a load open or make it fail. */
    this.loadBehavior = () => Promise.resolve();
    this.navigationHistory = {
      canGoBack: () => this.index > 0,
      canGoForward: () => this.index < this.history.length - 1,
      goBack: () => {
        this.index--;
        this.url = this.history[this.index];
      },
      goForward: () => {
        this.index++;
        this.url = this.history[this.index];
      },
      getActiveIndex: () => this.index,
      getEntryAtIndex: (i) => ({ url: this.history[i] }),
    };
  }
  loadURL(url) {
    this.loads.push(url);
    this.url = url;
    this.history = this.history.slice(0, this.index + 1);
    this.history.push(url);
    this.index++;
    return this.loadBehavior(url);
  }
  getURL() {
    return this.url;
  }
  getTitle() {
    return this.title;
  }
  isLoading() {
    return this.loading;
  }
  isDestroyed() {
    return this.destroyed;
  }
  stop() {
    this.stopped = true;
  }
  reload() {
    this.reloaded = true;
  }
  close() {
    this.closed = true;
    this.destroyed = true;
    // As Electron's: a close by code says `close` too, as a page's own window.close() does.
    this.emit("close");
  }
  isFocused() {
    return this.focused;
  }
  /** What `webContents.focus()` is asked: the page is given the keyboard (`focusCalls` is how many times). */
  focus() {
    this.focusCalls++;
    this.focused = true;
  }
  /**
   * A page's alert or confirm, as Electron's `-run-dialog` event gives it to its listeners. Returns the calls of the callback, in order
   * (each is the arguments it was called with), which the page is waiting for.
   */
  dialog(type = "confirm", message = "Sure?", frame = this.mainFrame) {
    const answers = [];
    this.emit(
      "-run-dialog",
      { dialogType: type, messageText: message, defaultPromptText: "", frame },
      (...args) => answers.push(args),
    );
    return answers;
  }
  setAudioMuted(muted) {
    this.muted = muted;
    this.muteCalls.push(muted);
  }
  setBackgroundThrottling(allowed) {
    this.throttled = allowed;
    this.throttleCalls.push(allowed);
  }
  getOSProcessId() {
    return this.processId;
  }
  setWindowOpenHandler(handler) {
    this.openHandler = handler;
  }
  async capturePage() {
    return { isEmpty: () => false, toJPEG: () => new Uint8Array([1, 2, 3]) };
  }
  navigate(event, url, isMainFrame = true) {
    const e = {
      url,
      isMainFrame,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    this.emit(event, e, url, false, isMainFrame);
    return e;
  }
  /** The page committed: what Electron emits when a document is committed (and what the manager counts as a new page). */
  commit(url, title = "") {
    this.url = url;
    this.title = title;
    this.emit("did-navigate", {}, url, 200);
  }
}
export class FakeView {
  constructor() {
    this.webContents = new FakeContents();
    this.calls = [];
    this.visible = false;
    this.bounds = null;
    this.radius = null;
  }
  setBounds(rect) {
    this.bounds = rect;
    this.calls.push(["bounds", rect]);
  }
  setVisible(v) {
    this.visible = v;
    this.calls.push(["visible", v]);
  }
  setBorderRadius(r) {
    this.radius = r;
  }
  setBackgroundColor(c) {
    this.background = c;
  }
}
export class FakeSession extends EventEmitter {
  constructor() {
    super();
    this.ua =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) jai-desktop/0.1.0 Chrome/156.0.8078.109 Electron/45.5.0 Safari/537.36";
    this.handlers = {};
  }
  getUserAgent() {
    return this.ua;
  }
  setUserAgent(ua) {
    this.ua = ua;
  }
  setPermissionRequestHandler(h) {
    this.handlers.request = h;
  }
  setPermissionCheckHandler(h) {
    this.handlers.check = h;
  }
  setDevicePermissionHandler(h) {
    this.handlers.device = h;
  }
  setDisplayMediaRequestHandler(h) {
    this.handlers.display = h;
  }
}

/**
 * A manager over fake views. `placements` records every move of an agent's view between the pane and the holder. `viewHook(view)`
 * runs on each new view, before the manager uses it. `byId`: the manager itself, by tab ids; without it, by owner (owned-tabs.cjs). Any other
 * option goes to the manager's deps.
 */
export function setup(options = {}) {
  const sessions = new Map(),
    views = [],
    events = [],
    removed = [],
    keys = [],
    placements = [];
  let zoom = 1;
  // A Downloads folder that is not a real one: `files.there` holds the paths that exist in it.
  const files = options.downloads ?? fakeFiles();
  const by = owners.ownedTabs(options.rootChatId);
  const real = createBrowserManager({
    partition: "persist:jai-browser",
    getSession: (name) => {
      if (!sessions.has(name)) sessions.set(name, new FakeSession());
      return sessions.get(name);
    },
    createView: (partition, home) => {
      const view = new FakeView();
      view.partition = partition;
      // A view an agent's call made is made in the holder.
      view.owner = home === "holder" ? "agent" : "user";
      view.where = home;
      views.push(view);
      options.viewHook?.(view);
      return view;
    },
    placeView: (view, where) => {
      view.where = where;
      placements.push({ view, where });
    },
    removeView: (view) => removed.push(view),
    zoomFactor: () => zoom,
    emit: (event) => {
      const said = options.byId ? event : by.event(event);
      if (said) events.push(said);
    },
    background: () => "#ecebe9",
    forwardKey: (key) => keys.push(key),
    stillTimeoutMs: 40,
    downloads: files,
    ...options,
    viewHook: undefined,
  });
  const manager = options.byId ? real : by.owned(real);
  return {
    manager,
    sessions,
    views,
    events,
    removed,
    keys,
    placements,
    files,
    setZoom: (value) => {
      zoom = value;
    },
  };
}
