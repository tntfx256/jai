/**
 * One tab's Chrome DevTools Protocol session: what the driver reads and measures through a page's debugger. No Electron import
 * (the debugger comes in as a DebuggerLike), so it runs under plain node against a fake.
 *
 * Decisions this holds to, each one measured in spike C0 or the stage C2 gate:
 * - `Runtime.enable` is never sent, on the page or on a child session. It makes a page detect automation, and it is not needed: code
 *   runs in an isolated world made with `Page.createIsolatedWorld` (a context id returned by the call), and the world is made again
 *   after each navigation of its frame.
 * - Page, DOM, Network and Accessibility are enabled; `Target.setAutoAttach` (flatten) gives a session to each cross-site frame, and
 *   Network is enabled on it: without that the child document's request never finishes and the load wait runs to its cap. A
 *   request is tracked by its id alone: a cross-site frame's document request starts in the page's session and finishes in the
 *   frame's own (measured: tracked per session it never finished, and every such page waited 2 s for it to age out).
 * - Electron gives the page's own session as an empty string in events and rejects an empty session id in sendCommand ("Empty
 *   session id is not allowed"): an event's empty session id is read as none, and a command is sent without one.
 * - Every command has a timeout. A WebContents with no committed page never answers one.
 * - `Emulation.setFocusEmulationEnabled` is sent: without it a view nobody sees runs no animation frames. When it fails the page
 *   may stop updating while unseen, and the session says so (`warnings`) instead of going on as if nothing had happened.
 * - No native panel can open. `Page.setInterceptFileChooserDialog` turns a file chooser into an event (`fileChooserOpened`, reported
 *   as a note), and `window.print()` is replaced by a no-op in the page's own world: under Electron 45.5 a print call freezes the
 *   renderer (a click, `executeJavaScript` and every CDP command stop answering) and starts the print machinery. Measured, not assumed.
 *   Both calls must succeed for a session to attach. Interception is only ever switched on. A chooser the person caused is taken out of
 *   the events this session hears by the manager (browser-chooser.ts) and opened as a sheet of the app's window; every other one reaches
 *   here, and the note is the agent's.
 * - A frame of another site gets both before its first script, because every target the browser announces starts paused
 *   (`waitForDebuggerOnStart`, on the page's session and on each frame's, for the frames inside it) and is resumed only after its setup
 *   commands were sent. Measured, Electron 45.5, on the local frame pages: set up one command after the other, as before, a frame of
 *   another site saw the browser's own `window.print` at its first script in every run (the race was lost, so a page that called
 *   print() in a frame of another site froze the renderer); paused, every kind of frame saw the replacement (the page, a frame made by
 *   script, `about:blank`, srcdoc, the same origin, another site, a sandboxed one), and the load took as long as before (ratio 1.0 on
 *   four pages of frames, a median of five runs each). The commands wait until the frame's session is live (about 50 ms after the
 *   announcement) and are answered together with the resume. Three things the measurement showed, each of which the code is built
 *   around:
 *   1. Nothing is sent from inside the `Target.attachedToTarget` callback. A resume sent there is answered but is lost: the frame
 *      stays paused for good and the page never finishes loading (also with the setup commands before it, and sent twice). The same
 *      commands one turn of the event loop later, in the same order and with no await between them, are fine. A detach of a dedicated
 *      or a service worker sent there crashes the whole app (SIGSEGV).
 *   2. Every target is resumed, whatever its type, and only then let go (a worker is not read). A page's session is announced its
 *      dedicated workers and the service worker of the page (also one a frame of another site registered), paused; a service worker
 *      that was already running arrives unpaused (the resume is harmless); shared workers are not announced.
 *   3. A user's tab on the same origin keeps its service worker answering while an agent's tab attaches (one partition): no ping failed
 *      and the slowest took 15 ms, with the worker running and after it had stopped.
 * - A page's alert() and confirm() never show a native message box (a window in front of the person): every view has JAI's own listener in
 *   the place of Electron's (browser-host.ts `createView`), which answers at once while a call runs (browser.ts `pageDialog`). The debugger
 *   hears each one (`Page.javascriptDialogOpening` then `Page.javascriptDialogClosed`, also during a load), which is what the outcome reports.
 *   The answer sent back (`Page.handleJavaScriptDialog`) then finds nothing to answer and fails ("No dialog is showing"): that is
 *   ignored. It is still sent for a beforeunload, which Electron does not turn into a message box but also closes at once, as "stay"
 *   (the navigation is cancelled: ERR_ABORTED, `will-prevent-unload`): only an answer sent from the event's own handler makes it
 *   "leave" (measured, Electron 45.5, debugger attached: sent as the event arrived, the page left; sent a second later, it failed with
 *   "No dialog is showing" and the page stayed). The page is not changed to stop a dialog (no script replaces `alert`): a binding added
 *   with `Runtime.addBinding` is only put in documents that exist when it is added unless `Runtime.enable` is on (measured), so such a
 *   script could not report a dialog of a page loaded later. Between calls (`ownsDialogs`) the session answers nothing and reports nothing:
 *   the page is the person's, its dialogs are JAI's card or a quiet answer, and a beforeunload stays (measured: with the debugger attached
 *   and silent, the listener's answer is the page's whenever it comes, and a beforeunload neither hangs nor leaves).
 * - A node is resolved in the isolated world of the frame that holds it (`resolveNode`), and what runs on it runs in the session that
 *   owns that frame: the page's own, or the child session of a frame in a process of its own (another site). Nothing walks from a frame
 *   to its child through the frame's document: a child from another origin has no reachable one, so focus and hit testing go through
 *   the browser (`activeElement`, `nodeAt`, `framePoint`). Each of them follows a hop into a frame of another process by its session:
 *   the frame's content box in the parent's session gives the offset that turns its coordinates into the parent's, and what is on top
 *   at a point is asked of the session the point falls in, one process at a time.
 * - A frame's address comes from the frame tree of the session that holds it (the page's own tree has no frame of another process,
 *   and the address in the attach event is empty): it is what the origin marker of the snapshot is written from, never page text.
 * - The page is laid out at the size of the pane that shows it, unscaled: `setViewport` pins the layout with
 *   `Emulation.setDeviceMetricsOverride` at that size and scale 1, so a coordinate the page reports is a coordinate the debugger sends
 *   (the pane used to show a page laid out at 1280x800 scaled down, and every click was scaled by the way). The layout follows the
 *   pane's bounds a moment later than the view does, so the page does not depend on the view's own size while the pane is dragged.
 * - Input and the size go through one queue (`input`, `turn`, `setViewport`). A size change in the middle of a click would put its
 *   release somewhere else (the production-shape gate's control, then with a scale change), and a point worked out before a resize
 *   and sent after it is somewhere else on the page. The events of one gesture go out in the same tick (a stop can never fall between
 *   a press and its release), the next queued item starts only when all of them have returned, and `turn` holds the queue for a
 *   whole click: the element is measured, the click is armed and its events go out with no resize in between. A size asked for while
 *   one is queued is not queued again (it takes the place of the one waiting: a pane that is being dragged sends one override at a
 *   time, the last size last).
 */
import { MAX_SIDE, MIN_SIDE, deviceCommands, layoutKey } from "./browser-devices.ts";
import type { PageDevice, PageLayout } from "./browser-devices.ts";
import { goneText } from "./browser-port.ts";
import type {
  DebuggerLike,
  Clock,
  InputTurn,
  MovePoint,
  MoveObservation,
  VisualViewport,
} from "./browser-port.ts";
import { ACTIVE_ELEMENT } from "./browser-page.ts";
import type { AxCapture, AxFrame, AxNode, RefTarget } from "./browser-snapshot.ts";

/** A file chooser the page asked for: the frame that asked, in the session that holds it, and the input (none for a picker of the page's script). */
export type ChooserOpened = { sessionId?: string; frameId: string; backendNodeId?: number };

/** How long a command may take before the tab is called unresponsive. */
export const CDP_TIMEOUT_MS = 20_000;
/** How long one picture of the page may take. A page held in a dialog, or one that never paints, gives none. */
export const PICTURE_TIMEOUT_MS = 8_000;
/** The pieces a picture of the whole page comes in: each small enough to be read when it is scaled to what a model takes. */
export const PICTURE_PIECES = 6;
export const PICTURE_PIECE_HEIGHT = 1_600;
/** Pictures of the page, with its size and the part each one shows, in CSS pixels. */
export interface PagePictures {
  width: number;
  height: number;
  parts: { top: number; height: number; data: string }[];
}
const WORLD_NAME = "jai-browser";
/** Requests of these kinds stay open by design, so they never count as the page still loading. */
const LONG_LIVED = new Set(["WebSocket", "EventSource", "Ping"]);
/** Roles whose value is never shown, so their attributes are not looked up. */
const NO_SECRET_ROLES = new Set(["link", "button", "RootWebArea", "WebArea"]);
const hasValue = (node: AxNode) => {
  const value = node.value?.value;
  return value !== undefined && value !== null && value !== "";
};
/** Fields whose attributes say whether they hold a secret. */
const FIELD_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "spinbutton",
  "TextField",
  "ComboBox",
]);
/**
 * Every target the browser announces (a frame of another site, a worker) starts paused, before its first script, and stays so until
 * it is resumed: `Runtime.runIfWaitingForDebugger`. That is what makes the setup of a frame in time for its scripts (see the top).
 */
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
/** The size of a page's layout: the pane's own, in whole pixels. */
export interface ViewportSize {
  width: number;
  height: number;
}
/** The size an agent's page is laid out at when no pane has shown any yet (the first tab of a window that never showed one). */
export const DEFAULT_VIEWPORT: Readonly<ViewportSize> = { width: 1280, height: 800 };
/** The least and the most a page is laid out at, in either direction: a pane squeezed to nothing or a screen of any size gets a page that works. */
export const MIN_VIEWPORT = MIN_SIDE;
export const MAX_VIEWPORT = MAX_SIDE;
/** A size as the page gets it: whole pixels, between `MIN_VIEWPORT` and `MAX_VIEWPORT`. */
export function clampViewport(size: ViewportSize): ViewportSize {
  const clamp = (value: number) =>
    Math.min(MAX_VIEWPORT, Math.max(MIN_VIEWPORT, Math.round(Number.isFinite(value) ? value : 0)));
  return { width: clamp(size.width), height: clamp(size.height) };
}
/** A layout as the page gets it: its size clamped, its device kept. */
export function clampLayout(layout: PageLayout): PageLayout {
  return {
    ...clampViewport(layout),
    ...(layout.device ? { device: layout.device } : {}),
  };
}
/** How long input may take to come back: a page stuck in a native dialog (or a long script) never answers. */
export const INPUT_TIMEOUT_MS = 5_000;
/**
 * Replaces `window.print` in the page's own world, before the page's scripts run (and now, in the current document). A page that is
 * calling print() has frozen its renderer under Electron, so nothing could be done for it afterwards.
 */
const NO_PRINT =
  "(() => { Object.defineProperty(window, 'print', { value: function print() {}, configurable: true, writable: true }); })()";
/** What Chromium says when a frame's target went away while it was being set up: expected, not a failure to report. */
const TARGET_WENT_AWAY = /session with given id|target closed|no target|detached|tab closed/i;
/** How many dialogs of one call are kept to be told; the rest are only counted. */
export const MAX_DIALOGS = 3;
/** What the browser says when a node or a frame (or the world made for it) is not there any more. */
const NODE_OR_FRAME_GONE =
  /no node with given id|could not find node|no frame for given id|frame with the given id|does not belong to the (?:target|document)/i;
/** What the browser says when a command names a session that has gone (its frame was removed, navigated to another process, or crashed). */
const SESSION_GONE = /session with given id/i;
/** How far (in layout pixels) a frame's box may differ from its layout size and still be called untransformed: rounding. */
const TRANSFORM_TOLERANCE_PX = 1.5;
/** How long to wait, and how many times, for the frames around a frame of another process to finish scrolling to it. */
const SCROLL_SETTLE_MS = 50;
const SCROLL_SETTLE_TRIES = 12;
const MAX_FRAMES = 30;
const MAX_FRAME_DEPTH = 4;
const ATTRIBUTE_BATCH = 16;

/**
 * Whether an iframe element's attributes (name, value, name, value ...) make its document's origin opaque: it has a `sandbox`
 * attribute without the `allow-same-origin` token. The attribute only ever restricts the frame, so reading it cannot make one look
 * safer than it is; none of its text is shown.
 */
function opaqueByAttribute(attributes: unknown): boolean {
  if (!Array.isArray(attributes)) return false;
  for (let i = 0; i + 1 < attributes.length; i += 2) {
    if (String(attributes[i]).toLowerCase() !== "sandbox") continue;
    return !String(attributes[i + 1])
      .toLowerCase()
      .split(/\s+/)
      .includes("allow-same-origin");
  }
  return false;
}

/**
 * An input was not sent because the page it was worked out on is not the page the tab holds now: the person took the tab to another
 * page, or the page went to another document of its own, between working the action out and sending it.
 */
export class PageChangedError extends Error {
  constructor() {
    super("the page changed before the input was sent");
    this.name = "PageChangedError";
  }
}

/** The page did not answer input in time: it is stuck (a print dialog it opened, a script that does not end). */
export class PageStuckError extends Error {
  constructor(method: string) {
    super(`the page did not answer ${method}`);
    this.name = "PageStuckError";
  }
}

/** A node resolved in its frame's isolated world: the handle to run page code on, and where it lives. */
export interface NodeHandle {
  /** The scope the ref named it in: the frame's document it was read in (see `isCurrent`). */
  scope?: string;
  objectId: string;
  /** The session that owns the frame: none for the page's own, the frame's own session for a frame in a process of its own. */
  sessionId?: string;
  frameId: string;
  backendNodeId: number;
}

/** What is on top at a point: the node, the frame that holds it and that frame's session (none: the page's own). */
export interface NodeHit {
  sessionId?: string;
  frameId: string;
  backendNodeId: number;
}

/** What a ref resolves to: its node in its own frame's isolated world, or why not. */
export type Resolved = ({ kind: "node" } & NodeHandle) | { kind: "gone" };

/** Where the focus is: the deepest frame it reaches and the element that has it there. */
export type ActiveElement =
  | {
      kind: "element";
      /** The session of the frame (none: the page's own). */
      sessionId?: string;
      frameId: string;
      backendNodeId: number;
      localName: string;
    }
  /** The chain was too deep, or a frame or its session went away while it was followed: the element cannot be named. */
  | { kind: "unknown" }
  /** Nothing in the document has the focus. */
  | { kind: "none" };

/** What one measurement of an element in a frame gives: the point to click, or why not. */
type Measured = (MovePoint & { ok: true }) | Extract<FramePoint, { ok: false }>;

/** Where to click an element in a frame, in the page's layout pixels, or why not. */
export type FramePoint =
  | {
      ok: true;
      x: number;
      y: number;
      /** Where the same point is in the target document's CSS viewport. */
      localX: number;
      localY: number;
      /** Where the point is in the root viewport of the target session. Electron reports this for same-process nested frames. */
      sessionX: number;
      sessionY: number;
      /** Where the point is in each frame of another process between the target's and the page. Electron can report a move there. */
      between?: MovePoint["between"];
      /** A frame of another process is around the element: its frames scroll after the command is answered, so the point can still move. */
      cross: boolean;
      /** Measures the same element again, without scrolling it: where its point is now. */
      recheck: () => Promise<FramePoint>;
    }
  | {
      ok: false;
      reason:
        | "gone"
        | "not-visible"
        | "offscreen"
        | "transformed"
        /** The frames around it were still scrolling when the time to wait ran out: where it is cannot be said. */
        | "moving"
        /** It was somewhere else the last time it was looked at: the point that was found is not where it is any more. */
        | "moved";
    };

export interface DialogRecord {
  type: string;
  message: string;
  /** What was done about it: alert and beforeunload are accepted, confirm and prompt dismissed. */
  handled: "accepted" | "dismissed";
}

/** The page's load and network state, which the waiting rule reads. */
export interface Activity {
  /** The main frame is loading. */
  loading: boolean;
  /** Requests in flight that started less than `staleMs` ago. */
  live: number;
  /** When a request started or finished, or the main frame started or stopped loading, or its address changed. */
  lastAt: number;
}

export interface CdpOptions {
  /** Whether a call of the agent's is running: only then are the page's dialogs answered (and told). Left out, they always are. */
  ownsDialogs?: () => boolean;
  clock: Clock;
  /**
   * Which session of the tab this is (the driver counts them). A frame's navigation count starts again at 0 with each session, so
   * without this a node of the page after a re-attach could get the scope, and so the ref, of a different node before it.
   */
  generation?: number;
  timeoutMs?: number;
  /** Called once when the debugger detaches (the tab closed, or something else took the debugger). */
  onClosed?: (reason: string) => void;
  /** The size the page is laid out at (the pane's, or the last one it had): set when the session attaches. None: the view's own size. */
  viewport?: PageLayout;
}

interface Pending {
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type CdpSession = ReturnType<typeof createCdpSession>;

export function createCdpSession(debuggerLike: DebuggerLike, options: CdpOptions) {
  const { clock } = options;
  const timeoutMs = options.timeoutMs ?? CDP_TIMEOUT_MS;
  /** How long input, and a turn of the input queue, may take: a page stuck in a native dialog (or a long script) never answers. */
  const inputLimitMs = Math.min(timeoutMs, INPUT_TIMEOUT_MS);
  const generation = options.generation ?? 0;
  let closed = false;
  /** Why it closed: what every command that is waiting, and every later one, fails with (`goneText`). */
  let closedWith = "closed";
  let sequence = 0;
  const pending = new Map<number, Pending>();

  // The page: its main frame, how many times each frame has navigated, and the isolated worlds made so far.
  let mainFrameId = "";
  const epochs = new Map<string, number>();
  const worlds = new Map<string, Promise<number>>();
  // Child sessions: sessionId -> the target they belong to, and the session that attached it (none: the page's own; a frame of another
  // site inside a frame of another site is attached by the outer one's session, as measured).
  const children = new Map<string, { targetId: string; type: string; parent?: string }>();
  /** Whether a child session and every session above it are still attached. */
  const sessionAlive = (sessionId: string | undefined): boolean => {
    for (let id = sessionId, hops = 0; id; hops++) {
      const child = children.get(id);
      if (!child || hops > MAX_FRAME_DEPTH + 1) return false;
      id = child.parent;
    }
    return true;
  };

  // Network and loading state.
  // By request id alone: a cross-site frame's document request starts in the page's session and finishes in the frame's own, and
  // request ids are not reused across sessions.
  const inflight = new Map<string, { at: number; sessionId: string }>();
  let ignored = new Set<string>();
  let loading = false;
  let lastAt = clock.now();
  let dialogs: DialogRecord[] = [];
  let dialogsMore = 0;
  /** Asked first of each file chooser the page opens (`takeChooser`). */
  let chooserTaker: ((chooser: ChooserOpened) => boolean) | null = null;
  // What the session did on the agent's behalf or could not set up, for the outcome of the call that sees it.
  let pageNotes: string[] = [];
  const warnings: string[] = [];
  // The input queue and the size the page is laid out at (see the top of this file): the size asked for last, the size the browser has
  // been told, and the override that is queued and has not started (a size asked for meanwhile takes its place).
  let wantedSize: PageLayout | null = options.viewport ? clampLayout(options.viewport) : null;
  let appliedSize: PageLayout | null = null;
  // Touch and a user agent were set for a device, so a size without one has to take them off.
  let deviceSet = false;
  // How much the page is scaled down on screen: what a mouse event's coordinates are multiplied by, since Chromium takes them there.
  let inputScale = 1;
  let queuedSize: Promise<void> | null = null;
  let queueTail: Promise<unknown> = Promise.resolve();

  const frameKey = (sessionId: string | undefined, frameId: string) =>
    `${sessionId ?? ""}|${frameId}`;
  /** Names the document a frame holds now (its session, id and how often it has navigated): the scope of every ref in it. */
  const scopeOf = (sessionId: string | undefined, frameId: string) =>
    `${sessionId ?? ""}|${frameId}|${generation}.${epochs.get(frameKey(sessionId, frameId)) ?? 0}`;
  const touch = () => {
    lastAt = clock.now();
  };

  /** Sends a command and rejects when it takes longer than the timeout or the session closes first. */
  function send<T = any>(
    method: string,
    params?: object,
    sessionId?: string,
    limitMs = timeoutMs,
  ): Promise<T> {
    if (closed) return Promise.reject(new Error(goneText(closedWith)));
    // A child session that is not attached (or that went) is never sent anything: see `Target.detachedFromTarget` below.
    if (sessionId && !sessionAlive(sessionId))
      return Promise.reject(new Error("no session with given id (it is not attached)"));
    return new Promise<T>((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new Error(`the browser did not answer ${method} in ${Math.round(limitMs / 1000)} s`),
        );
      }, limitMs);
      pending.set(id, { reject, timer });
      const settle = (done: () => void) => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        done();
      };
      try {
        // Electron refuses an empty or undefined session id ("Empty session id is not allowed"), and reports the page's own session as
        // an empty string in its events: no session id means the page's.
        (!sessionId
          ? debuggerLike.sendCommand(method, params)
          : debuggerLike.sendCommand(method, params, sessionId)
        ).then(
          (value) => settle(() => resolve(value)),
          (error) => settle(() => reject(error)),
        );
      } catch (error) {
        settle(() => reject(error as Error));
      }
    });
  }

  /** A setup step failed. `child`: a frame that went away while it was being set up is expected, and not reported. */
  function warn(what: string, error: unknown, child = false) {
    const message = String((error as Error | undefined)?.message ?? error);
    if (closed || (child && TARGET_WENT_AWAY.test(message))) return;
    const text = `${what} (${message})`;
    if (!warnings.includes(text)) warnings.push(text);
  }

  function handleDialog(params: any, sessionId: string | undefined) {
    // Between calls the page is an ordinary one: what it asks is JAI's to answer (browser.ts `pageDialog`), and a question before it is left
    // is Electron's (it stays, as with no debugger: measured).
    if (options.ownsDialogs && !options.ownsDialogs()) return;
    const accept = params.type === "alert" || params.type === "beforeunload";
    // A page can open dialogs without end: the call shows the first few and how many more there were.
    if (dialogs.length < MAX_DIALOGS)
      dialogs.push({
        type: String(params.type),
        message: String(params.message ?? ""),
        handled: accept ? "accepted" : "dismissed",
      });
    else dialogsMore++;
    // Unhandled, a dialog that is showing freezes the page and every input command after it never returns. One Electron already closed
    // (alert and confirm in an agent's view) answers "No dialog is showing".
    send("Page.handleJavaScriptDialog", { accept }, sessionId).catch(() => {});
  }

  /** Whether the frame's document that a scope names (the one a ref was read in) is the one the frame holds now. */
  function isCurrent(scope: string): boolean {
    const [scopeSession, frameId, version] = scope.split("|");
    return (
      version === `${generation}.${epochs.get(frameKey(scopeSession || undefined, frameId)) ?? 0}`
    );
  }

  /** A frame's isolated world: made on demand, and again after the frame navigates. */
  function worldFor(sessionId: string | undefined, frameId: string): Promise<number> {
    const key = frameKey(sessionId, frameId);
    let world = worlds.get(key);
    if (!world) {
      world = send<{ executionContextId: number }>(
        "Page.createIsolatedWorld",
        { frameId, worldName: WORLD_NAME },
        sessionId,
      ).then((r) => r.executionContextId);
      worlds.set(key, world);
      world.catch(() => {
        if (worlds.get(key) === world) worlds.delete(key);
      });
    }
    return world;
  }

  /**
   * A target the browser announced, which it holds paused until `Runtime.runIfWaitingForDebugger`. Its own turn of the event loop,
   * never the announcement's (see the top). A frame gets everything it needs before its first script (the network, the page, the
   * print replacement, the file chooser interception, and the same wait for the frames inside it), and the resume goes out in the same
   * turn with no await between them: a session runs its commands in the order they were sent, so the resume cannot overtake them, and
   * a command that fails or never answers cannot keep the frame paused. What does not have to be there before the scripts comes after
   * the resume. Any other target (a worker, and a kind this code has never seen) is resumed first, whatever it is, and then let go.
   */
  function setUpTarget(sessionId: string, type: string) {
    if (closed || !children.has(sessionId)) return;
    const frame = type === "iframe";
    /** One command to this target; a failure is reported (a target that went away meanwhile is not a failure), never thrown. */
    const step = (method: string, params: object | undefined, what: string) =>
      send(method, params, sessionId).catch((error) => warn(what, error, true));
    const SET_UP = "a frame could not be set up";
    if (frame) {
      // The network first: the child document's request is the one the load wait would otherwise hang on.
      step("Network.enable", undefined, SET_UP);
      step("Page.enable", undefined, SET_UP);
      // A frame's own process can call print() or open a file chooser too: both before its first script.
      step(
        "Page.addScriptToEvaluateOnNewDocument",
        { source: NO_PRINT, runImmediately: true },
        SET_UP,
      );
      step("Page.setInterceptFileChooserDialog", { enabled: true }, SET_UP);
      // The frames inside it start paused as well (a nested frame of another site is announced to this session). Without this the
      // frames inside it are neither paused nor given the print replacement, which is told, not hidden.
      step(
        "Target.setAutoAttach",
        AUTO_ATTACH,
        "a frame could not be prepared: the frames inside it are not guarded against print() and file choosers",
      );
    }
    // A frame of another site keeps the Mac's pixel ratio (Chromium refuses the override there), but takes the touch and the user agent.
    if (frame && wantedSize?.device)
      for (const [method, params] of frameDevice(wantedSize.device)) step(method, params, SET_UP);
    send("Runtime.runIfWaitingForDebugger", undefined, sessionId)
      .catch((error) => warn("a frame could not be started", error, true))
      .then(() => {
        if (closed || !children.has(sessionId)) return;
        if (!frame) {
          // On the session that announced it: a worker of a frame of another site is announced to that frame's session, and the page's
          // own does not know it ("No session with given id": the worker would stay attached, and in `children`).
          send("Target.detachFromTarget", { sessionId }, children.get(sessionId)?.parent).catch(
            () => {},
          );
          return;
        }
        step("DOM.enable", undefined, SET_UP);
        step("Accessibility.enable", undefined, SET_UP);
        step(
          "Emulation.setFocusEmulationEnabled",
          { enabled: true },
          "a frame could not be made to believe it has focus",
        );
      });
  }

  function onMessage(_event: unknown, method: string, params: any, eventSession?: string) {
    // Electron gives the page's own session as "".
    const sessionId = eventSession || undefined;
    switch (method) {
      case "Network.requestWillBeSent": {
        if (LONG_LIVED.has(params.type)) break;
        const key = String(params.requestId);
        if (ignored.has(key)) break;
        inflight.set(key, { at: clock.now(), sessionId: sessionId ?? "" });
        touch();
        break;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed": {
        const key = String(params.requestId);
        ignored.delete(key);
        if (inflight.delete(key)) touch();
        break;
      }
      case "Page.frameStartedLoading":
        if (!sessionId && (!mainFrameId || params.frameId === mainFrameId)) {
          loading = true;
          touch();
        }
        break;
      case "Page.frameStoppedLoading":
        if (!sessionId && (!mainFrameId || params.frameId === mainFrameId)) {
          loading = false;
          touch();
        }
        break;
      case "Page.frameNavigated": {
        const frame = params.frame;
        const key = frameKey(sessionId, frame.id);
        epochs.set(key, (epochs.get(key) ?? 0) + 1);
        worlds.delete(key);
        if (!sessionId && !frame.parentId) {
          mainFrameId = frame.id;
          touch();
        }
        // The world is made now, not at the first use: the page that just committed is the one the next call reads.
        worldFor(sessionId, frame.id).catch(() => {});
        break;
      }
      case "Page.navigatedWithinDocument":
        touch();
        break;
      case "Page.frameDetached": {
        // Removed from the page, or moved to a process of its own (a swap): either way the document its refs name is no longer here.
        const key = frameKey(sessionId, params.frameId);
        epochs.set(key, (epochs.get(key) ?? 0) + 1);
        worlds.delete(key);
        break;
      }
      case "Page.javascriptDialogOpening":
        handleDialog(params, sessionId);
        break;
      case "Page.fileChooserOpened": {
        // An upload's click asked for it: the files go to its input, and there is nothing to tell.
        if (
          chooserTaker?.({
            ...(sessionId ? { sessionId } : {}),
            frameId: String(params.frameId ?? ""),
            backendNodeId: params.backendNodeId,
          })
        )
          break;
        // The user may be able to choose in this tab (browser-chooser.ts); a chooser that is never opened (a folder, a picker of the page's
        // script, which has no input behind it) is not available to anyone.
        const note =
          params.backendNodeId === undefined || params.unavailable === true
            ? "a file chooser was requested and not opened: file upload is not available"
            : "a file chooser was requested and not opened: to give it files, use upload on what opened it; or the user can choose in this tab";
        if (!pageNotes.includes(note)) pageNotes.push(note);
        break;
      }
      case "Target.attachedToTarget": {
        const info = params.targetInfo ?? {};
        children.set(params.sessionId, {
          targetId: info.targetId,
          type: info.type,
          parent: sessionId,
        });
        // Nothing is sent from inside this callback: the browser is still announcing the target, a resume sent now is lost (the frame
        // stays paused for good) and a detach of a worker crashes the app. It goes out one turn of the event loop later.
        const attachedSession = String(params.sessionId);
        const type = String(info.type);
        setImmediate(() => setUpTarget(attachedSession, type));
        break;
      }
      case "Target.detachedFromTarget": {
        // The rule, measured (Electron 45.5, the review's probes, four methods): a command sent to a child session from inside its own
        // `Target.detachedFromTarget` callback, or from a microtask of it, ends the whole app (SIGBUS); one sent a turn of the event loop
        // later is a clean error. So the session is taken out of `children` here, at once, and `send` refuses a session that is not in it:
        // nothing a settled command goes on to do can reach the session, now or in a microtask.
        // The session and every session it attached (a frame of another site inside it): they go with it, even when the browser tells
        // only of the outer one, so nothing is sent to a session that is gone.
        const gone = new Set([params.sessionId]);
        for (let grew = true; grew;) {
          grew = false;
          for (const [id, child] of children)
            if (!gone.has(id) && child.parent !== undefined && gone.has(child.parent)) {
              gone.add(id);
              grew = true;
            }
        }
        for (const id of gone) children.delete(id);
        for (const [key, request] of inflight)
          if (gone.has(request.sessionId)) inflight.delete(key);
        for (const key of worlds.keys()) if (gone.has(key.split("|")[0])) worlds.delete(key);
        break;
      }
    }
  }

  function close(reason = "closed") {
    if (closed) return;
    closed = true;
    closedWith = reason;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error(goneText(reason)));
    }
    pending.clear();
    debuggerLike.removeListener("message", onMessage);
    debuggerLike.removeListener("detach", onDetach);
    try {
      if (debuggerLike.isAttached()) debuggerLike.detach();
    } catch {
      /* already detached */
    }
    options.onClosed?.(reason);
  }

  const onDetach = (_event: unknown, reason: string) => close(String(reason));

  async function attach() {
    debuggerLike.attach("1.3");
    debuggerLike.on("message", onMessage);
    debuggerLike.on("detach", onDetach);
    try {
      // No Runtime.enable: see the top of this file.
      for (const domain of ["Page", "DOM", "Network", "Accessibility"])
        await send(`${domain}.enable`);
      // Without these two a click or a script can open a native panel (and freeze the page behind it): the tab is not driven.
      await send("Page.setInterceptFileChooserDialog", { enabled: true });
      await send("Page.addScriptToEvaluateOnNewDocument", {
        source: NO_PRINT,
        runImmediately: true,
      });
      await send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch((error) =>
        warn(
          "the page could not be made to believe it has focus; it may stop updating while it is not shown",
          error,
        ),
      );
      await send("Target.setAutoAttach", AUTO_ATTACH);
      const tree = await send("Page.getFrameTree");
      mainFrameId = tree.frameTree.frame.id;
      touch();
      // Whatever size was asked for last by now: one asked for while the session attached is not overtaken by the one it started with.
      if (wantedSize) await applyViewport();
    } catch (error) {
      close("attach failed");
      throw error;
    }
  }

  /* ---------- Reading the page ---------- */

  /**
   * The accessibility tree of the page and of every frame in it. Each frame is fetched by its frame id, from the session that owns
   * it: a cross-site frame lives in a session of its own. `cancelled` is asked before every command, so a call that was stopped sends
   * nothing more.
   */
  async function collectAx(cancelled: () => boolean = () => false): Promise<AxCapture> {
    const guarded = <T>(method: string, params?: object, sessionId?: string): Promise<T> => {
      if (cancelled()) return Promise.reject(new Error("stopped"));
      return send<T>(method, params, sessionId);
    };
    const tree = await guarded<any>("Page.getFrameTree");
    // Every frame's address, from the frame tree of the session that holds it: the page's own tree has none of the frames of another
    // process, and a child session's tree has its own frame and the frames inside it.
    const urls = new Map<string, string>();
    const walk = (node: any) => {
      urls.set(node.frame.id, node.frame.url ?? "");
      for (const child of node.childFrames ?? []) walk(child);
    };
    walk(tree.frameTree);
    mainFrameId = tree.frameTree.frame.id;

    const frames: Record<string, AxFrame> = {};
    let count = 0;
    // Frames the page has and the snapshot does not show: the result says the page is partial.
    let unread = 0;
    /**
     * `own` is true when the frame is the root of its session (the page's, or a cross-site frame's own session). `opaque`: the
     * element that holds the frame says it is sandboxed without its origin.
     */
    const collect = async (
      frameId: string,
      sessionId: string | undefined,
      own: boolean,
      key: string,
      depth: number,
      opaque = false,
    ): Promise<void> => {
      let result: { nodes: AxNode[] };
      let owner = sessionId;
      let root = own;
      try {
        result = await guarded(
          "Accessibility.getFullAXTree",
          root ? undefined : { frameId },
          owner,
        );
      } catch (error) {
        // Not in this session's process: it is a frame of its own, with a session named by its target.
        const frameSession = [...children].find(([, child]) => child.targetId === frameId)?.[0];
        if (!frameSession || frameSession === owner || cancelled()) throw error;
        owner = frameSession;
        root = true;
        result = await guarded("Accessibility.getFullAXTree", undefined, owner);
        // Its address (and its descendants') is in its own session's frame tree.
        walk((await guarded<any>("Page.getFrameTree", undefined, owner)).frameTree);
      }
      const frame: AxFrame = {
        scope: scopeOf(owner, frameId),
        url: urls.get(frameId) ?? "",
        nodes: result.nodes,
        iframes: {},
        attributes: {},
        unchecked: [],
        ...(opaque ? { opaque: true } : {}),
      };
      frames[key] = frame;
      const fields: AxNode[] = [];
      const iframes: AxNode[] = [];
      for (const node of result.nodes) {
        if (node.ignored || node.backendDOMNodeId === undefined) continue;
        const role = String(node.role?.value ?? "");
        if (role === "Iframe" || role === "iframe") iframes.push(node);
        // Every field, and any other node that carries a value: a page can give a password input another role.
        else if (FIELD_ROLES.has(role) || (!NO_SECRET_ROLES.has(role) && hasValue(node)))
          fields.push(node);
      }
      for (let i = 0; i < fields.length; i += ATTRIBUTE_BATCH)
        await Promise.all(
          fields.slice(i, i + ATTRIBUTE_BATCH).map(async (node) => {
            try {
              const described = await guarded<any>(
                "DOM.describeNode",
                { backendNodeId: node.backendDOMNodeId },
                owner,
              );
              if (described.node?.attributes)
                frame.attributes[String(node.backendDOMNodeId)] = described.node.attributes;
            } catch (error) {
              if (cancelled()) throw error;
              // The field went away while the tree was read. Its attributes are what say whether it is a secret: without them its
              // value is not shown (the renderer does not read a missing answer as "safe").
              frame.unchecked!.push(String(node.backendDOMNodeId));
            }
          }),
        );
      if (depth >= MAX_FRAME_DEPTH) {
        unread += iframes.length;
        return;
      }
      for (const [index, node] of iframes.entries()) {
        if (count >= MAX_FRAMES) {
          unread += iframes.length - index;
          break;
        }
        let childId: string | undefined;
        let sandboxed = false;
        try {
          const described = (
            await guarded<any>("DOM.describeNode", { backendNodeId: node.backendDOMNodeId }, owner)
          ).node;
          childId = described?.frameId;
          sandboxed = opaqueByAttribute(described?.attributes);
        } catch (error) {
          if (cancelled()) throw error;
          // The frame is there and cannot be entered: it is left out, and the result says the page is partial.
          unread++;
          continue;
        }
        if (!childId) continue;
        const childKey = "f" + ++count;
        frame.iframes[String(node.backendDOMNodeId)] = childKey;
        try {
          // Its own element's sandbox only: the frames inside a sandboxed frame are sandboxed too, and the renderer carries that down.
          await collect(childId, owner, false, childKey, depth + 1, sandboxed);
        } catch (error) {
          if (cancelled()) throw error;
          delete frame.iframes[String(node.backendDOMNodeId)];
          unread++;
        }
      }
    };
    await collect(mainFrameId, undefined, true, "main", 0);
    return { root: "main", frames, unreadFrames: unread };
  }

  /**
   * Code in a frame's isolated world: the page's own scripts cannot see it, and it sees the page's DOM. `objectGroup` names the remote
   * object a call that does not return by value leaves behind, so the caller can release it.
   */
  async function evaluate(
    frame: { sessionId?: string; frameId: string },
    expression: string,
    returnByValue = true,
    objectGroup?: string,
  ): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      const contextId = await worldFor(frame.sessionId, frame.frameId);
      try {
        const result = await send<any>(
          "Runtime.evaluate",
          {
            expression,
            contextId,
            returnByValue,
            awaitPromise: true,
            ...(objectGroup ? { objectGroup } : {}),
          },
          frame.sessionId,
        );
        if (result.exceptionDetails)
          throw new Error(
            "page: " +
              (result.exceptionDetails.exception?.description ?? result.exceptionDetails.text),
          );
        return returnByValue ? result.result.value : result.result;
      } catch (error) {
        // The frame navigated since the world was made: make it again, once.
        if (
          attempt === 0 &&
          /Cannot find context|context with specified id/i.test(String((error as Error).message))
        ) {
          worlds.delete(frameKey(frame.sessionId, frame.frameId));
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * The node a ref names, resolved in the isolated world of the frame that holds it (a node is wrapped in the world it is resolved in,
   * so a frame's node needs its own frame's world: a frame from another origin cannot be reached through its parent's), in the session
   * that owns the frame. `gone` when its document is not the one the page has now (the frame navigated or was removed since the ref
   * was issued, or the debugger was attached again), when the session that owned its frame (or one above it) is gone, or when the
   * browser no longer has the node. A node that was removed from the page can still resolve: the page-side code checks `isConnected`.
   */
  async function resolveNode(target: RefTarget, objectGroup: string): Promise<Resolved> {
    const [scopeSession, frameId] = target.scope.split("|");
    const sessionId = scopeSession || undefined;
    if (!isCurrent(target.scope)) return { kind: "gone" };
    if (!sessionAlive(sessionId)) return { kind: "gone" };
    for (let attempt = 0; ; attempt++) {
      try {
        const executionContextId = await worldFor(sessionId, frameId);
        const result = await send<{ object: { objectId?: string } }>(
          "DOM.resolveNode",
          { backendNodeId: target.backendNodeId, executionContextId, objectGroup },
          sessionId,
        );
        return result.object.objectId
          ? {
              kind: "node",
              scope: target.scope,
              objectId: result.object.objectId,
              ...(sessionId ? { sessionId } : {}),
              frameId,
              backendNodeId: target.backendNodeId,
            }
          : { kind: "gone" };
      } catch (error) {
        const message = String((error as Error).message);
        // The node is not there, or the frame (or its session) that held it is not.
        if (NODE_OR_FRAME_GONE.test(message) || SESSION_GONE.test(message)) return { kind: "gone" };
        // The frame navigated since the world was made: make it again, once.
        if (attempt === 0 && /Cannot find context|context with specified id/i.test(message)) {
          worlds.delete(frameKey(sessionId, frameId));
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * A function run with `this` set to a node that was resolved earlier (in the session that holds it). `objects` are more nodes
   * resolved in the same world, passed as arguments after `args`.
   */
  async function callFunctionOn(
    objectId: string,
    functionDeclaration: string,
    args: unknown[] = [],
    sessionId?: string,
    objects: string[] = [],
  ): Promise<any> {
    const result = await send<any>(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration,
        arguments: [
          ...args.map((value) => ({ value })),
          ...objects.map((handle) => ({ objectId: handle })),
        ],
        returnByValue: true,
        awaitPromise: true,
      },
      sessionId,
    );
    if (result.exceptionDetails)
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
      );
    return result.result.value;
  }

  /** The node a function of the page returns, as a handle in the same session; null when it returns none. */
  async function nodeFrom(
    objectId: string,
    functionDeclaration: string,
    sessionId: string | undefined,
    objectGroup: string,
  ): Promise<string | null> {
    try {
      const result = await send<any>(
        "Runtime.callFunctionOn",
        { objectId, functionDeclaration, returnByValue: false, objectGroup },
        sessionId,
      );
      const id = result.exceptionDetails ? undefined : result.result?.objectId;
      return typeof id === "string" ? id : null;
    } catch (error) {
      if (handleGone(error)) return null;
      throw error;
    }
  }
  /**
   * The node a function of the page returns for `node`, as a handle of its own: in the same frame and session (the function must return
   * an element of the node's own document or of a shadow root in it). Null when it returns none, or the node went away.
   */
  async function nodeInside(
    node: NodeHandle,
    functionDeclaration: string,
    objectGroup: string,
  ): Promise<NodeHandle | null> {
    const objectId = await nodeFrom(
      node.objectId,
      functionDeclaration,
      node.sessionId,
      objectGroup,
    );
    if (!objectId) return null;
    try {
      const described = await send<{ node: { backendNodeId: number } }>(
        "DOM.describeNode",
        { objectId },
        node.sessionId,
      );
      return {
        ...(node.scope !== undefined ? { scope: node.scope } : {}),
        objectId,
        ...(node.sessionId ? { sessionId: node.sessionId } : {}),
        frameId: node.frameId,
        backendNodeId: described.node.backendNodeId,
      };
    } catch (error) {
      if (handleGone(error)) return null;
      throw error;
    }
  }
  /** What the browser says when an object, its world, its frame or its session is not there any more. */
  const handleGone = (error: unknown) => {
    const message = String((error as Error).message);
    return (
      NODE_OR_FRAME_GONE.test(message) ||
      SESSION_GONE.test(message) ||
      /object with given id|cannot find context|context with specified id/i.test(message)
    );
  };

  /** Puts files (absolute paths) in a file input, as if they had been chosen: the page hears `input` and `change`. False when the input is gone. */
  async function setFiles(
    objectId: string,
    files: string[],
    sessionId: string | undefined,
  ): Promise<boolean> {
    try {
      await send("DOM.setFileInputFiles", { files, objectId }, sessionId);
      return true;
    } catch (error) {
      if (handleGone(error)) return false;
      throw error;
    }
  }

  /** A node as a handle, resolved in the world of its frame (the node must belong to that frame, in that session). */
  async function resolveIn(
    sessionId: string | undefined,
    frameId: string,
    backendNodeId: number,
    objectGroup: string,
  ): Promise<NodeHandle | null> {
    const resolved = await resolveNode(
      {
        scope: `${sessionId ?? ""}|${frameId}|${generation}.${epochs.get(frameKey(sessionId, frameId)) ?? 0}`,
        backendNodeId,
      },
      objectGroup,
    );
    return resolved.kind === "node" ? resolved : null;
  }

  /**
   * Frees the remote objects a call left behind, in every session it may have made some in: the page's own and each child's (an object
   * id means something only in the session that made it). Cleanup only: a session that is gone has nothing to free.
   */
  function releaseObjects(objectGroup: string): void {
    for (const sessionId of [undefined, ...[...children.keys()].filter(sessionAlive)])
      send("Runtime.releaseObjectGroup", { objectGroup }, sessionId).catch(() => {});
  }

  /* ---------- Frames: where the focus is, where to click ---------- */

  /** The child session that holds the frame with this id (a frame in a process of its own is the root of its session), if any. */
  const sessionOfFrame = (frameId: string): string | undefined =>
    [...children].find(([, child]) => child.targetId === frameId)?.[0];

  /**
   * Where the focus is, followed from the page's own document down through the frames it passes (a frame's element is the active
   * element of its parent): the deepest frame and the element that has the focus there. Each step goes through the browser (the node's
   * description names the frame it holds), never through a frame's own document: a frame from another origin has no reachable one.
   * A frame in a process of its own is followed into its own session.
   */
  async function activeElement(
    objectGroup: string,
    cancelled: () => boolean = () => false,
  ): Promise<ActiveElement> {
    let frameId = mainFrameId;
    let sessionId: string | undefined;
    for (let depth = 0; depth <= MAX_FRAME_DEPTH + 1; depth++) {
      if (cancelled()) throw new Error("stopped");
      let active: any;
      let node: any;
      try {
        active = await evaluate({ sessionId, frameId }, ACTIVE_ELEMENT, false, objectGroup);
        if (!active?.objectId) return { kind: "none" };
        if (cancelled()) throw new Error("stopped");
        node = (
          await send<{ node: any }>("DOM.describeNode", { objectId: active.objectId }, sessionId)
        ).node;
      } catch (error) {
        // A frame (or a session) that went away while the walk was in it holds no focus any more.
        const message = String((error as Error).message);
        if (NODE_OR_FRAME_GONE.test(message) || SESSION_GONE.test(message))
          return { kind: "unknown" };
        throw error;
      }
      if (node.frameId === undefined)
        return {
          kind: "element",
          ...(sessionId ? { sessionId } : {}),
          frameId,
          backendNodeId: node.backendNodeId,
          localName: String(node.localName ?? ""),
        };
      // A frame of another process is followed into its own session, where it is the root.
      const inner = sessionOfFrame(node.frameId);
      if (inner) {
        if (!sessionAlive(inner)) return { kind: "unknown" };
        sessionId = inner;
      }
      frameId = node.frameId;
    }
    return { kind: "unknown" };
  }

  /** The smallest upright box around a quad (eight numbers: x and y of its four corners). */
  const BOX = (quad: number[]) => {
    const xs = [quad[0], quad[2], quad[4], quad[6]];
    const ys = [quad[1], quad[3], quad[5], quad[7]];
    return {
      left: Math.min(...xs),
      right: Math.max(...xs),
      top: Math.min(...ys),
      bottom: Math.max(...ys),
    };
  };
  const quadArea = (quad: number[]) => {
    let sum = 0;
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      sum += quad[2 * i] * quad[2 * j + 1] - quad[2 * j] * quad[2 * i + 1];
    }
    return Math.abs(sum) / 2;
  };

  /**
   * One frame on the way from an element up to the page: the frame, the session it is in, and the element of its parent's document
   * that holds it (with the session that element is in). `cross` when the frame is the root of a session of its own: its coordinates
   * are its own viewport's, and the box of its element gives the offset that turns them into its parent's.
   */
  interface ChainEntry {
    frameId: string;
    sessionId?: string;
    owner?: { backendNodeId: number; sessionId?: string };
    cross: boolean;
  }

  /**
   * The frames from `frameId` (in `sessionId`) up to the page's main frame, innermost first, and the element that holds each in its
   * parent's document. Within one session the frame tree of that session gives the parents; at the root of a child session the
   * parent is the frame its attach event named, in the session that attached it. Null when a frame is not where it was (it went away).
   */
  async function frameChain(
    frameId: string,
    sessionId: string | undefined,
    cancelled: () => boolean = () => false,
  ): Promise<ChainEntry[] | null> {
    const chain: ChainEntry[] = [];
    let id = frameId;
    let session = sessionId;
    for (;;) {
      if (cancelled()) throw new Error("stopped");
      if (session && !sessionAlive(session)) return null;
      const tree = await send<any>("Page.getFrameTree", undefined, session);
      const parents = new Map<string, string | undefined>();
      const walk = (node: any, parent?: string) => {
        parents.set(node.frame.id, parent);
        for (const child of node.childFrames ?? []) walk(child, node.frame.id);
      };
      walk(tree.frameTree);
      const root = tree.frameTree.frame.id;
      if (!session) mainFrameId = root;
      // Up within this session, to its root.
      while (id !== root) {
        if (!parents.has(id) || chain.length > MAX_FRAME_DEPTH + 1) return null;
        if (cancelled()) throw new Error("stopped");
        const owner = await send<{ backendNodeId: number }>(
          "DOM.getFrameOwner",
          { frameId: id },
          session,
        );
        chain.push({
          frameId: id,
          sessionId: session,
          owner: { backendNodeId: owner.backendNodeId, sessionId: session },
          cross: false,
        });
        id = parents.get(id)!;
      }
      if (!session) {
        chain.push({ frameId: id, cross: false });
        return chain;
      }
      // The root of a child session: its parent is in the session that attached it.
      const parentFrame = tree.frameTree.frame.parentId as string | undefined;
      const parentSession = children.get(session)?.parent;
      if (!parentFrame || chain.length > MAX_FRAME_DEPTH + 1) return null;
      if (cancelled()) throw new Error("stopped");
      const owner = await send<{ backendNodeId: number }>(
        "DOM.getFrameOwner",
        { frameId: id },
        parentSession,
      );
      chain.push({
        frameId: id,
        sessionId: session,
        owner: { backendNodeId: owner.backendNodeId, sessionId: parentSession },
        cross: true,
      });
      id = parentFrame;
      session = parentSession;
    }
  }

  /** Whether a box model's border quad is the box laid out as it is, untransformed: axis-aligned, upright, and of the layout size. */
  function upright(model: { border: number[]; width: number; height: number }): boolean {
    const [x0, y0, x1, y1, x2, y2, x3, y3] = model.border;
    const near = (a: number, b: number) => Math.abs(a - b) <= TRANSFORM_TOLERANCE_PX;
    return (
      near(y0, y1) &&
      near(x1, x2) &&
      near(y2, y3) &&
      near(x3, x0) &&
      near(x1 - x0, model.width) &&
      near(y3 - y0, model.height)
    );
  }

  /**
   * Where to click an element of a frame, in the layout pixels of the page's viewport: the element is scrolled into view by the
   * browser in its own session (which scrolls the frames around it too, through every process), then measured: its box in its own
   * session's viewport, after all the scrolling; then, frame by frame outward, the box of the element that holds each frame, in the
   * session that element is in. A frame in the same process as the one around it is already measured in the same viewport, so only
   * its inside clips; at the root of a session of its own, the content box of its element (inside its border and padding) is where
   * the frame's viewport starts, so its origin is added to everything measured so far, and the content box clips. The viewport clips
   * last, in the page's own. The middle of what is left is the point. A frame that is scaled, rotated or flipped (the box of its
   * element is not its layout size, upright) is refused: where a click lands in it is not what its own geometry says.
   */
  async function framePoint(
    target: { frameId: string; sessionId?: string; backendNodeId: number },
    cancelled: () => boolean = () => false,
  ): Promise<FramePoint> {
    const guarded = async <T>(method: string, params: object, sessionId?: string): Promise<T> => {
      if (cancelled()) throw new Error("stopped");
      return send<T>(method, params, sessionId);
    };
    /** The element's box and every frame's, as they are now: the point to click, or why not. */
    const measure = async (chain: ChainEntry[]): Promise<Measured> => {
      const quads = (
        await guarded<{ quads: number[][] }>(
          "DOM.getContentQuads",
          { backendNodeId: target.backendNodeId },
          target.sessionId,
        )
      ).quads;
      // The first part of the element with some area: an inline element has one per line.
      const quad = quads.find((q) => q.length === 8 && quadArea(q) > 0);
      if (!quad) return { ok: false, reason: "not-visible" };
      let area = BOX(quad);
      let offsetX = 0;
      let offsetY = 0;
      let sessionOffsetX = 0;
      let sessionOffsetY = 0;
      // The sum so far at each crossing from one process's frame into the one around it; the last is the page.
      const crossed: { x: number; y: number }[] = [];
      // Within one session the quads share its root viewport. A non-root target document uses
      // its immediate frame's content origin; crossing sessions adds each outer origin.
      let immediateFrame = true;
      for (const { owner, cross } of chain) {
        if (!owner) continue;
        const { model } = await guarded<{
          model: { content: number[]; border: number[]; width: number; height: number };
        }>("DOM.getBoxModel", { backendNodeId: owner.backendNodeId }, owner.sessionId);
        if (!upright(model)) return { ok: false, reason: "transformed" };
        const inside = BOX(model.content);
        if (cross || immediateFrame) {
          offsetX += inside.left;
          offsetY += inside.top;
        }
        immediateFrame = false;
        if (cross) {
          sessionOffsetX += inside.left;
          sessionOffsetY += inside.top;
          crossed.push({ x: sessionOffsetX, y: sessionOffsetY });
          area = {
            left: area.left + inside.left,
            right: area.right + inside.left,
            top: area.top + inside.top,
            bottom: area.bottom + inside.top,
          };
        }
        area = {
          left: Math.max(area.left, inside.left),
          top: Math.max(area.top, inside.top),
          right: Math.min(area.right, inside.right),
          bottom: Math.min(area.bottom, inside.bottom),
        };
      }
      // What the page's viewport shows of it, as it is laid out now (the pane's size, which a person can change: nothing here assumes one).
      const { cssLayoutViewport: shown } = await guarded<{
        cssLayoutViewport: { clientWidth: number; clientHeight: number };
      }>("Page.getLayoutMetrics", {});
      area = {
        left: Math.max(area.left, 0),
        top: Math.max(area.top, 0),
        right: Math.min(area.right, shown.clientWidth),
        bottom: Math.min(area.bottom, shown.clientHeight),
      };
      if (area.right <= area.left || area.bottom <= area.top)
        return { ok: false, reason: "offscreen" };
      const x = (area.left + area.right) / 2;
      const y = (area.top + area.bottom) / 2;
      return {
        ok: true,
        x,
        y,
        localX: x - offsetX,
        localY: y - offsetY,
        sessionX: x - sessionOffsetX,
        sessionY: y - sessionOffsetY,
        ...(crossed.length > 1 && {
          between: crossed.slice(0, -1).map((at) => ({
            x: x - sessionOffsetX + at.x,
            y: y - sessionOffsetY + at.y,
          })),
        }),
      };
    };
    /** What an error of the browser means for the point: the element or its frame is not there, or it has no box. */
    const refusal = (error: unknown): FramePoint => {
      const message = String((error as Error).message);
      if (/layout object|could not compute/i.test(message))
        return { ok: false, reason: "not-visible" };
      if (NODE_OR_FRAME_GONE.test(message) || SESSION_GONE.test(message))
        return { ok: false, reason: "gone" };
      throw error;
    };
    try {
      const chain = await frameChain(target.frameId, target.sessionId, cancelled);
      if (!chain) return { ok: false, reason: "gone" };
      const cross = chain.some((entry) => entry.cross);
      /** The point as measured, with the means to measure it again (what the driver does just before it clicks). */
      const found = (point: Measured): FramePoint =>
        point.ok
          ? {
              ...point,
              cross,
              recheck: async () => {
                try {
                  return found(await measure(chain));
                } catch (error) {
                  return refusal(error);
                }
              },
            }
          : point;
      await guarded(
        "DOM.scrollIntoViewIfNeeded",
        { backendNodeId: target.backendNodeId },
        target.sessionId,
      );
      let point = await measure(chain);
      // The scrolling of the frames around a frame of another process goes out one process at a time (each scrolls after it hears from
      // the one inside it), and the command is answered when the element's own frame has scrolled: measured at once, the boxes of the
      // frames around it are where they were. So it is measured again, until two measurements agree (and the element is in view). When
      // the time runs out with the last two still apart, where the element is cannot be said, and nothing may be clicked on a guess.
      if (cross) {
        let agreed = false;
        for (let tries = 0; tries < SCROLL_SETTLE_TRIES; tries++) {
          if (cancelled()) throw new Error("stopped");
          await clock.sleep(SCROLL_SETTLE_MS);
          const next = await measure(chain);
          agreed =
            next.ok && point.ok
              ? Math.abs(next.x - point.x) < 0.5 &&
                Math.abs(next.y - point.y) < 0.5 &&
                Math.abs(next.localX - point.localX) < 0.5 &&
                Math.abs(next.localY - point.localY) < 0.5 &&
                Math.abs(next.sessionX - point.sessionX) < 0.5 &&
                Math.abs(next.sessionY - point.sessionY) < 0.5
              : !next.ok && !point.ok && next.reason === point.reason;
          point = next;
          // Two that agree end it: on a point, or on a refusal that more scrolling would not change (`offscreen` is the one that waits).
          if (agreed && (point.ok || point.reason !== "offscreen")) break;
        }
        if (!agreed) return { ok: false, reason: "moving" };
      }
      return found(point);
    } catch (error) {
      return refusal(error);
    }
  }

  /**
   * Whether the focus stopped above a frame, never having entered it: `active` is an element of a frame that holds the frame (the
   * node's own frame chain is the proof) and it is nothing the page put the focus on: the body (nothing has it there) or the element
   * that holds the frame itself. A field of the page that has the focus is not that: the page may have taken the focus back, and
   * that is not worked around. Said of a frame in a process of its own by the driver, which then moves the focus into the frame with
   * a click.
   */
  async function focusStoppedAbove(
    active: ActiveElement,
    target: { frameId: string; sessionId?: string },
    cancelled: () => boolean = () => false,
  ): Promise<boolean> {
    if (active.kind !== "element") return false;
    let chain: ChainEntry[] | null;
    try {
      chain = await frameChain(target.frameId, target.sessionId, cancelled);
    } catch (error) {
      // A frame or session that went away while its chain was read: the focus cannot be placed above it, and the caller refuses.
      const message = String((error as Error).message);
      if (NODE_OR_FRAME_GONE.test(message) || SESSION_GONE.test(message)) return false;
      throw error;
    }
    if (!chain || chain.length < 2) return false;
    const [own, parent] = chain;
    const above = chain
      .slice(1)
      .some((entry) => entry.frameId === active.frameId && entry.sessionId === active.sessionId);
    if (!above) return false;
    const onOwnElement =
      own.owner !== undefined &&
      active.frameId === parent.frameId &&
      active.sessionId === own.owner.sessionId &&
      active.backendNodeId === own.owner.backendNodeId;
    return active.localName === "body" || active.localName === "html" || onOwnElement;
  }

  /**
   * What is on top at a point of the page's viewport (the innermost node, in whatever frame of whatever process holds it), as a click
   * would find it. `DOM.getNodeForLocation` takes its point in the page's coordinates, not the viewport's (measured, Electron 45.5: in a
   * page scrolled by 300 px, a point 100 px from the top of the viewport found nothing, and one 300 px further down found what the
   * viewport shows at 100 px), so the layout viewport's scroll offset is added to it. A frame in another process is a hole in the
   * answer: the hit is its element. The point is then turned into the frame's own viewport (minus the origin of its element's content
   * box) and asked of the frame's session, as many times as the frames nest.
   */
  async function nodeAt(
    x: number,
    y: number,
    cancelled: () => boolean = () => false,
  ): Promise<NodeHit | null | "gone"> {
    try {
      return await hitTest(x, y, cancelled);
    } catch (error) {
      // A frame or a session that went away while the point was followed: what was on top is not there any more.
      const message = String((error as Error).message);
      if (NODE_OR_FRAME_GONE.test(message) || SESSION_GONE.test(message)) return "gone";
      throw error;
    }
  }

  async function hitTest(x: number, y: number, cancelled: () => boolean): Promise<NodeHit | null> {
    let sessionId: string | undefined;
    for (let depth = 0; depth <= MAX_FRAME_DEPTH + 1; depth++) {
      if (cancelled()) throw new Error("stopped");
      const { cssLayoutViewport } = await send<{
        cssLayoutViewport: { pageX: number; pageY: number };
      }>("Page.getLayoutMetrics", undefined, sessionId);
      let hit: { backendNodeId?: number; frameId?: string };
      try {
        hit = await send(
          "DOM.getNodeForLocation",
          {
            x: Math.round(x + cssLayoutViewport.pageX),
            y: Math.round(y + cssLayoutViewport.pageY),
            includeUserAgentShadowDOM: false,
          },
          sessionId,
        );
      } catch (error) {
        // Nothing there to hit (a point outside the page).
        if (/no node found|could not find node/i.test(String((error as Error).message)))
          return null;
        throw error;
      }
      if (hit.backendNodeId === undefined || hit.frameId === undefined) return null;
      const found = {
        ...(sessionId ? { sessionId } : {}),
        frameId: hit.frameId,
        backendNodeId: hit.backendNodeId,
      };
      if (children.size === 0) return found;
      // Is it the element of a frame in a process of its own?
      const { node } = await send<{ node: { frameId?: string } }>(
        "DOM.describeNode",
        { backendNodeId: hit.backendNodeId },
        sessionId,
      );
      const inner = node.frameId === undefined ? undefined : sessionOfFrame(node.frameId);
      if (!inner) return found;
      if (cancelled()) throw new Error("stopped");
      const { model } = await send<{ model: { content: number[] } }>(
        "DOM.getBoxModel",
        { backendNodeId: hit.backendNodeId },
        sessionId,
      );
      const inside = BOX(model.content);
      x -= inside.left;
      y -= inside.top;
      sessionId = inner;
    }
    return null;
  }

  /** Runs `task` after everything queued before it has finished (even if that failed). */
  function serial<T>(task: () => Promise<T>): Promise<T> {
    const result = queueTail.then(task);
    queueTail = result.catch(() => {});
    return result;
  }

  /** One input command of a gesture. */
  type Command = { method: string; params: object };
  /** Sends one gesture at once, inside a turn (see `turn`). */
  type Gesture = (
    build: () => Command[],
    landsHere?: () => boolean,
    continueTurn?: boolean,
  ) => Promise<void>;

  /**
   * Sends one gesture's input commands: all in the same tick, and the next queued item starts only when every one has returned.
   * Nothing is sent once `cancelled()` is true; a gesture already sent is not taken back. `landsHere` is asked at the same moment,
   * after the queue has run what came before: when it says no, the page is not the one the gesture was worked out on, and nothing is
   * sent (`PageChangedError`).
   */
  async function gesture(
    cancelled: () => boolean,
    built: Command[],
    landsHere: () => boolean,
  ): Promise<void> {
    if (cancelled()) throw new Error("stopped");
    if (!landsHere()) throw new PageChangedError();
    const commands = built.map(onScreen);
    try {
      await Promise.all(commands.map((c) => send(c.method, c.params, undefined, inputLimitMs)));
    } catch (error) {
      const stuck = /did not answer (Input\.\w+)/.exec(String((error as Error).message));
      if (stuck) throw new PageStuckError(stuck[1]);
      throw error;
    }
  }

  /** A mouse command's point, moved from the page's pixels to where the scaled page is on screen. */
  function onScreen(command: Command): Command {
    if (inputScale === 1 || command.method !== "Input.dispatchMouseEvent") return command;
    const { x, y } = command.params as { x: number; y: number };
    return {
      method: command.method,
      params: { ...command.params, x: x * inputScale, y: y * inputScale },
    };
  }

  /** One gesture, in a turn of its own. */
  function input(
    cancelled: () => boolean,
    build: () => Command[],
    landsHere: () => boolean = () => true,
  ): Promise<void> {
    return turn(cancelled, (dispatch) => dispatch(build, landsHere));
  }

  /**
   * Runs `task` as one turn of the queue: what is queued before it has finished, and nothing is sent through the queue (no gesture of
   * another call, no new size for the page) until it ends. It is how a click is made whole: the element is measured, the click armed
   * and its events sent in one turn, so the point that was measured is a point of the layout it is sent in. `task` is given the means
   * to send a gesture at once; it must not call `input`, `turn` or `setViewport` and wait for them (they wait for this turn to end).
   * Nothing runs once `cancelled()` is true.
   */
  function turn<T>(
    cancelled: () => boolean,
    task: (
      dispatch: Gesture,
      ended: () => boolean,
      observeMove: (point: MovePoint, viewport: VisualViewport) => () => boolean,
    ) => Promise<T>,
  ): Promise<T> {
    return serial(async () => {
      if (cancelled()) throw new Error("stopped");
      // A turn holds the queue, and with it the resize of a page that is healthy: a page or a frame that stops answering must not hold it
      // for a command's whole timeout. What comes before the input ends at the input limit, and sends nothing more after it. Only a page
      // that did not answer input is stuck (`PageStuckError`, which closes the tab): one that was slow to be measured is not.
      let expired = false;
      let movedInput = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let armWatchdog!: () => void;
      const stuck = new Promise<never>((_resolve, reject) => {
        armWatchdog = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            expired = true;
            reject(
              new Error(
                `the page did not answer in ${Math.round(inputLimitMs / 1000)} s; ${movedInput ? "no further input was sent" : "nothing was sent"}`,
              ),
            );
          }, inputLimitMs);
        };
        armWatchdog();
      });
      const live = () => expired || cancelled();
      let inputTurn: InputTurn | undefined;
      let observation: MoveObservation | undefined;
      const observeMove = (point: MovePoint, viewport: VisualViewport) => {
        if (live()) throw new Error("stopped");
        if (observation) throw new Error("a browser move is already being observed");
        const observed = debuggerLike.observeMove?.({
          ...point,
          x: point.x * inputScale,
          y: point.y * inputScale,
          ...(point.between && {
            between: point.between.map((at) => ({ x: at.x * inputScale, y: at.y * inputScale })),
          }),
          // Electron's native event can be in view pixels after the browser's additional mobile
          // page zoom (for example a desktop-width page on a phone without a viewport meta tag).
          viewX: (point.x - viewport.offsetX) * inputScale * viewport.scale,
          viewY: (point.y - viewport.offsetY) * inputScale * viewport.scale,
        });
        observation = observed;
        return () => !live() && (observed?.current() ?? true);
      };
      try {
        return await Promise.race([
          task(
            async (build, landsHere = () => true, continueTurn = false) => {
              if (live()) throw new Error("stopped");
              const commands = build();
              // Pause the inspector at the first mouse gesture, while the preparation watchdog is
              // still running. The lease stays in place through hover proof and the press/release.
              if (
                !inputTurn &&
                commands.some(({ method }) => method === "Input.dispatchMouseEvent")
              ) {
                inputTurn = debuggerLike.beginInputTurn?.();
                if (inputTurn) await inputTurn.ready;
              }
              if (live()) throw new Error("stopped");
              // The actual Input commands have their own limits. No asynchronous work remains
              // between the final validity checks and dispatch of the whole gesture.
              clearTimeout(timer);
              await gesture(live, commands, () => {
                if (inputTurn && !inputTurn.current()) return false;
                if (observation && !observation.current()) return false;
                if (!landsHere()) return false;
                // The move is being proved only until the initiating press. Its press/release
                // events are handled by ordinary native input attribution from then on.
                if (!continueTurn) {
                  observation?.release();
                  observation = undefined;
                }
                return true;
              });
              if (continueTurn && !live()) {
                movedInput = true;
                armWatchdog();
              }
            },
            live,
            observeMove,
          ),
          stuck,
        ]);
      } finally {
        expired = true;
        clearTimeout(timer);
        observation?.release();
        inputTurn?.release();
      }
    });
  }

  /**
   * Lays the page out at `size` (the pane's own, unscaled): ordered with the input around it, so a click already on its way finishes
   * first and the next one is worked out in the new layout. A size asked for while another is queued replaces it (the last wins): one
   * override waits at most, whatever a drag sends. Resolves when the browser has the size that was asked for last (or a later one).
   */
  function setViewport(size: PageLayout): Promise<void> {
    wantedSize = clampLayout(size);
    return applyViewport();
  }

  /** The touch and the user agent of a device, or their removal: what a frame of another site takes of it. */
  function frameDevice(device: PageDevice | undefined) {
    return device
      ? deviceCommands(device.shape, device.scale, device.chrome).slice(1)
      : ([
          ["Emulation.setTouchEmulationEnabled", { enabled: false }],
          ["Emulation.setUserAgentOverride", { userAgent: "" }],
        ] as const);
  }

  async function sendDevice(size: PageLayout): Promise<void> {
    const { device } = size;
    if (device) {
      deviceSet = true;
      const [metrics, ...rest] = deviceCommands(device.shape, device.scale, device.chrome);
      await send(...metrics);
      inputScale = device.scale;
      for (const command of rest) await send(...command);
    } else {
      await send("Emulation.setDeviceMetricsOverride", {
        width: size.width,
        height: size.height,
        deviceScaleFactor: 0,
        mobile: false,
        scale: 1,
      });
      inputScale = 1;
    }
    if (!deviceSet) return;
    if (!device) for (const [method, params] of frameDevice(undefined)) await send(method, params);
    for (const [sessionId, child] of children)
      if (child.type === "iframe")
        for (const [method, params] of frameDevice(device))
          // Not waited for: a frame that does not answer must not hold the page's own size.
          send(method, params, sessionId).catch((error) =>
            warn("a frame could not take the device", error, true),
          );
    deviceSet = device !== undefined;
  }

  function applyViewport(): Promise<void> {
    if (queuedSize) return queuedSize;
    const queued = serial(async () => {
      queuedSize = null;
      const size = wantedSize;
      if (!size || layoutKey(appliedSize) === layoutKey(size)) return;
      // Not known while the browser has not answered: an override that timed out may have taken effect, so the size before it is not the
      // page's, and asking for that size again must send it.
      appliedSize = null;
      await sendDevice(size);
      appliedSize = size;
    });
    queuedSize = queued;
    return queued;
  }

  /**
   * Takes pictures of the page as PNG, one image pixel for each CSS pixel: the part on screen, or with `full` the page from its top, in at
   * most PICTURE_PIECES pieces of PICTURE_PIECE_HEIGHT. One item of the queue, so the page is not laid out anew between two pieces and a
   * gesture never finds it half way. Works in a window that is never shown, where `capturePage` may not.
   *
   * `full` makes the browser lay the page out past its viewport for a moment, which a person looking at it would see; the part on screen
   * changes nothing.
   */
  function pictures(full: boolean): Promise<PagePictures> {
    return serial(async () => {
      const metrics = await send<{
        cssVisualViewport: {
          pageX: number;
          pageY: number;
          clientWidth: number;
          clientHeight: number;
        };
        cssContentSize: { width: number; height: number };
      }>("Page.getLayoutMetrics");
      const ratio = Number(await evaluate({ frameId: mainFrameId }, "devicePixelRatio"));
      const scale = ratio > 0 && Number.isFinite(ratio) ? 1 / ratio : 1;
      const { cssVisualViewport: screen, cssContentSize: content } = metrics;
      const width = Math.round(screen.clientWidth);
      const height = Math.max(Math.round(content.height), Math.round(screen.clientHeight));
      // The part on screen is sliced too: one picture of a tall page would be shrunk until it cannot be read.
      const from = full ? 0 : Math.round(screen.pageY);
      const span = full ? height : Math.round(screen.clientHeight);
      const parts = Array.from({ length: PICTURE_PIECES }, (_, i) => ({
        top: from + i * PICTURE_PIECE_HEIGHT,
        height: Math.min(PICTURE_PIECE_HEIGHT, span - i * PICTURE_PIECE_HEIGHT),
      })).filter((part) => part.height > 0);
      if (width < 1 || parts.some((part) => part.height < 1))
        throw new Error("the page has no size to take a picture of");
      const taken: PagePictures["parts"] = [];
      for (const part of parts) {
        const { data } = await send<{ data: string }>(
          "Page.captureScreenshot",
          {
            format: "png",
            ...(full ? { captureBeyondViewport: true } : {}),
            clip: {
              x: full ? 0 : screen.pageX,
              y: part.top,
              width: screen.clientWidth,
              height: part.height,
              scale,
            },
          },
          undefined,
          PICTURE_TIMEOUT_MS,
        );
        taken.push({ ...part, data });
      }
      return { width, height, parts: taken };
    });
  }

  return {
    attach,
    /** Detaches and rejects every command still waiting. Safe to call twice. */
    close,
    isClosed: () => closed,
    send,
    collectAx,
    evaluate,
    callFunctionOn,
    nodeFrom,
    nodeInside,
    setFiles,
    /** Until the returned function is called, `take` is asked first of every file chooser the page opens; one it takes is not noted. */
    takeChooser(take: (chooser: ChooserOpened) => boolean): () => void {
      chooserTaker = take;
      return () => {
        if (chooserTaker === take) chooserTaker = null;
      };
    },
    resolveNode,
    resolveIn,
    releaseObjects,
    activeElement,
    focusStoppedAbove,
    framePoint,
    nodeAt,
    async visualViewport(): Promise<VisualViewport> {
      const metrics = await send<{ cssVisualViewport?: VisualViewport }>(
        "Page.getLayoutMetrics",
        {},
      );
      const viewport = metrics.cssVisualViewport;
      if (!viewport) return { offsetX: 0, offsetY: 0, scale: 1 };
      const { offsetX, offsetY, scale } = viewport;
      if (
        !Number.isFinite(offsetX) ||
        !Number.isFinite(offsetY) ||
        !Number.isFinite(scale) ||
        scale <= 0
      )
        throw new Error("The page's visual viewport is unavailable");
      return { offsetX, offsetY, scale };
    },
    /** The main frame's id: where `evaluate` runs for the page itself. */
    mainFrameId: () => mainFrameId,
    isCurrent,
    input,
    turn,
    pictures,
    setViewport,
    /** The size the browser was last told to lay the page out at (none: it never was). */
    viewport: (): Readonly<PageLayout> | null => appliedSize,
    /** What setup could not do: shown in every outcome of the session. */
    warnings: (): readonly string[] => warnings,
    /** The notes the page's own events left (a file chooser that was refused), since the last time they were taken. */
    takePageNotes(): string[] {
      const taken = pageNotes;
      pageNotes = [];
      return taken;
    },
    /** Names the main frame's current document: it changes when the page navigates, not when it changes its address in place. */
    documentToken: () => `${mainFrameId}:${epochs.get(frameKey(undefined, mainFrameId)) ?? 0}`,
    /**
     * Starts a call's accounting: what is in flight now belongs to earlier work and is not waited for, and the quiet period starts
     * from now. A dialog that was handled between calls stays for the next call's outcome.
     */
    beginCall() {
      ignored = new Set([...ignored, ...inflight.keys()]);
      inflight.clear();
      touch();
    },
    /** Something was done to the page just now (input was sent): the quiet period counts from here. */
    markAction: touch,
    /** The page's load and network state now, for the waiting rule. */
    activity(staleMs: number): Activity {
      const now = clock.now();
      let live = 0;
      for (const { at } of inflight.values()) if (now - at < staleMs) live++;
      return { loading, live, lastAt };
    },
    /** The first MAX_DIALOGS dialogs handled since the last time they were taken (the call that takes them reports them). */
    /** How many dialogs beyond the ones `takeDialogs` gave, counted since the last time. */
    takeMoreDialogs(): number {
      const more = dialogsMore;
      dialogsMore = 0;
      return more;
    },
    takeDialogs(): DialogRecord[] {
      const taken = dialogs;
      dialogs = [];
      return taken;
    },
    /** How many times a frame has navigated: part of the scope that names its nodes. Exposed for tests. */
    epochOf: (sessionId: string | undefined, frameId: string) =>
      epochs.get(frameKey(sessionId, frameId)) ?? 0,
  };
}
