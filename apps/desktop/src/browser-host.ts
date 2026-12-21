/**
 * What puts the browser manager's views in Electron windows, and what the app does with the engine's reports about chats. The manager
 * (browser.ts) imports no Electron: it asks for views through `Deps`, and this file answers. It takes the Electron classes as an
 * argument so the Electron tests run this same code against their own background windows, and it imports nothing from Electron at
 * run time.
 *
 * A view no agent has is a child of the main window, hidden until the pane shows it. One an agent has is a child of a holder window that is
 * never shown (made when the first one is needed, 1280x800 at least), is never hidden, and moves into the main window while the pane
 * shows it and back when it leaves (see the top of browser.ts for why it is never hidden); when the agent leaves it, it is in the main window
 * again (measured, Electron 45.5: a half-filled form, the scroll and the focus survive the moves). The page of a view an agent has is laid out at
 * the pane's size, so a view may be larger than 1280x800, and a view that is larger than its window is clipped: the holder is made at
 * least as large as every view that is put in it (it never shrinks). The corners over the bottom of the shown page are
 * two more views in the main window, kept above every page view (browser-corners.ts).
 *
 * No view ever shows a native message box for a page's alert() or confirm(): `createView` takes Electron's own listener of
 * the private `-run-dialog` event off the view and puts JAI's in its place, in the same synchronous step, so no dialog can arrive
 * between. JAI's listener checks what Electron gives it and hands the dialog to the manager (`onPageDialog`), which answers it quietly or
 * holds it for the person. Electron's listener is the one that would show the box; if it is not where this file expects it (any other
 * number of listeners than one, which an Electron upgrade could cause), the view is made again with `disableDialogs`, which answers
 * every dialog quietly and never shows a box.
 *
 * `-run-dialog` is private to Electron and its `(info, callback)` is known for 45.5 only (docs/browser-dialogs-plan.md §2 has what was
 * measured). The listener count is checked here, and the arguments in JAI's listener; nothing else guards a changed signature that keeps
 * the count at 1 but the test that pins `process.versions.electron` (browser-wiring-electron.test.mjs), which fails on every upgrade until
 * the hook is checked again. Only `-run-dialog` is taken: Electron's own `-cancel-dialogs` listener on the view stays.
 */
import type { BrowserWindow, WebContentsView } from "electron";
import type { BrowserFactory } from "@jai/plugin-api/browser";
import type { ChatEngineOptions } from "@jai/engine";
import { DEFAULT_VIEWPORT } from "./browser-cdp.ts";
import type { ViewportSize } from "./browser-cdp.ts";
import { viewWebPreferences } from "./browser.ts";
import type { BrowserManager, ViewHome, ViewLike } from "./browser.ts";
import { createCorners } from "./browser-corners.ts";
import { quietAnswer } from "./browser-dialogs.ts";
import type { RawDialog, Reply } from "./browser-dialogs.ts";

type Window = InstanceType<typeof BrowserWindow>;
type View = InstanceType<typeof WebContentsView>;

export interface ViewHostOptions {
  electron: { BrowserWindow: typeof BrowserWindow; WebContentsView: typeof WebContentsView };
  /** The main window, whose pane shows a view. */
  window(): Window;
  /** Makes the holder window. For tests, which make theirs in the background; the default is a window that is never shown. */
  createHolder?(): Window;
  /**
   * A page raised an alert or a confirm. `answer` answers the page once, and never after its view is destroyed. The
   * handler must answer it or hold it for the person (the page is frozen until it is answered); if there is no handler yet, or it
   * throws, the host answers quietly.
   */
  onPageDialog?(event: { contents: unknown; dialog: RawDialog; answer: Reply }): void;
  /** The app's keyboard, for a corner that takes it (a click there): it is handed back. */
  keyboard?: { give(): void };
}

/** What marks the listener the host installs, so a test can tell it from Electron's own. */
export const PAGE_DIALOG_MARK = "jaiPageDialog";
const DIALOG_EVENT = "-run-dialog";

type DialogContents = {
  listenerCount(event: string): number;
  removeAllListeners(event: string): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
  isDestroyed(): boolean;
  readonly mainFrame?: { origin?: unknown };
};

/**
 * `callback` as the page's own call, wrapped: it is called once (Electron throws "One-time callback was called more than once" on a
 * second call), never after the contents are destroyed (Electron's own listener returns then), and a call that throws (a late answer to a
 * page that went away) is not an error: nothing is waiting any more.
 */
function onceReply(
  callback: (success: boolean, text: string) => void,
  contents: DialogContents,
): Reply {
  let done = false;
  return (success, text) => {
    if (done) return;
    done = true;
    if (contents.isDestroyed()) return;
    try {
      callback(success, text);
    } catch {
      /* the page is gone */
    }
  };
}

/**
 * JAI's listener of `-run-dialog` for one view. The whole body is in one `try`: a throw anywhere in it (reading `info.frame`
 * of a frame that was disposed: "Render frame was disposed before WebFrameMain could be accessed") ends in a quiet answer, so a page is
 * never left frozen with nothing to answer it. A `callback` that is not a function cannot be answered at all: it is logged, and the
 * pinned Electron version in the tests is the only guard for that.
 */
function dialogListener(
  contents: DialogContents,
  handler: () => ViewHostOptions["onPageDialog"],
  complain: (key: string, what: string) => void,
) {
  const listener = (info: any, callback: any) => {
    if (typeof callback !== "function") {
      complain("callback", "a page dialog came with a callback that is not a function");
      return;
    }
    const reply = onceReply(callback, contents);
    try {
      const type = info?.dialogType;
      if (
        !info ||
        typeof info !== "object" ||
        (type !== "alert" && type !== "confirm" && type !== "prompt") ||
        typeof info.messageText !== "string"
      ) {
        complain("shape", "a page dialog came in a shape this build does not know");
        reply(false, "");
        return;
      }
      const frame = info.frame;
      const origin = frame?.origin;
      if (typeof origin !== "string") {
        complain("frame", "a page dialog came with a frame that has no origin");
        reply(false, "");
        return;
      }
      // A frame of the page itself, or one of its own site, speaks as the page. Another site's frame, and a frame with an opaque origin
      // (a sandboxed one: its origin is "null", which is never the same as another), is embedded.
      const main = contents.mainFrame;
      const embedded = frame !== main && (origin === "null" || origin !== main?.origin);
      const handle = handler();
      const dialog: RawDialog = { type, message: info.messageText, origin, embedded };
      if (!handle) {
        const [success, text] = quietAnswer(type);
        reply(success, text);
        return;
      }
      handle({ contents, dialog, answer: reply });
    } catch (error) {
      complain(
        "thrown",
        `a page dialog could not be handled: ${(error as Error | undefined)?.message ?? error}`,
      );
      reply(false, "");
    }
  };
  return Object.assign(listener, { [PAGE_DIALOG_MARK]: true });
}

export function createViewHost(options: ViewHostOptions) {
  const { BrowserWindow: Windows, WebContentsView: Views } = options.electron;
  let holder: Window | null = null;
  let closed = false;
  /** Where a view that has been given a place is now. One that is not in this map is in the main window. */
  const where = new WeakMap<object, "pane" | "holder">();
  /** `quiet-only` once a view could not be given JAI's listener: its dialogs are all answered quietly by Electron. */
  let dialogMode: "jai" | "quiet-only" = "jai";
  const said = new Set<string>();
  /** Says a problem once, however often it happens: a page that alerts in a loop must not fill the log. */
  const complain = (key: string, what: string) => {
    if (said.has(key)) return;
    said.add(key);
    console.error("browser: " + what);
  };
  const corners = createCorners({
    Views,
    window: options.window,
    keyboard: options.keyboard,
  });

  const holderWindow = (): Window => {
    if (closed) throw new Error("The browser's holder window is closed.");
    if (!holder || holder.isDestroyed()) {
      holder =
        options.createHolder?.() ??
        new Windows({
          show: false,
          width: DEFAULT_VIEWPORT.width,
          height: DEFAULT_VIEWPORT.height,
          frame: false,
          focusable: false,
          skipTaskbar: true,
          webPreferences: { sandbox: true, backgroundThrottling: false },
        });
    }
    return holder;
  };
  /** The holder, at least `size` large (it only grows): a view of that size in it is painted whole, and a capture of it is not cut off. */
  const holderFits = (size: ViewportSize): Window => {
    const win = holderWindow();
    const [width, height] = win.getContentSize();
    if (size.width > width || size.height > height)
      win.setContentSize(Math.max(width, size.width), Math.max(height, size.height));
    return win;
  };
  const parentOf = (view: object): Window | null => {
    const win = where.get(view) === "holder" ? holder : options.window();
    return win && !win.isDestroyed() ? win : null;
  };

  // Electron reports both physical and CDP-generated mouse input without a provenance bit.
  // Cover the page in the native view hierarchy so real mouse presses cannot reach it while
  // its inspector is disabled. The agent continues to address the page directly via CDP.
  let shield: View | undefined;
  let shielded: View | undefined;
  let shieldParent: Window | undefined;
  const hideShield = () => {
    if (!shield) return;
    if (shieldParent && !shieldParent.isDestroyed())
      shieldParent.contentView.removeChildView(shield);
    shield.setVisible(false);
    shieldParent = undefined;
    shielded = undefined;
  };
  const makeShield = () => {
    const cover = new Views({
      webPreferences: {
        partition: "jai-pointing-shield",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
        webSecurity: true,
        disableDialogs: true,
        navigateOnDragDrop: false,
        focusOnNavigation: false,
      },
    });
    cover.setBackgroundColor("#00000000");
    const contents = cover.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    const stop = (event: { preventDefault(): void }) => event.preventDefault();
    contents.on("will-navigate", stop);
    contents.on("will-frame-navigate", stop);
    contents.on("before-mouse-event", (event, mouse) => {
      stop(event);
      // Preserve the person's ordinary movement and scrolling; the manager observes these
      // through the page's own input handler and can fence an outstanding routing proof.
      if (
        shielded &&
        !shielded.webContents.isDestroyed() &&
        (mouse.type === "mouseMove" || mouse.type === "mouseWheel")
      )
        shielded.webContents.sendInputEvent(mouse);
    });
    contents.on("before-input-event", (event) => {
      stop(event);
      options.keyboard?.give();
    });
    contents.on("focus", () => options.keyboard?.give());
    // A dead cover cannot be trusted to capture physical input. Hide the underlying page.
    contents.on("render-process-gone", () => {
      shielded?.setVisible(false);
      hideShield();
    });
    void contents
      .loadURL(
        "data:text/html;charset=utf-8," +
          encodeURIComponent(
            '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><body>',
          ),
      )
      .catch(() => {});
    return cover;
  };
  const pointingShield = (view: ViewLike, blocked: boolean) => {
    const page = view as unknown as View;
    if (!blocked || where.get(page) === "holder" || !page.getVisible()) {
      if (shielded === page) hideShield();
      return;
    }
    const parent = parentOf(page);
    if (!parent) throw Error("Cannot protect the displayed browser page");
    try {
      const attaching = shielded !== page || shieldParent !== parent;
      if (attaching) hideShield();
      if (!shield || shield.webContents.isDestroyed()) shield = makeShield();
      const bounds = page.getBounds();
      const old = shield.getBounds();
      if (
        bounds.x !== old.x ||
        bounds.y !== old.y ||
        bounds.width !== old.width ||
        bounds.height !== old.height
      )
        shield.setBounds(bounds);
      if (attaching) {
        parent.contentView.addChildView(shield);
        shield.setVisible(true);
        shieldParent = parent;
        shielded = page;
        corners.raise();
      }
    } catch (error) {
      page.setVisible(false);
      throw error;
    }
  };

  return {
    createView(
      partition: string,
      home: ViewHome,
      size: ViewportSize = DEFAULT_VIEWPORT,
      adopt?: unknown,
    ): ViewLike {
      // A pop-up: Electron made its contents, with its opener's preferences (the same session, sandboxed, no preload). The view is made
      // around them, and they get JAI's dialog listener as any view's do.
      const make = (quiet = false) =>
        new Views({
          ...(adopt ? { webContents: adopt as never } : {}),
          webPreferences: {
            ...viewWebPreferences(partition, quiet),
            ...(home === "holder" ? { backgroundThrottling: false } : {}),
          },
        });
      let view = make();
      const contents = view.webContents as unknown as DialogContents;
      // Checked before the view is put in the window: a view that cannot be trusted with dialogs never shows a page.
      if (contents.listenerCount(DIALOG_EVENT) === 1 || adopt) {
        contents.removeAllListeners(DIALOG_EVENT);
        contents.on(
          DIALOG_EVENT,
          dialogListener(contents, () => options.onPageDialog, complain),
        );
      } else {
        // Electron's own listener is not where this file expects it, so it cannot be taken over. A view that answers every dialog at once
        // (and shows no box) is the safe one: it is made again, and the person is told nothing (plan §5, decision 9).
        complain(
          "tripwire",
          `a view has ${contents.listenerCount(DIALOG_EVENT)} listeners of ${DIALOG_EVENT}, not 1: its page dialogs are answered quietly`,
        );
        dialogMode = "quiet-only";
        view.webContents.close();
        view = make(true);
      }
      if (home === "holder") {
        holderFits(size).contentView.addChildView(view);
        view.setBounds({ x: 0, y: 0, ...size });
        where.set(view, "holder");
        return view as unknown as ViewLike;
      }
      view.setVisible(false);
      options.window().contentView.addChildView(view);
      corners.raise();
      return view as unknown as ViewLike;
    },
    /** `jai` while a view gets JAI's dialog listener, `quiet-only` once one could not (see `createView`). */
    dialogMode: (): "jai" | "quiet-only" => dialogMode,
    /** A view moves between the main window and the holder (made as large as `size` first). It is not hidden on the way. */
    placeView(view: ViewLike, to: "pane" | "holder", size?: ViewportSize) {
      const real = view as unknown as View;
      // The holder fits the view before it goes in, also when it is in already (its size is not what it was made at).
      const target = to === "pane" ? options.window() : size ? holderFits(size) : holderWindow();
      if (where.get(real) === to) return;
      parentOf(real)?.contentView.removeChildView(real);
      target.contentView.addChildView(real);
      where.set(real, to);
      if (to === "pane") corners.raise();
    },
    removeView(view: ViewLike) {
      const real = view as unknown as View;
      if (shielded === real) hideShield();
      parentOf(real)?.contentView.removeChildView(real);
      where.delete(real);
    },
    /** Puts the corners over the bottom of the page on show (`Deps.corners`), or hides them. */
    corners: corners.set,
    pointingShield,
    /** The test harness can send simulated physical input to the actual native cover. */
    inputShield: () => (shielded ? shield : undefined),
    /** The main window is closing: the holder goes with it, or the app would never see its last window close. The corners go too. */
    closeHolder() {
      closed = true;
      hideShield();
      if (shield && !shield.webContents.isDestroyed()) shield.webContents.close();
      shield = undefined;
      corners.destroy();
      if (holder && !holder.isDestroyed()) holder.destroy();
      holder = null;
    },
  };
}

/**
 * The chat at the top of the chain of chats that started `chatId`, by walking `parentOf`. Each chat is visited once, so a loop ends
 * the walk. A chat `parentOf` does not know throws, and so does no tab: a lookup that fails is not a tab on the wrong chat.
 */
export function rootChatOf(
  chatId: string,
  parentOf: (id: string) => string | null | undefined,
): string {
  const seen = new Set<string>();
  let current = chatId;
  for (;;) {
    seen.add(current);
    const parent = parentOf(current);
    if (!parent || seen.has(parent)) return current;
    current = parent;
  }
}

/**
 * What the app gives the engine so any of its chats and agents can browse: the `browser` tool's capability,
 * which acts on the manager, the engine's report of chats that stopped, which the manager answers (a removed chat loses its tab, a
 * stopped chat keeps it), and the notes the manager owes a chat's model (the person closed its tab), which the engine asks for and
 * tells, for a chat and an agent alike. The manager is made after the engine, with the window, so it is found when a call is made, not when the
 * engine is. Always given: there is no switch for it.
 */
export function engineBrowserOptions(
  manager: () => Pick<BrowserManager, "agent" | "chatsStopped" | "hostNotes"> | undefined,
): {
  browser: BrowserFactory;
  onChatsStopped: NonNullable<ChatEngineOptions["onChatsStopped"]>;
  hostNotes: NonNullable<ChatEngineOptions["hostNotes"]>;
} {
  return {
    browser: ({ chatId, signal, sendGate, validateSendApproval }) => {
      const current = manager();
      if (!current) throw new Error("The browser is not ready.");
      return current.agent(chatId, signal, sendGate, validateSendApproval);
    },
    onChatsStopped: (ids, reason) => manager()?.chatsStopped(ids, reason),
    hostNotes: (chatId) => manager()?.hostNotes(chatId) ?? [],
  };
}

/** What of the main window the page dialog rules read: whether it is on screen. */
type ShownWindow = {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible(): boolean;
};
/**
 * Whether the main window is on screen: it exists, is not minimized, is visible, and the app is not hidden (⌘H). A page's dialog in a
 * tab is answered quietly while it is not. Nothing here tells an app in the background, a window covered by other windows or a
 * window on another Space apart from one in front, and what `isVisible()` reads for those on macOS was never measured (plan §2, Step 0 (i)).
 * If it reads false for them, a dialog held then is answered quietly like a minimize's; if it reads true, JAI's card waits in the window
 * (plan §5, decision 8). A manual check in the real app settles which. A window that cannot be asked is not shown.
 */
export function windowOnScreen(
  win: ShownWindow | null | undefined,
  app?: { isHidden?(): boolean },
): boolean {
  try {
    return Boolean(
      win && !win.isDestroyed() && !win.isMinimized() && win.isVisible() && !app?.isHidden?.(),
    );
  } catch {
    return false;
  }
}
/**
 * The window events after which `windowOnScreen` may have changed. They only say "look again": the answer is `windowOnScreen`'s own, so
 * an event that fires for something that is not a minimize or a hide changes nothing while the window still reads as on screen. Whether
 * macOS sends `hide` and `show` when the window is covered or the Space changes is unmeasured (plan §2, Step 0 (i)): if it does, and
 * `isVisible()` then reads false, the tab's dialogs are answered quietly like a minimize's. Returns what takes the listeners off again.
 */
export const WINDOW_EVENTS = ["minimize", "restore", "hide", "show"] as const;
export function watchWindow(
  win: {
    on(event: string, listener: () => void): unknown;
    removeListener(event: string, listener: () => void): unknown;
  },
  changed: () => void,
): () => void {
  for (const event of WINDOW_EVENTS) win.on(event, changed);
  return () => {
    for (const event of WINDOW_EVENTS) win.removeListener(event, changed);
  };
}

/** What of an Electron process metric (`app.getAppMetrics()`) the memory sweep reads. `workingSetSize` is in kilobytes. */
export type ProcessMetricLike = { pid: number; memory: { workingSetSize: number } };
/** The bytes held by these processes, from Electron's metrics (kilobytes there). A process the metrics do not list counts for nothing. */
export function processBytes(
  metrics: readonly ProcessMetricLike[],
  processIds: readonly number[],
): number {
  const wanted = new Set(processIds);
  let kilobytes = 0;
  for (const metric of metrics)
    if (wanted.has(metric.pid)) kilobytes += metric.memory.workingSetSize;
  return kilobytes * 1024;
}

/** What of the app's window the keyboard rules read and use. */
type KeyboardWindow = {
  isDestroyed(): boolean;
  isFocused(): boolean;
  webContents: { isFocused(): boolean; focus(): void };
};
/** A person's page, as the keyboard is given back to it. */
type KeyboardPage = { isDestroyed(): boolean; isFocused(): boolean; focus(): void };
/**
 * The app's keyboard, as the manager asks for it (`Deps.keyboard`). A page the agent navigates takes the keyboard from the composer
 * while its view is shown in the pane: `held` says whether the app's own page has it, and `give` hands it back.
 *
 * `give` does nothing unless the window is the active one and its page lost the keyboard. On macOS `webContents.focus()` also makes the
 * window the active one, so asked while the app is in the background it would pull the window in front of whatever the person is
 * using; asked while the page has the keyboard already, there is nothing to hand back.
 *
 * `giveToPage` is the other way: the person answered a page's dialog (a card in the app's own page), and the keyboard goes back to the
 * page that asked, under the same rule (an unfocused window is never focused) and only if that page is still there.
 */
export function appKeyboard(window: () => KeyboardWindow | null | undefined) {
  return {
    /** Whether the app's window is the active one: a page may be given the focus only then. */
    active: (): boolean => {
      const win = window();
      return Boolean(win && !win.isDestroyed() && win.isFocused());
    },
    held: (): boolean => {
      const win = window();
      return Boolean(win && !win.isDestroyed() && win.isFocused() && win.webContents.isFocused());
    },
    give: (): void => {
      const win = window();
      if (!win || win.isDestroyed()) return;
      if (win.isFocused() && !win.webContents.isFocused()) win.webContents.focus();
    },
    giveToPage: (page: KeyboardPage): void => {
      const win = window();
      if (!win || win.isDestroyed() || !win.isFocused()) return;
      if (page.isDestroyed() || page.isFocused()) return;
      page.focus();
    },
  };
}
