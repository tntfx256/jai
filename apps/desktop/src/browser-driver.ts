/**
 * The agent's hands on one browser tab: `open`, `read`, `back`, and the actions `click`, `type`, `fill` and `press` (stage C2, PR 1a
 * and 1b; `press` with an element number, which scrolls the box around that element, is stage C3). It joins the three pieces that
 * have no Electron in them: the port to the manager (browser-port.ts), the CDP session (browser-cdp.ts) and the snapshot renderer
 * (browser-snapshot.ts). Everything it returns is a BrowserResult, which the engine's `browser` tool renders.
 *
 * Waiting, as spike C0 measured it: a navigation is waited for until the page has loaded (LOAD_CAP_MS), then until the page has been
 * quiet (SETTLE_CAP_MS at most): no request of ours in flight, none started or finished for QUIET_MS, and the requests older than
 * STALE_REQUEST_MS ignored (a page that never stops polling would otherwise run every wait to its cap). At a cap the page is read
 * as it is and the header says `loading: still`. An action waits the same way, counting SETTLE_CAP_MS from the moment it starts (and
 * as `open` does when it moved the page and the page is still loading).
 *
 * The result of an action is one outcome line and then what changed (a delta) when the page stayed the same, or the whole page when
 * it navigated, when the person moved it meanwhile, or when the delta is over half of the page. An element is named by its ref; a ref
 * whose element is gone fails with the first page of a fresh snapshot.
 *
 * What the browser did on the agent's behalf (a pop-up that replaced the page, a download it saved or could not, a refused permission)
 * is in the outcome of the next call, also when it happened between calls (a timed pop-up: "before this call: ..."): up to
 * MAX_NOTICES, then a count; the same text again is "×N". Each is told once, and a tab that goes away takes its notices with it. A
 * download says twice what became of it: that it began, and how it ended. The beginning is told only if the outcome is written before
 * the end (a download still running when the call ends); one that is over by then is told once, as saved or as failed.
 *
 * Views (PR 2, in browser.ts): an agent's view is never given `setVisible(false)`. A view whose compositor is hidden produces frames
 * only now and then, and keyboard scrolling and IntersectionObserver stall with it (measured, Electron 45.5: the first PageDown moved
 * a page 33 px in 500 ms in a view the manager had hidden; 780 px at once in a visible one). The manager keeps an agent's view visible
 * inside a never-shown holder window, moves it into the pane while it is shown, then back, and tells `setViewport` its size each time (the
 * page is laid out at the size of the pane, unscaled; a tab that is not shown keeps the size it last had).
 *
 * Frames (stage C3, PR 3a and 3b): an element in a frame is acted on like one of the page itself. It is resolved in its own frame's
 * world, in the session that owns the frame (the page's own for a frame of its process, same-origin, srcdoc, or from another origin
 * of the same site; a session of its own for a frame from another site), and the page code runs there (`refNode`). A click on it is
 * placed by the browser instead of by the page's own geometry (`prepareFrameClick`): scrolled into view in its own session, measured
 * there, moved frame by frame into the page's viewport (through the content box of each element that holds a frame of another
 * process), and what is on top at that point is judged by asking the page's session, then the session of each frame of another
 * process the point falls in. Input always goes to the page's own session; the browser routes it into a frame of another process by
 * where it lands. Typing (a field of the page or of a frame) checks that the page's focus, followed from the top down through the
 * frames and their sessions, is on the field just before any text is sent (the page's own handlers can move it after the field was
 * focused), and Enter and the arrow keys check the same chain for a select list. In a frame of another process `el.focus()` is not
 * known to move the browser's focus into the frame: when the focus stopped at a frame above it, a real click on the field moves it
 * (placed and checked like a click of the agent's), the field is prepared again, and the focus is checked again. A frame whose
 * element is scaled, rotated or flipped is refused. Password fields are refused in a frame as anywhere.
 *
 * Stopping: once a call's signal fires it sends no further `Input.*` (a gesture already sent is not taken back, and its press and
 * release go out together, so a button is never left down). Work that is not the call's own may still send commands afterwards:
 * answering a dialog the page opened (a page left waiting on one never answers again), setting up a frame that attached, making a
 * frame's world.
 */
import { basename, isAbsolute } from "node:path";
import { BROWSER_KEYS, BROWSER_PAGE_CHARS, BROWSER_SCROLL_KEYS } from "@jai/plugin-api/browser";
import type { BrowserApi, BrowserResult, SendVerdict } from "@jai/plugin-api/browser";
import {
  cleanBrowserUrl,
  escapeBrowserText,
  oneLine,
  quoteBrowserText,
} from "@jai/plugin-api/browser-text";
import {
  CALL_CUT_SHORT,
  PageChangedError,
  PageStuckError,
  clampLayout,
  createCdpSession,
} from "./browser-cdp.ts";
import { deviceShape, parseDevice, DEVICES } from "./browser-devices.ts";
import type { PageLayout } from "./browser-devices.ts";
import type { ActiveElement, CdpSession, ChooserOpened, NodeHandle } from "./browser-cdp.ts";
import {
  ACTIVE_IS_SELECT,
  ACTIVE_SENDS,
  ARM_CLICK,
  ARM_MOVE,
  MOVE_RECEIVED,
  CHECK_CLICK,
  CLICK_RECEIVED,
  FILE_FIELDS,
  FILE_FIELD_NAMES,
  FILE_FIELD_OF,
  FILE_FIELD_OVER,
  FILE_FIELD_STATE,
  JUDGE_HIT,
  PREPARE_CLICK,
  PREPARE_TYPE,
  TEXT_FIELD_OF,
  READ_FIELD,
  SCROLL_AT,
  SCROLL_STATE,
  SEND_CHECK,
  SEND_WORD,
} from "./browser-page.ts";
import { PERSON_USED, goneText, personSaid, systemClock } from "./browser-port.ts";
import type { BrowserPort, Clock, GoneReason, NavigateResult } from "./browser-port.ts";
import {
  createRefTable,
  diffSnapshots,
  paginate,
  renderSnapshot,
  searchLines,
} from "./browser-snapshot.ts";
import type { Snapshot } from "./browser-snapshot.ts";

export { DEFAULT_VIEWPORT, clampViewport } from "./browser-cdp.ts";
export type { ViewportSize } from "./browser-cdp.ts";

/** The longest a page may take to load before it is read as it is. */
export const LOAD_CAP_MS = 10_000;
/** The longest to wait for a loaded page to go quiet. */
export const SETTLE_CAP_MS = 4_000;
/** The longest to wait for a frame to say that the pointer reached the element. Without that no press is sent. A busy Mac takes more
 * than a quarter of a second to answer. The page's probe for the move (ARM_MOVE in browser-page.ts) lives for a second, so the checks
 * after the answer have what is left of it, and a later answer is still refused. */
const POINTER_CONFIRM_MS = 1_000;
/** No request of ours started or finished for this long: the page is quiet. */
export const QUIET_MS = 500;
/** A request in flight for longer than this is a long poll or a hung request, not a page still loading. */
export const STALE_REQUEST_MS = 2_000;
/** The longest the manager may take to bring a tab to a committed page the debugger can attach to. */
export const READY_CAP_MS = 10_000;
const POLL_MS = 25;
const MAX_NOTE_CHARS = 160;
/** How many of the browser's notices (a pop-up, a download) are kept for the next result; the rest are only counted. */
export const MAX_NOTICES = 3;
/**
 * How many downloads may be told as begun, and not yet as ended, at once. The end of each is always told (it was promised), outside the
 * limit of MAX_NOTICES; one more begun than this is only counted, like any notice over the limit.
 */
const MAX_PROMISED = 16;
/** How long after its click an upload waits for the page to ask for files. */
const CHOOSER_WAIT_MS = 3_000;
/** Names the remote objects an action resolved, so they can be released together. */
const OBJECT_GROUP = "jai-action";
/** Date, time, colour and range inputs have no way in yet. */
const UNSUPPORTED_INPUTS =
  "date, time, colour and range inputs are not supported yet; tell the user";
/** What to do about a page that stopped answering. */
const STUCK_NEXT =
  "it may be stuck (a page that opens a print dialog or never ends a script cannot be used here); open it again or try another page";
/** How many refs' labels are kept to name the ones that are gone. */
const LABELS_KEPT = 2_000;
/** The most a person's delta may be of the page before the whole page is sent. */
const DELTA_LIMIT = 0.5;

/** What a driver does in its tab; which tabs there are is the manager's to say. */
export type DriverApi = Omit<BrowserApi, "tabs">;
/** A tool's picture wider than this is shrunk before the model sees it (the engine's `MEDIA_LIMITS.maxImageDimension`). */
const SHRUNK_OVER = 2048;
/** The send gate as the driver asks it, for its tab (browser.ts adds which tab; the engine answers): see SendGate. */
export type DriverSendGate = (request: {
  url: string;
  control: string;
}) => SendVerdict | Promise<SendVerdict>;
export type DriverSendApprovalCheck = (request: {
  approvalId: string;
  url: string;
  control: string;
}) => boolean;
export interface DriverOptions {
  port: BrowserPort;
  clock?: Clock;
  /** Per-command timeout of the CDP session. */
  cdpTimeoutMs?: number;
  /** Test hook: the characters of one page of text. */
  pageChars?: number;
  /**
   * Called when a page did not answer input and the call reported it ("the page stopped answering"). The manager closes the dead view,
   * so the next `open` makes a fresh tab.
   */
  onStuck?: () => void;
  /** Numbers the elements: one counter for a chat's tabs, so that a number of one tab is never a number of another. */
  numbers?: { next: number };
  /** The tab's fields that were seen as passwords, kept when the agent that has the tab changes. */
  passwords?: Set<string>;
}

const stoppedError = (signal: AbortSignal) =>
  signal.reason ?? new DOMException("The call was stopped.", "AbortError");

function failed(outcome: string, extra: Partial<BrowserResult> = {}): BrowserResult {
  return { outcome, isError: true, ...extra };
}

export function createBrowserDriver(options: DriverOptions) {
  const { port } = options;
  const clock = options.clock ?? systemClock;
  const pageChars = options.pageChars ?? BROWSER_PAGE_CHARS;
  const refs = createRefTable(options.numbers, options.passwords);
  let cdp: CdpSession | null = null;
  /** `new`: nothing opened yet. `live`: attached. `dead`: the tab went away; only `open` brings it back. */
  let state: "new" | "live" | "dead" = "new";
  let disposed = false;
  /**
   * The last snapshot taken, its pages (which `read(cursor)` pages through without reading the page again) and the document it
   * showed (the delta of an action is measured against it only while the page is still that document).
   */
  let last: { snapshot: Snapshot; pages: string[]; token: string } | null = null;
  /** Every ref's label as it was last shown, so a ref that is gone can still be named. The oldest are dropped past LABELS_KEPT. */
  const labels = new Map<number, string>();
  /** Every ref's name as the page gave it, kept as long as its label is: the manager says what the agent is doing from it. */
  const names = new Map<number, string>();
  /** The session whose page stopped answering its input: later calls fail at once instead of each waiting out a command timeout. */
  let stuck: CdpSession | null = null;
  /** The warnings each session has already told, so each is told once. */
  const told = new WeakMap<CdpSession, Set<string>>();
  /** The person (or the page) moved to another document since the last snapshot: the next result is the whole page. */
  let pageMoved = false;
  /** How many times the person has taken the tab to another page, or reloaded it: rises when they act, before the page commits. */
  let personMoves = 0;
  /** How many times the person has used the page (a press or a key of theirs): with `personMoves`, what a call tells is told only if no more came while it read the page. */
  let personUses = 0;
  let personInput = 0;
  let lastMoveStamp = 0;
  /**
   * What the person did to the tab that the agent has not been told: where they took it (the sentence for it), and whether they used its
   * page. A call that starts after it is told it once (a read says it; an action that acts is not done and shows the page as it is now);
   * a move during a call is told by that call's result. Use of the page during a call is for the next call.
   */
  let person: { moved: string | null; used: boolean } = { moved: null, used: false };
  /**
   * The last call that acts was held back for the person's use of the page alone. A person who goes on using it would hold back every
   * call there is, so the next call that acts is not: it runs and says it (`carried`). A page they moved holds a call back whenever.
   */
  let heldForUse = false;
  /** The next result says that the person used the page (the call it belongs to ran, though they had). */
  let carried = false;
  /** The size the page is laid out at (the pane's, or the last one it had): kept here so a new session starts with it. None until told. */
  let desiredSize: PageLayout | null = null;
  /**
   * What the browser did on the agent's behalf (a pop-up that replaced the page, a download, a refused permission) and has not been
   * told yet: the next result carries it, between calls as well as during one. At most MAX_NOTICES different texts are kept (a text
   * that comes again is counted on its entry), the rest only counted. `before`: it came before the call that tells it began.
   * `download`: the notice is a download's, with that number; `began`: it is the notice that the download began. The text of a download's
   * notice is the host's, with its page-derived parts quoted already: it is neither escaped nor cut here. Its beginning is dropped when its
   * end comes before it was told.
   */
  let notices: {
    text: string;
    before: boolean;
    count: number;
    download?: number;
    began?: true;
  }[] = [];
  let moreNotices = 0;
  /** Downloads whose beginning was told: their end is told whatever the limit, and once. At most MAX_PROMISED. */
  const promised = new Set<number>();
  /** Downloads whose beginning went into `moreNotices`: their end takes it back out, so one download is never counted twice. */
  const counted = new Set<number>();
  const forgetNotices = () => {
    notices = [];
    moreNotices = 0;
    counted.clear();
  };
  let tail: Promise<unknown> = Promise.resolve();
  /** A call is running: what the page asks meanwhile (an alert, a confirm, a question before it is left) is answered for it. */
  let calls = 0;
  /** Rejects the call that is waiting when the tab goes. */
  const goneListeners = new Set<(error: Error) => void>();
  /** Why the tab last went (the port said so), and so what a call that finds it gone says (`goneText`). A tab that is made again clears it. */
  let goneWhy: string | null = null;
  /** How often the tab went: an attach that failed while it was there leaves it as it was. */
  let goneTimes = 0;
  const notifyGone = (why: string | null = goneWhy) => {
    for (const listener of goneListeners) listener(new Error(goneText(why)));
  };
  /** How many sessions this tab has had: part of every ref scope, so a re-attach never reuses a number for another node. */
  let generation = 0;

  const off = [
    port.on("notice", (notice) => {
      const download = notice.download;
      // The end of a download whose beginning was told is kept whatever the limit: the agent was told it would hear.
      let promisedEnd = false;
      if (download?.phase === "ended") {
        // What became of it says all: its beginning, not told yet, is not worth a line of its own, nor a place in the count.
        const began = notices.findIndex((n) => n.download === download.id);
        if (began >= 0) notices.splice(began, 1);
        else if (counted.delete(download.id)) moreNotices--;
        else promisedEnd = promised.delete(download.id);
      }
      // The same text more than once is one note and a count; but a download's notice is never merged with another: two names cut to the
      // same text are two downloads, each with an end that is owed.
      const same = download ? undefined : notices.find((n) => !n.before && n.text === notice.text);
      if (same) same.count++;
      else if (promisedEnd || notices.length < MAX_NOTICES)
        notices.push({
          text: notice.text,
          before: false,
          count: 1,
          ...(download ? { download: download.id } : {}),
          ...(download?.phase === "started" ? { began: true as const } : {}),
        });
      else {
        moreNotices++;
        if (download?.phase === "started") counted.add(download.id);
      }
    }),
    port.on("navigated", ({ inPage }) => {
      if (!inPage) pageMoved = true;
    }),
    port.on("person", (event) => {
      if (event.kind === "input") {
        personInput++;
        return;
      }
      if (event.kind === "used") {
        personUses++;
        personInput++;
        person.used = true;
        return;
      }
      personMoves++;
      person.moved = personSaid(event);
    }),
    port.on("gone", ({ reason }: { reason: GoneReason }) => {
      state = "dead";
      goneTimes++;
      goneWhy = reason;
      last = null;
      stuck = null;
      // What was told of that tab (the page stopped working, a pop-up) is not about the page a later `open` makes.
      forgetNotices();
      promised.clear();
      person = { moved: null, used: false };
      heldForUse = false;
      carried = false;
      cdp?.close(reason);
      cdp = null;
      notifyGone();
    }),
  ];

  /** What a call needs: its signal, and a way to stop waiting the moment it is stopped or the tab goes. */
  interface Call {
    signal: AbortSignal;
    /** True once the call was stopped or the tab went: nothing more is sent to the page. */
    stopped(): boolean;
    /** Throws the reason the call stopped. */
    check(): void;
    /** The page the action is worked out on: the main document when the action began, and how often the person had moved the tab. */
    began?: { token: string; moves: number; input: number };
    /** Some input of this action has been sent to the page: what stops it later is not "before its input was sent". */
    sent?: boolean;
    /** Resolves with `promise`, or rejects at once when the call is stopped or the tab goes. */
    until<T>(promise: Promise<T>): Promise<T>;
  }

  async function run<T>(signal: AbortSignal, body: (call: Call) => Promise<T>): Promise<T> {
    // A driver that was disposed has no tab to bring back: nothing may attach, ask the port or read a page.
    if (disposed) throw new Error(goneText(goneWhy));
    // One call at a time: a second waits for the first, or is stopped while it waits.
    const previous = tail;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    tail = Promise.all([previous.catch(() => {}), mine]);
    let gone: Error | null = null;
    let onAbort!: () => void;
    let onGone!: (error: Error) => void;
    const interrupted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(stoppedError(signal));
      onGone = (error) => {
        gone ??= error;
        reject(error);
      };
    });
    interrupted.catch(() => {});
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    goneListeners.add(onGone);
    const call: Call = {
      signal,
      stopped: () => signal.aborted || gone !== null || disposed,
      check() {
        if (signal.aborted) throw stoppedError(signal);
        if (gone) throw gone;
        if (disposed) throw new Error(goneText(goneWhy));
      },
      until: (promise) => Promise.race([promise, interrupted]),
    };
    try {
      await call.until(previous.catch(() => {}));
      call.check();
      // From here on a notice comes during this call; the ones kept so far came before it.
      for (const notice of notices) notice.before = true;
      calls++;
      return await body(call).finally(() => {
        calls--;
      });
    } finally {
      signal.removeEventListener("abort", onAbort);
      goneListeners.delete(onGone);
      release();
    }
  }

  /** The tab's CDP session, attached on first use. Only `open` brings back a tab that went away. */
  async function session(call: Call, open: boolean): Promise<CdpSession | BrowserResult> {
    if (cdp && !cdp.isClosed()) {
      // `open` may bring a stuck page back (it navigates); the others would only wait out a command timeout.
      if (!open && stuck === cdp) return failed(`the page stopped answering; ${STUCK_NEXT}`);
      return cdp;
    }
    // A tab that has a page can be read and acted in at once: the agent was given it, or its page was given up to save memory.
    const page =
      !open &&
      (state === "new" || goneWhy === null || goneWhy === "evicted") &&
      port.hasPage?.() === true;
    if (!open && !page)
      return failed(state === "dead" ? goneText(goneWhy) : "no page is open yet; use open first");
    const before = { state, goneWhy, goneTimes };
    try {
      const ready = await waitFor(call, port.ready({ page }), READY_CAP_MS);
      if (ready === "cap") throw new Error("the browser tab did not become ready in time");
      // Disposed while the manager was making the tab ready: no debugger is attached to it.
      call.check();
      const created = createCdpSession(port.debugger(), {
        clock,
        generation: ++generation,
        timeoutMs: options.cdpTimeoutMs,
        viewport: desiredSize ?? undefined,
        ownsDialogs: () => calls > 0,
        onClosed: (reason) => {
          if (cdp !== created) return;
          cdp = null;
          state = "dead";
          // The debugger went away under a call (not our own failed attach, whose error is the one to report). The reason is the
          // port's own when the port closed the session, and Electron's when the debugger was taken away.
          if (reason !== "attach failed") notifyGone(reason);
        },
      });
      cdp = created;
      state = "live";
      goneWhy = null;
      await call.until(created.attach());
      call.check();
      return created;
    } catch (error) {
      cdp?.close("attach failed");
      cdp = null;
      // Stopped while it attached, or it could not: the tab is there as it was, and the next call tries again.
      if (!disposed && goneTimes === before.goneTimes) ({ state, goneWhy } = before);
      throw error;
    }
  }

  const sleep = (call: Call, ms: number) => call.until(clock.sleep(ms));

  /** Waits until the page is quiet or `capMs` have passed since `started`. Resolves true when it ran out of time. */
  async function settle(
    call: Call,
    c: CdpSession,
    capMs: number,
    started = clock.now(),
  ): Promise<boolean> {
    for (;;) {
      call.check();
      const now = clock.now();
      const activity = c.activity(STALE_REQUEST_MS);
      if (!activity.loading && activity.live === 0 && now - activity.lastAt >= QUIET_MS)
        return false;
      if (now - started >= capMs) return true;
      await sleep(call, POLL_MS);
    }
  }

  /** Waits for a promise, or for the cap: its value, or "cap". A rejection is thrown. Polls, so there is no timer left behind. */
  async function waitFor<T>(call: Call, promise: Promise<T>, capMs: number): Promise<T | "cap"> {
    let result: T | undefined;
    let failure: unknown;
    let finished = false;
    promise.then(
      (value) => {
        result = value;
        finished = true;
      },
      (error) => {
        failure = error;
        finished = true;
      },
    );
    const started = clock.now();
    while (!finished) {
      call.check();
      if (clock.now() - started >= capMs) return "cap";
      await sleep(call, POLL_MS);
    }
    if (failure !== undefined) throw failure;
    return result as T;
  }

  /* ---------- Results ---------- */

  async function snapshotNow(call: Call, c: CdpSession): Promise<Snapshot> {
    // Read before the page is: a move during the read still shows in the next result.
    const token = c.documentToken();
    pageMoved = false;
    const capture = await call.until(c.collectAx(call.stopped));
    const snapshot = renderSnapshot(capture, refs);
    refs.setLive(snapshot.refs);
    if (stuck === c) stuck = null;
    last = { snapshot, pages: paginate(snapshot.lines, pageChars), token };
    for (const [n, label] of snapshot.labels) {
      labels.delete(n);
      labels.set(n, label);
      names.delete(n);
      const name = snapshot.names.get(n);
      if (name !== undefined) names.set(n, name);
    }
    for (const n of labels.keys()) {
      if (labels.size <= LABELS_KEPT) break;
      labels.delete(n);
      names.delete(n);
    }
    return snapshot;
  }

  /** Notes for the outcome line: what the browser did on the agent's behalf during the call. */
  function notes(c: CdpSession, tellMoved = true): string[] {
    const out: string[] = [];
    // Where the person took the tab, if they did while this call ran (or before a read): said here, once.
    if (tellMoved && person.moved) {
      out.push(person.moved);
      person.moved = null;
    }
    if (carried) {
      out.push(PERSON_USED);
      carried = false;
    }
    for (const dialog of c.takeDialogs())
      out.push(`${dialog.type} dialog ${quoteBrowserText(dialog.message, 80)} ${dialog.handled}`);
    const more = c.takeMoreDialogs();
    if (more) out.push(`+${more} more dialog${more === 1 ? "" : "s"} handled the same way`);
    // Told once: what arrived between calls is here too, said to be from before the call (it did not come of it), and nothing is kept
    // for the call after. The same text more than once is one note and a count.
    const heard = notices;
    const unheard = moreNotices;
    forgetNotices();
    for (const notice of heard) {
      // A download told as begun owes its end.
      if (notice.began && notice.download !== undefined && promised.size < MAX_PROMISED)
        promised.add(notice.download);
      const text =
        (notice.download === undefined
          ? escapeBrowserText(oneLine(notice.text)).slice(0, MAX_NOTE_CHARS)
          : oneLine(notice.text)) + (notice.count > 1 ? ` ×${notice.count}` : "");
      out.push(notice.before ? `before this call: ${text}` : text);
    }
    if (unheard) out.push(`+${unheard} more notice${unheard === 1 ? "" : "s"}`);
    // A warning about the session is told once, by the first call that sees it.
    let seen = told.get(c);
    if (!seen) told.set(c, (seen = new Set()));
    const fresh = c.warnings().filter((text) => !seen.has(text));
    for (const text of fresh) seen.add(text);
    for (const text of [...c.takePageNotes(), ...fresh])
      out.push(escapeBrowserText(oneLine(text)).slice(0, MAX_NOTE_CHARS));
    return out;
  }

  /** The part of the header that says the page is partial: a frame it has could not be read. */
  const partial = (snapshot: Snapshot): string[] =>
    snapshot.unreadFrames
      ? [
          `${snapshot.unreadFrames} frame${snapshot.unreadFrames === 1 ? "" : "s"} could not be read (the page is partial)`,
        ]
      : [];

  /** The page as the model reads it: header, and the first page of text or the page asked for. */
  function view(outcome: string, still: boolean, page = 1): BrowserResult {
    const { snapshot, pages } = last!;
    const total = Math.max(1, pages.length);
    const where =
      total > 1
        ? `page ${page} of ${total}` + (page < total ? ` (read cursor=${page + 1})` : "")
        : "full";
    const body =
      (pages[page - 1] ?? "") +
      (page < total ? `\n… page ${page} of ${total}; read cursor=${page + 1} for the next` : "");
    return {
      outcome,
      url: port.url(),
      title: port.title(),
      status: [
        still ? "loading: still" : "loaded",
        `${snapshot.elements} elements`,
        where,
        ...partial(snapshot),
      ].join(" · "),
      body,
    };
  }

  /** The result of an action that navigated: wait for the page, then read it. */
  async function afterNavigation(
    call: Call,
    c: CdpSession,
    label: string,
    navigation: Promise<NavigateResult>,
  ): Promise<BrowserResult> {
    const moves = personMoves;
    const end = await waitFor(call, navigation, LOAD_CAP_MS);
    // The person took the tab elsewhere while it loaded: what loaded is theirs, not the agent's page, whatever the port made of it.
    if (personMoves !== moves) {
      const said = person.moved ?? "the user took this tab to another page";
      person.moved = null;
      return failed(`${label} failed: ${said}`);
    }
    if (end !== "cap" && !end.ok) return failed(`${label} failed: ${oneLine(end.reason)}`);
    const failure = port.failure();
    if (failure) {
      const kinds = {
        offline: "the Mac is offline",
        certificate: "the site's certificate was refused",
        failed: "the page failed to load",
      };
      return failed(`${label} failed: ${kinds[failure.kind]}`, { url: failure.url });
    }
    let still = end === "cap";
    if (!still) still = await settle(call, c, SETTLE_CAP_MS);
    call.check();
    await snapshotNow(call, c);
    const note = notes(c);
    return view([label, ...note].join(" · "), still);
  }

  /* ---------- Acting on an element ---------- */

  /** An element of the latest snapshot, resolved in the world of its own frame, or the result to return instead. */
  type Located = ({ ok: true; label: string } & NodeHandle) | { ok: false; result: BrowserResult };

  /**
   * The node a ref names (one that was shown and is not gone), resolved in the world of the frame that holds it, in the session that
   * owns the frame: one place for every action, so a rule that holds for one holds for all.
   */
  async function refNode(
    call: Call,
    c: CdpSession,
    n: number,
  ): Promise<({ ok: true } & NodeHandle) | { ok: false }> {
    const resolved = await call.until(c.resolveNode(refs.target(n)!, OBJECT_GROUP));
    call.check();
    return resolved.kind === "node" ? { ok: true, ...resolved } : { ok: false };
  }

  /** The page as it is now, as the answer to a ref that points at nothing: the first page of a fresh snapshot. */
  async function goneResult(
    call: Call,
    c: CdpSession,
    lead: string,
    after = "",
  ): Promise<BrowserResult> {
    await snapshotNow(call, c);
    return {
      ...view(
        [`${lead} (the page changed)${after}; fresh page below`, ...notes(c)].join(" · "),
        c.activity(STALE_REQUEST_MS).loading,
      ),
      isError: true,
    };
  }
  const goneLead = (verb: string, label: string) => `${verb} failed: ${label} is gone`;

  async function locate(call: Call, c: CdpSession, verb: string, n: number): Promise<Located> {
    const status = refs.status(n);
    if (status === "unknown")
      return {
        ok: false,
        result: failed(
          `${verb} failed: no element ${n} has been shown; use a number from the latest result`,
        ),
      };
    const label = labels.get(n) ?? `[${n}]`;
    if (status === "gone")
      return { ok: false, result: await goneResult(call, c, goneLead(verb, label)) };
    const ref = await refNode(call, c, n);
    if (ref.ok) return { ...ref, label };
    return { ok: false, result: await goneResult(call, c, goneLead(verb, label)) };
  }

  /**
   * Runs a function of the page on a resolved node, in the session that holds it. "gone" when the node or its world went away since
   * it was resolved. `objects` are more handles from the same world, passed after the values.
   */
  async function onNode(
    call: Call,
    c: CdpSession,
    node: { objectId: string; sessionId?: string },
    declaration: string,
    args: unknown[] = [],
    objects: string[] = [],
  ): Promise<any | "gone"> {
    call.check();
    try {
      return await call.until(
        c.callFunctionOn(node.objectId, declaration, args, node.sessionId, objects),
      );
    } catch (error) {
      // The node, its world or the session that held it went away since it was resolved.
      const message = String((error as Error).message);
      // PREPARE_TYPE is the one of these that acts: it chooses a list's option. Cut short, it is not known whether it did.
      if (CALL_CUT_SHORT.test(message)) return declaration === PREPARE_TYPE ? "cut" : "gone";
      if (
        /object with given id|cannot find context|context with specified id|session with given id/i.test(
          message,
        )
      )
        return "gone";
      throw error;
    }
  }

  /**
   * The first call that acts after the person did something to the tab is not done: what the agent chose to do was chosen on the page as
   * it was, so it is shown the page as it is now, with what the person did, and chooses again. Told once; null when the person did nothing.
   */
  async function heldBack(call: Call, c: CdpSession, verb: string): Promise<BrowserResult | null> {
    carried = false;
    const said = [person.moved, person.used ? PERSON_USED : null].filter(Boolean);
    if (said.length === 0) {
      heldForUse = false;
      return null;
    }
    const moved = person.moved !== null;
    // Held for use alone twice in a row: this one acts, and says it.
    if (!moved && heldForUse) {
      heldForUse = false;
      carried = true;
      person.used = false;
      return null;
    }
    const [moves, uses] = [personMoves, personUses];
    await snapshotNow(call, c);
    heldForUse = !moved;
    // Told only now that the page has been read: a read that failed leaves it all to be told, and what the person did while it was read
    // (a count that moved) was not in what was told, and stays.
    if (personMoves === moves) person.moved = null;
    if (personUses === uses) person.used = false;
    return {
      ...view(
        [`${verb} not done: ${said.join(" · ")}; this is the page now`, ...notes(c, false)].join(
          " · ",
        ),
        c.activity(STALE_REQUEST_MS).loading,
      ),
      isError: true,
    };
  }

  /**
   * A call that ran although the person had used the page (`carried`) says it in its result. One that ended without saying it (a
   * refusal such as "is disabled", a failed back) leaves it for the next call that acts, which is held back for it again.
   */
  function keepCarried(): void {
    if (!carried) return;
    carried = false;
    person.used = true;
  }

  /**
   * Runs an action's body and releases its remote objects at the end (what the browser did meanwhile, a pop-up, a download, a dialog,
   * is told by `notes`). A page that does not answer its input is reported, not waited for.
   */
  async function acting(
    call: Call,
    c: CdpSession,
    verb: string,
    body: () => Promise<BrowserResult>,
  ): Promise<BrowserResult> {
    call.began = { token: c.documentToken(), moves: personMoves, input: personInput };
    try {
      return (await heldBack(call, c, verb)) ?? (await body());
    } catch (error) {
      // What the action was worked out on is not the page any more: nothing was sent to the one that is, and the agent is shown it.
      if (error instanceof PageChangedError)
        return goneResult(
          call,
          c,
          `${verb} stopped before ${call.sent ? "the rest of " : ""}its input was sent`,
        );
      if (error instanceof PageStuckError) {
        stuck = c;
        const result = failed(`${verb} failed: the page stopped answering; ${STUCK_NEXT}`);
        options.onStuck?.();
        return result;
      }
      throw error;
    } finally {
      keepCarried();
      // Cleanup only: a stopped call sends nothing more, and a closed tab has nothing to release. Each session frees its own objects.
      if (!call.stopped() && !c.isClosed()) c.releaseObjects(OBJECT_GROUP);
    }
  }

  /**
   * Whether the page is the one the action was worked out on: the main document of the call's start, a frame's document the element
   * was read in (`node`), and a tab the person has not taken elsewhere since.
   */
  const onSamePage = (call: Call, c: CdpSession, node?: NodeHandle) => {
    const began = call.began;
    return (
      !began ||
      (c.documentToken() === began.token &&
        personMoves === began.moves &&
        (!node?.scope || c.isCurrent(node.scope)))
    );
  };

  const onSameAction = (call: Call, c: CdpSession, node?: NodeHandle) =>
    onSamePage(call, c, node) && (!call.began || call.began.input === personInput);

  /** Why a page is not the one an action was worked out on: the person took the tab elsewhere, or the page went on by itself. */
  const strandedBy = (call: Call) =>
    personMoves !== call.began?.moves ? ("taken" as const) : ("moved" as const);

  /**
   * Sends input for the action that is running, unless the page is not the one it was worked out on (`onSamePage`). Asked when the
   * gesture's turn in the queue comes, which is the last moment before it goes: whatever moved the page while it waited is seen.
   */
  const send = async (
    call: Call,
    c: CdpSession,
    build: Parameters<CdpSession["input"]>[1],
    node?: NodeHandle,
  ) => {
    await c.input(call.stopped, build, () => onSamePage(call, c, node));
    call.sent = true;
  };

  /**
   * Presses Enter to submit what was typed into `node` (the last field: the document it was read in is the one that must still be
   * there). `sent`; or not sent, because the page is not the one the text went into: `taken`, the person took the tab elsewhere, or
   * `moved`, the page went on by itself (a code that submits itself once it is complete), which is not a failure of the call.
   */
  async function pressEnter(call: Call, c: CdpSession, node?: NodeHandle, pin?: EnterPin) {
    try {
      if (!pin) {
        await call.until(send(call, c, keyPress("Enter"), node));
        return "sent" as const;
      }
      return await call.until(
        c.turn(call.stopped, async (dispatch) => {
          if (!onSamePage(call, c, node)) return strandedBy(call);
          if (!pin.current() || !sameFocus(pin.focus, await focusNow(call, c)))
            return "focus-changed" as const;
          // Revalidate the approved send and focus at the front of the input queue.
          // A change to the control takes a new call, never a second attempt with the old approval.
          const sends = await pin.readSends();
          if (sends !== pin.sends || !sameFocus(pin.focus, await focusNow(call, c)))
            return "focus-changed" as const;
          if (!onSamePage(call, c, node)) return strandedBy(call);
          if (!pin.current()) return "focus-changed" as const;
          await dispatch(keyPress("Enter"), () => onSamePage(call, c, node) && pin.current());
          call.sent = true;
          return "sent" as const;
        }),
      );
    } catch (error) {
      if (!(error instanceof PageChangedError)) throw error;
      return onSamePage(call, c, node) && pin ? ("focus-changed" as const) : strandedBy(call);
    }
  }
  const ENTER_MOVED = "Enter was not sent: the page moved on after the text went in";

  /** Waits for the page to finish loading, up to `capMs` after `started`. Resolves false at the cap. */
  async function waitLoaded(call: Call, c: CdpSession, capMs: number, started: number) {
    while (c.activity(STALE_REQUEST_MS).loading) {
      call.check();
      if (clock.now() - started >= capMs) return false;
      await sleep(call, POLL_MS);
    }
    return true;
  }

  /** Whether the page is another document than the last snapshot showed (the agent's navigation, the person's, the page's own). */
  const moved = (c: CdpSession) => pageMoved || !last || last.token !== c.documentToken();

  /**
   * The end of every action: wait for the page to settle (counting from the action's start), read it, and say what changed. The
   * whole page when the document changed or when the delta is over half of it; otherwise the delta.
   */
  async function finish(
    call: Call,
    c: CdpSession,
    o: {
      outcome: string;
      started: number;
      isError?: boolean;
      /**
       * What to say instead, as an error, when the page did not navigate: for an outcome that holds only if the document changed (a
       * click whose element went away as it was clicked is a click that landed when it navigated, and unknown otherwise).
       */
      unlessNavigated?: string;
      /** Also counts as the document having changed when it says so (the element's own frame navigated: the page's did not). */
      alsoNavigated?: () => boolean;
    },
  ): Promise<BrowserResult> {
    let still = await settle(call, c, SETTLE_CAP_MS, o.started);
    // The action moved the page and it is still loading: wait for the load as `open` does, then for quiet.
    if (still && moved(c) && c.activity(STALE_REQUEST_MS).loading) {
      const loaded = await waitLoaded(call, c, LOAD_CAP_MS, o.started);
      still = loaded ? await settle(call, c, SETTLE_CAP_MS) : true;
    }
    call.check();
    const before = last;
    const navigated = moved(c);
    const snapshot = await snapshotNow(call, c);
    const unsaid = o.unlessNavigated !== undefined && !navigated && !(o.alsoNavigated?.() ?? false);
    // The person took the tab elsewhere while the action settled: the page is theirs, and "navigated" would say the action did it. What
    // they did is said in its place (by `notes`).
    const byPerson = call.began !== undefined && personMoves !== call.began.moves;
    const outcome = (...more: string[]) =>
      [
        unsaid ? o.unlessNavigated : o.outcome,
        ...(byPerson ? [] : [navigated ? "navigated" : "same page"]),
        ...more,
        ...notes(c),
      ].join(" · ");
    const error = o.isError || unsaid ? { isError: true as const } : {};
    if (navigated || !before) return { ...view(outcome(), still), ...error };
    const delta = diffSnapshots(before.snapshot.lines, snapshot.lines);
    const fullChars = snapshot.lines.reduce((sum, line) => sum + line.text.length + 1, 0);
    if (delta.text.length > DELTA_LIMIT * fullChars) return { ...view(outcome(), still), ...error };
    return {
      outcome: outcome(),
      url: port.url(),
      title: port.title(),
      status: [
        still ? "loading: still" : "loaded",
        `${snapshot.elements} elements`,
        "changes only",
        ...partial(snapshot),
      ].join(" · "),
      body: delta.text
        ? cutText(delta.text, pageChars)
        : "(no visible change yet; the page may still be loading or may render later: read to look again)",
      ...error,
    };
  }

  /** A delta cut to one page of text ends with the way to the rest. */
  const CUT_POINTER = "\n… cut; read for the whole page";
  const cutText = (text: string, max: number) =>
    text.length > max ? text.slice(0, Math.max(0, max - CUT_POINTER.length)) + CUT_POINTER : text;

  /** A press, a move and a release: one gesture, at a point of the page's layout (the page is shown unscaled). */
  const mouseMove = (x: number, y: number, stamp: number) => () => [
    {
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseMoved", x, y, timestamp: stamp / 1000 },
    },
  ];
  const mousePress = (x: number, y: number) => () => {
    const at = { x, y };
    return [
      {
        method: "Input.dispatchMouseEvent",
        params: { type: "mousePressed", ...at, button: "left", clickCount: 1 },
      },
      {
        method: "Input.dispatchMouseEvent",
        params: { type: "mouseReleased", ...at, button: "left", clickCount: 1 },
      },
    ];
  };

  /** A key, down and up, for the focused element or the page. */
  const KEYS: Record<
    (typeof BROWSER_KEYS)[number],
    { code: number; text?: string; commands?: string[] }
  > = {
    // Enter is sent as a typed character too (`text`): that is what submits a form.
    Enter: { code: 13, text: "\r" },
    Escape: { code: 27 },
    Tab: { code: 9 },
    ArrowUp: { code: 38 },
    ArrowDown: { code: 40 },
    ArrowLeft: { code: 37 },
    ArrowRight: { code: 39 },
    // The page keys carry the editing command that scrolls a page (see the note for PR 2 at the top: a hidden view stalls either way).
    PageUp: { code: 33, commands: ["scrollPageUp"] },
    PageDown: { code: 34, commands: ["scrollPageDown"] },
    Home: { code: 36 },
    End: { code: 35 },
  };
  /**
   * Whether a select list has the focus: `select`, `other`, or `unknown` when the focus is in a frame that cannot be followed (a chain
   * deeper than the page reads, or a frame or its session that went away meanwhile). Arrow keys and Enter on a focused select open
   * its native menu on macOS. The page's own document answers when the focus is in it; when the focus is in a frame (of the page's
   * process or another), the answer is followed down through the frames and their sessions.
   */
  async function focusedSelect(call: Call, c: CdpSession): Promise<"select" | "other" | "unknown"> {
    const first = await call.until(c.evaluate({ frameId: c.mainFrameId() }, ACTIVE_IS_SELECT));
    if (first !== "frame") return first === true ? "select" : "other";
    const active = await call.until(c.activeElement(OBJECT_GROUP, call.stopped));
    call.check();
    if (active.kind === "element") return active.localName === "select" ? "select" : "other";
    return active.kind === "none" ? "other" : "unknown";
  }
  /** What a submit says when it did not press Enter. */
  const ENTER_NOT_SENT = {
    select:
      "Enter was not sent because a select list has the focus and Enter would open its menu, which cannot be used here; click the button that submits the form",
    unknown:
      "Enter was not sent because the focus is in a frame that cannot be followed (one that just went away, or nested deeper than the page reads), where a select list cannot be ruled out and Enter would open its menu; click the button that submits the form",
  };

  const keyPress = (key: (typeof BROWSER_KEYS)[number]) => () => {
    const { code, text, commands } = KEYS[key];
    const event = { key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
    return [
      {
        method: "Input.dispatchKeyEvent",
        params: text
          ? { type: "keyDown", ...event, text, unmodifiedText: text }
          : { type: "rawKeyDown", ...event, ...(commands ? { commands } : {}) },
      },
      { method: "Input.dispatchKeyEvent", params: { type: "keyUp", ...event } },
    ];
  };

  /** Why a click was refused, as the call says it (`prep` is what PREPARE_CLICK or `prepareFrameClick` answered). */
  function clickRefusal(label: string, prep: any): string {
    const next: Record<string, string> = {
      select: `${label} is a select list, which clicking cannot open; use type with its number and the text of the option to choose`,
      option: `${label} is an option of a select list; use type on the select with the option's text`,
      "unsupported-input": `${label} is a ${quoteBrowserText(String(prep.what), 20)} input, which opens a native picker; ${UNSUPPORTED_INPUTS}`,
      file: prep.directory
        ? `${label} opens a folder chooser, and file upload is not available; continue without it`
        : `${label} opens a file chooser; use upload with the number of the file field and the paths of the files`,
      "not-visible": `${label} is not visible; scroll with press PageDown, or do what shows it first`,
      offscreen: `${label} is outside the part of the page that can be seen and could not be scrolled into view; scroll with press, or use another element`,
      disabled: `${label} is disabled; do what enables it first (fill the required fields) or use another element`,
      covered: `${label} is covered by ${quoteBrowserText(String(prep.by), 70)}; close what is in the way (press Escape, or click its close button), then click again`,
      transformed: `${label} is in a frame that is scaled, rotated or flipped, and a click cannot be placed inside one; use another element, or open the frame's own address`,
      moving: `${label} kept moving while it was scrolled into view (the frames around it were still scrolling); click again`,
      moved: `${label} moved just before the click was to be sent; read the page and try again`,
      routing: `the browser did not confirm that its pointer reached ${label}; no press was sent; read the page and try again`,
      changed: `${label} or its page changed after the pointer moved; no press was sent; read the page and try again`,
      consent: `the send approval or control changed; no press was sent; read the page and try again`,
    };
    return next[prep.reason] ?? `${label} cannot be clicked (${prep.reason})`;
  }

  /* ---------- click an element in a frame ---------- */

  /**
   * What PREPARE_CLICK answers, for an element in a frame (of the page's own process or another). Its checks run in the frame's world,
   * in the frame's session; where to click, and what is on top there, are asked of the browser, because a frame's own geometry is the
   * frame's (offsets of every frame around it, their scroll, borders and padding, would be summed by hand otherwise): the element is
   * scrolled into view by the browser and measured in the page's viewport (`framePoint`, which carries a frame of another process's
   * coordinates into its parent's through the content box of its element), then the node on top at that point is found as a click
   * would find it (`nodeAt`: the page's session, then the session of each frame of another process the point falls in) and judged in
   * its own frame's world (JUDGE_HIT): the element itself, or inside it, is a click that lands; anything else (an element in another
   * frame or process included) covers it.
   */
  type ClickPoint = {
    x: number;
    y: number;
    localX: number;
    localY: number;
    sessionX: number;
    sessionY: number;
  };
  type ClickRefusal = { ok: false; reason: string; [more: string]: unknown };
  type PreparedClick =
    | (ClickPoint & { ok: true; recheck: () => Promise<PreparedClick> })
    | ClickRefusal;
  type ClickPin = { readSends: () => Promise<unknown>; sends: unknown; current: () => boolean };
  const samePoint = (a: ClickPoint, b: ClickPoint) =>
    Math.abs(a.x - b.x) < 0.5 &&
    Math.abs(a.y - b.y) < 0.5 &&
    Math.abs(a.localX - b.localX) < 0.5 &&
    Math.abs(a.localY - b.localY) < 0.5 &&
    Math.abs(a.sessionX - b.sessionX) < 0.5 &&
    Math.abs(a.sessionY - b.sessionY) < 0.5;

  async function prepareFrameClick(
    call: Call,
    c: CdpSession,
    target: NodeHandle,
  ): Promise<PreparedClick> {
    const checked = await onNode(call, c, target, CHECK_CLICK);
    if (checked === "gone") return { ok: false, reason: "gone" };
    if (!checked.ok) return checked;
    const point = await call.until(c.framePoint(target, call.stopped));
    call.check();
    const check = async (
      point: Awaited<ReturnType<CdpSession["framePoint"]>>,
    ): Promise<PreparedClick> => {
      if (!point.ok) return point;
      const hit = await call.until(c.nodeAt(point.x, point.y, call.stopped));
      call.check();
      if (hit === "gone") return { ok: false, reason: "gone" };
      if (!hit) return { ok: false, reason: "covered", by: "nothing" };
      const top = await call.until(
        c.resolveIn(hit.sessionId, hit.frameId, hit.backendNodeId, OBJECT_GROUP),
      );
      call.check();
      if (!top) return { ok: false, reason: "gone" };
      const sameWorld = hit.frameId === target.frameId && hit.sessionId === target.sessionId;
      const verdict = await onNode(call, c, top, JUDGE_HIT, [], sameWorld ? [target.objectId] : []);
      if (verdict === "gone") return { ok: false, reason: "gone" };
      if (!verdict.ok) return verdict;
      const again = await call.until(point.recheck());
      call.check();
      if (!again.ok) return again;
      if (!samePoint(again, point)) return { ok: false, reason: "moved" };
      return {
        ...point,
        recheck: async () => {
          const checked = await onNode(call, c, target, CHECK_CLICK);
          if (checked === "gone") return { ok: false, reason: "gone" };
          if (!checked.ok) return checked;
          return check(await call.until(point.recheck()));
        },
      };
    };
    return check(point);
  }

  async function prepareClick(
    call: Call,
    c: CdpSession,
    target: NodeHandle,
  ): Promise<PreparedClick> {
    if (target.frameId !== c.mainFrameId()) return prepareFrameClick(call, c, target);
    const measure = async (scroll: boolean): Promise<PreparedClick> => {
      const point = await onNode(call, c, target, PREPARE_CLICK, [scroll]);
      if (point === "gone") return { ok: false, reason: "gone" };
      if (!point.ok) return point;
      return {
        ...point,
        localX: point.x,
        localY: point.y,
        sessionX: point.x,
        sessionY: point.y,
        recheck: () => measure(false),
      };
    };
    return measure(true);
  }

  /** A click requires a trusted move receipt, a fresh geometry and control check, and one press/release. */
  async function clickElement(
    call: Call,
    c: CdpSession,
    target: NodeHandle,
    pin: ClickPin,
    begin?: () => void,
    beforePress?: () => boolean,
  ): Promise<
    | { landed: "refused"; prep: ClickRefusal; phase: "initial" | "prepress" }
    | { landed: "unarmed" | "received" | "missed" | "gone" }
  > {
    const current = () => onSameAction(call, c, target) && pin.current();
    const sent = await call.until(
      c.turn(call.stopped, async (dispatch, ended, observeMove) => {
        const operation: Call = {
          ...call,
          stopped: ended,
          check() {
            call.check();
            if (ended()) throw new Error("stopped");
          },
        };
        const refuse = (reason: string) => ({
          landed: "refused" as const,
          prep: { ok: false as const, reason },
          phase: "prepress" as const,
        });
        const prep = await prepareClick(operation, c, target);
        if (ended()) throw new Error("stopped");
        if (!onSamePage(call, c, target)) throw new PageChangedError();
        if (!prep.ok) return { landed: "refused" as const, prep, phase: "initial" as const };
        if (!current()) return refuse("changed");
        begin?.();
        const viewport = await operation.until(c.visualViewport());
        if (!current() || ended()) return refuse("changed");
        // Chromium preserves the supplied event timestamp. A future, unique stamp distinguishes
        // this move from physical input and prior calls at the same coordinates.
        const stamp = Math.max(Date.now() + 1000, lastMoveStamp + 5);
        lastMoveStamp = stamp;
        const routing = observeMove(prep, viewport);
        const armed = await onNode(operation, c, target, ARM_MOVE, [
          stamp,
          prep.localX,
          prep.localY,
        ]);
        if (armed === "gone" || armed === false) return { landed: "unarmed" as const };
        await dispatch(mouseMove(prep.x, prep.y, stamp), current, true);
        call.sent = true;
        const started = clock.now();
        while (true) {
          if (ended()) throw new Error("stopped");
          const receipt = await onNode(operation, c, target, MOVE_RECEIVED, [stamp, false]);
          if (receipt === "gone" || receipt.ambiguous || !current() || !routing())
            return refuse("routing");
          if (receipt.received) break;
          if (clock.now() - started >= POINTER_CONFIRM_MS) return refuse("routing");
          await sleep(operation, POLL_MS);
        }
        if (ended()) throw new Error("stopped");
        const again = await prep.recheck();
        if (ended() || !current() || !routing() || !again.ok || !samePoint(prep, again))
          return refuse("changed");
        const visual = await operation.until(c.visualViewport());
        if (
          visual.offsetX !== viewport.offsetX ||
          visual.offsetY !== viewport.offsetY ||
          visual.scale !== viewport.scale ||
          !current() ||
          !routing()
        )
          return refuse("changed");
        if ((await pin.readSends()) !== pin.sends || !pin.current()) return refuse("consent");
        if (ended()) throw new Error("stopped");
        const clickArmed = await onNode(operation, c, target, ARM_CLICK, [stamp]);
        if (ended()) throw new Error("stopped");
        if (clickArmed === "gone" || clickArmed === false) return refuse("changed");
        const receipt = await onNode(operation, c, target, MOVE_RECEIVED, [stamp, true]);
        if (
          receipt === "gone" ||
          !receipt.received ||
          receipt.ambiguous ||
          !current() ||
          !routing() ||
          ended()
        )
          return refuse("routing");
        try {
          await dispatch(
            mousePress(prep.x, prep.y),
            () => current() && routing() && (beforePress?.() ?? true),
          );
        } catch (error) {
          if (error instanceof PageChangedError) return refuse("changed");
          throw error;
        }
        return { landed: "sent" as const, stamp };
      }),
    );
    if (sent.landed !== "sent") return sent;
    c.markAction();
    const heard = await onNode(call, c, target, CLICK_RECEIVED, [sent.stamp]);
    if (heard === "gone") return { landed: "gone" };
    return { landed: heard.received ? "received" : "missed" };
  }

  /* ---------- upload ---------- */

  /**
   * Puts files in the file field `n` means (itself, its label's, the only one inside it, one that lies over it), or, for anything else, clicks it and answers the
   * chooser the page then opens: the browser turns every chooser into an event (browser-cdp.ts), so no panel opens, and the input behind
   * it is given the files. Only a chooser of the frame that was clicked, in its session, is answered: a frame of another site that asks
   * at the same moment is not given the agent's files, nor is one that asks after the person used the page, or when the element did not
   * hear the click. The page must still be the one the call was worked out on when they are put in.
   */
  async function uploadTo(
    call: Call,
    c: CdpSession,
    verb: string,
    n: number,
    files: string[],
    gate?: DriverSendGate,
    validate?: DriverSendApprovalCheck,
  ): Promise<BrowserResult> {
    const uses = personInput;
    let chooserTarget: NodeHandle | null = null;
    let chooser: ChooserOpened | null = null;
    let foreign = false;
    let ambiguous = false;
    let pressArmed = false;
    let pin: ClickPin | undefined;
    const stop = c.takeChooser((asked) => {
      if (
        !pressArmed ||
        !chooserTarget ||
        chooser ||
        asked.backendNodeId === undefined ||
        personInput !== uses
      ) {
        ambiguous = true;
        return false;
      }
      if (asked.sessionId !== chooserTarget.sessionId || asked.frameId !== chooserTarget.frameId) {
        foreign = true;
        return false;
      }
      chooser = asked;
      return true;
    });
    try {
      const target = await locate(call, c, verb, n);
      if (!target.ok) return target.result;
      chooserTarget = target;
      const { label } = target;
      const gone = () => goneResult(call, c, goneLead(verb, label));
      const count = await onNode(call, c, target, FILE_FIELDS);
      if (count === "gone" || count < 0) return gone();
      if (count > 1)
        return failed(
          `${verb} failed: there are ${count} file fields in ${label}; use the number of the one to use, or of the button that opens it`,
        );
      let started = clock.now();
      let clicked = false;
      const end = (outcome: string, isError = true) =>
        clicked ? finish(call, c, { outcome, started, isError }) : failed(outcome);
      let field: string | null;
      let over: string | null = null;
      if (count === 1) {
        field = await call.until(
          c.nodeFrom(target.objectId, FILE_FIELD_OF, target.sessionId, OBJECT_GROUP),
        );
        call.check();
        c.beginCall();
        started = clock.now();
      } else {
        // No file field: the element is clicked to open a chooser, and a click that would send waits for the user's yes as any click.
        const approval = await authorizeClick(call, c, gate, validate, verb, n, target);
        if (approval === "gone") return gone();
        if ("blocked" in approval) return approval.blocked;
        pin = approval.pin;
        const click = await clickElement(
          call,
          c,
          target,
          pin,
          () => {
            c.beginCall();
            started = clock.now();
          },
          () => {
            if (ambiguous || foreign) return false;
            pressArmed = true;
            return true;
          },
        );
        if (click.landed === "refused") {
          if (click.prep.reason === "gone") return gone();
          if (click.phase !== "initial" || click.prep.reason !== "file")
            return failed(`${verb} failed: ${clickRefusal(label, click.prep)}`);
          // A file field lies over the element (a see-through one over a button): it is what a click there would open.
          over = await call.until(
            c.nodeFrom(target.objectId, FILE_FIELD_OVER, target.sessionId, OBJECT_GROUP),
          );
          call.check();
          if (!over)
            return failed(
              `${verb} failed: a file field lies over ${label} and could not be reached; use its number if it has one`,
            );
          c.beginCall();
          started = clock.now();
        } else if (click.landed === "unarmed") return gone();
        else if (click.landed !== "received") {
          // The element did not hear the click, so what the page asked for, if anything, is not its doing.
          clicked = true;
          return end(
            click.landed === "missed"
              ? `${verb} failed: the click was sent, but ${label} did not report receiving it; nothing was uploaded; read the page to see what it did`
              : `${verb} failed: ${label} went away as it was clicked; nothing was uploaded`,
          );
        } else clicked = true;
        while (
          !over &&
          !chooser &&
          !ambiguous &&
          !foreign &&
          pin.current() &&
          personInput === uses &&
          clock.now() - started < CHOOSER_WAIT_MS
        ) {
          call.check();
          if (!onSamePage(call, c, target)) break;
          await sleep(call, POLL_MS);
        }
        const asked = chooser as ChooserOpened | null;
        if (over) field = over;
        else if (!asked || ambiguous || foreign || !pin.current())
          return end(
            personInput !== uses
              ? `${verb} failed: clicked ${label}, and the user used the page before it asked for files; nothing was uploaded; read the page and try again`
              : foreign
                ? `${verb} failed: clicked ${label}, and another frame of the page asked for files; it was given none`
                : ambiguous || !pin.current()
                  ? `${verb} failed: the file chooser or send approval changed; nothing was uploaded`
                  : `${verb} failed: clicked ${label}, and the page asked for no file; if it opened a menu, upload with the number of the item that chooses a file`,
          );
        else {
          const node = await call.until(
            c.resolveIn(asked.sessionId, asked.frameId, asked.backendNodeId!, OBJECT_GROUP),
          );
          call.check();
          field = node?.objectId ?? null;
        }
      }
      const lost = `${verb} failed: the file field of ${label} went away; nothing was uploaded`;
      if (!field) return end(lost);
      const input = {
        objectId: field,
        ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      };
      const state = await onNode(call, c, input, FILE_FIELD_STATE);
      if (state === "gone" || !state?.file) return end(lost);
      if (state.directory)
        return end(`${verb} failed: ${label} takes a folder, which cannot be uploaded`);
      if (state.disabled) return end(`${verb} failed: the file field of ${label} is disabled`);
      if (files.length > 1 && !state.multiple)
        return end(`${verb} failed: ${label} takes one file; nothing was uploaded`);
      call.check();
      if (!onSameAction(call, c, target) || personInput !== uses)
        return end(`${verb} failed: the page or user input changed; nothing was uploaded`);
      if (pin && over && (await pin.readSends()) !== pin.sends)
        return end(
          `${verb} failed: the file chooser or send approval changed; nothing was uploaded`,
        );
      if (ambiguous || foreign || (pin && !pin.current()) || !onSameAction(call, c, target))
        return end(
          `${verb} failed: the file chooser or send approval changed; nothing was uploaded`,
        );
      call.sent = true;
      if (!(await call.until(c.setFiles(field, files, input.sessionId)))) return end(lost);
      c.markAction();
      const names = files.map((file) => basename(file));
      const listed = (all: string[]) =>
        all
          .slice(0, 5)
          // Marks that turn the direction of the line, or that are not seen, are not part of how a name is shown (the half-space of Persian is).
          .map((name) =>
            quoteBrowserText(name.replace(/(?![\u200c\u200d])[\p{Cc}\p{Cf}]/gu, ""), 80),
          )
          .join(", ") + (all.length > 5 ? ` and ${all.length - 5} more` : "");
      const held = await onNode(call, c, input, FILE_FIELD_NAMES);
      const now =
        !Array.isArray(held) || held.join("\n") === names.join("\n")
          ? []
          : held.length
            ? [`the field now holds ${listed(held.map(String))}`]
            : ["the field is empty again: the page took the files, or turned them down"];
      return finish(call, c, {
        outcome: [`put ${listed(names)} in ${label}`, ...now].join(" · "),
        started,
      });
    } finally {
      stop();
    }
  }

  /* ---------- press with an element number: scroll the box around it ---------- */

  /**
   * Scrolls the box around element `n` (a list, a panel) with the page's own scroll methods: no key, mouse or wheel event is sent.
   * Says how far it moved and, once the page has settled (a lazy list may grow), whether the box is at its end or its top.
   */
  async function scrollBox(
    call: Call,
    c: CdpSession,
    key: (typeof BROWSER_SCROLL_KEYS)[number],
    n: number,
  ): Promise<BrowserResult> {
    const verb = `press ${key} ${n}`;
    const target = await locate(call, c, verb, n);
    if (!target.ok) return target.result;
    const { label } = target;
    // The box is looked for in the document that holds the element: in a frame, the frame's own.
    const inFrame = target.frameId !== c.mainFrameId();
    c.beginCall();
    const started = clock.now();
    const scrolled = await onNode(call, c, target, SCROLL_AT, [key]);
    if (scrolled === "gone" || (!scrolled.ok && scrolled.reason === "gone"))
      return goneResult(call, c, goneLead(verb, label));
    if (!scrolled.ok)
      return failed(
        scrolled.reason === "none"
          ? inFrame
            ? `${verb} failed: nothing scrolls at element ${n}: ${label} is not inside a box of its frame that scrolls up and down; the frame's own page is not scrolled with n: click an element in the frame and use press ${key} without n, or use another element`
            : `${verb} failed: nothing scrolls at element ${n}: ${label} is not inside a box that scrolls up and down; use press ${key} without n to scroll the page`
          : `${verb} failed: cannot scroll with ${key}`,
      );
    c.markAction();
    const down = key === "PageDown" || key === "End";
    const where = scrolled.self ? label : `the box around ${label}`;
    // A lazy list grows when its end is reached: wait for it, then say where the box is. The read is a courtesy: when it fails (the
    // page changed under it, or answered with an error) the scroll that was made is still reported, and only a stop is passed on.
    await settle(call, c, SETTLE_CAP_MS, started);
    let state: any = "gone";
    try {
      state = await onNode(call, c, target, SCROLL_STATE);
    } catch (error) {
      if (call.stopped()) throw error;
    }
    const known = state !== "gone" && state.ok;
    // The box's range runs from its top (min) to its bottom (max), whichever way its offsets count; a pixel short of either is there.
    const edge = !known
      ? ""
      : down
        ? state.after >= state.max - 1
          ? "at the end"
          : ""
        : state.after <= state.min + 1
          ? "at the top"
          : "";
    // How far it went is how far it is from where it was, once the page has settled.
    const moved = Math.round(Math.abs((known ? state.after : scrolled.after) - scrolled.before));
    return finish(call, c, {
      outcome: [
        moved > 0
          ? `scrolled ${where} ${down ? "down" : "up"} ${moved} px`
          : `${where} did not move ${down ? "down" : "up"}`,
        ...(edge ? [edge] : []),
      ].join(" · "),
      started,
    });
  }

  /* ---------- type and fill: one field ---------- */

  type Typed =
    | { ok: true; label: string; chose?: string; notes: string[]; node: NodeHandle }
    /** `gone`: the element is not on the page any more. `touched`: the page may have been changed before it failed. */
    | { ok: false; label: string; reason: string; gone?: boolean; touched?: boolean };

  const refused = (label: string) =>
    `${label} is a password field, or may be one (detection is best effort and a page can disguise a field): refused. Ask the user to enter it themselves`;

  /** Where the page's focus is, followed down through its frames (and their sessions). */
  async function focusNow(call: Call, c: CdpSession): Promise<ActiveElement> {
    const active: ActiveElement = await call.until(c.activeElement(OBJECT_GROUP, call.stopped));
    call.check();
    return active;
  }
  /** Whether that focus is on this node: the same session, frame and node (a node id means something only within its session). */
  const isOn = (active: ActiveElement, node: NodeHandle) =>
    active.kind === "element" &&
    active.frameId === node.frameId &&
    active.sessionId === node.sessionId &&
    active.backendNodeId === node.backendNodeId;

  /** Types `text` into the element `n` names, or chooses the option of a select. */
  async function typeInto(
    call: Call,
    c: CdpSession,
    verb: string,
    n: number,
    text: string,
  ): Promise<Typed> {
    const status = refs.status(n);
    const label = labels.get(n) ?? `[${n}]`;
    if (status === "unknown")
      return {
        ok: false,
        label,
        reason: `no element ${n} has been shown; use a number from the latest result`,
      };
    if (status === "gone") return { ok: false, label, reason: `${label} is gone`, gone: true };
    // A password never gets text, whatever the page does to its type afterwards: once seen as one it stays one, and a field whose
    // attributes could not be read is treated as one too.
    if (refs.isPassword(n) || last?.snapshot.unchecked.has(n))
      return { ok: false, label, reason: refused(label) };
    const ref = await refNode(call, c, n);
    if (!ref.ok) return { ok: false, label, reason: `${label} is gone`, gone: true };
    let node: NodeHandle = ref;
    /** The element doesn't take text, and the text went to the one field inside it (a combobox drawn as a div around an input). */
    let inside = false;
    const focusMoved = `the page moved the focus away from ${label} as it was focused; click ${label} first, then type again`;
    /** Prepares the field (focused, its text selected) and says why not, or null when it is ready. */
    const prepare = async (): Promise<Typed | null> => {
      const prep = await onNode(call, c, node, PREPARE_TYPE, [text]);
      if (prep === "cut")
        return {
          ok: false,
          label,
          reason: `the page navigated while ${label} was being set; if it is a list, an option may have been chosen; read the page before trying again`,
          touched: true,
        };
      if (prep === "gone" || (!prep.ok && prep.reason === "gone"))
        return { ok: false, label, reason: `${label} is gone`, gone: true };
      if (!prep.ok) {
        const reasons: Record<string, string> = {
          "not-visible": `${label} is not visible; scroll with press PageDown, or do what shows it first`,
          disabled: `${label} is disabled; do what enables it first (fill the required fields) or use another element`,
          readonly: `${label} is read-only; use another element`,
          "focus-moved": focusMoved,
        };
        if (prep.reason === "password") {
          refs.markPassword(n);
          return { ok: false, label, reason: refused(label) };
        }
        if (prep.reason === "unsupported-input")
          return {
            ok: false,
            label,
            reason: `${label} is a ${quoteBrowserText(String(prep.what), 20)} input: ${UNSUPPORTED_INPUTS}`,
          };
        if (prep.reason === "not-typeable" && !inside) {
          // A combobox, search box or text box drawn around an input takes its text in that input, as it does for a person who clicks it
          // and types: the one field inside it that takes text gets it.
          const inner = await call.until(c.nodeInside(node, TEXT_FIELD_OF, OBJECT_GROUP));
          call.check();
          if (inner) {
            node = inner;
            inside = true;
            return prepare();
          }
        }
        if (prep.reason === "not-typeable")
          return {
            ok: false,
            label,
            reason: `${label} is not a field that takes text (${quoteBrowserText(String(prep.what), 40)}); use click for buttons, links, checkboxes and radio buttons`,
          };
        if (prep.reason === "no-option")
          return {
            ok: false,
            label,
            reason: `${label} has no option ${quoteBrowserText(text, 40)}; its options are ${quoteBrowserText(
              (prep.options as string[]).join("|") +
                (prep.total > prep.options.length ? `|…(${prep.total})` : ""),
              200,
            )}; use type with the text of one of them`,
          };
        return {
          ok: false,
          label,
          reason: reasons[prep.reason] ?? `${label} cannot be typed into (${prep.reason})`,
        };
      }
      if (prep.kind === "select")
        return {
          ok: true,
          label,
          chose: quoteBrowserText(String(prep.chosen), 60),
          notes: [],
          node,
        };
      return null;
    };
    const prepared = await prepare();
    if (prepared) return prepared;
    // The page's focus, followed from the top down through the frames, must be on this field just before any text is sent, because
    // text goes where the page's focus is. PREPARE_TYPE looked at once, in the field's own document, and the page's own handlers (a
    // timer, a blur handler, a frame that takes the focus) may move the focus after that: from the field to another one of the page,
    // or to a frame.
    let active = await focusNow(call, c);
    if (!isOn(active, node)) {
      // In a frame of another process `el.focus()` is not known to move the browser's focus into the frame. When the focus stopped
      // above the frame (it never entered), a real click on the field moves it, as a person's would; the field is then prepared
      // again (the click took its selection away) and the focus is looked at again. A focus that went somewhere else (a page that
      // took it back, another frame) is not worked around.
      const stoppedAbove =
        node.sessionId !== undefined &&
        (await call.until(c.focusStoppedAbove(active, node, call.stopped)));
      call.check();
      if (!stoppedAbove) return { ok: false, label, reason: focusMoved };
      const readSends = () => clickSends(call, c, node, n);
      const sends = await readSends();
      if (sends !== null)
        return {
          ok: false,
          label,
          reason: `${label} cannot safely be clicked to move focus; click it explicitly first`,
        };
      const clicked = await clickElement(call, c, node, { readSends, sends, current: () => true });
      if (clicked.landed === "refused") {
        if (clicked.prep.reason === "gone")
          return { ok: false, label, reason: `${label} is gone`, gone: true };
        return { ok: false, label, reason: clickRefusal(label, clicked.prep) };
      }
      if (clicked.landed === "unarmed")
        return { ok: false, label, reason: `${label} is gone`, gone: true };
      if (clicked.landed !== "received")
        return {
          ok: false,
          label,
          touched: true,
          reason: `the click that was to move the focus into ${label} was not received by it; read the page, then click ${label} first and type again`,
        };
      // The click is done, whatever comes of the rest: what it did to the page is part of the answer.
      if (!onSamePage(call, c, node)) throw new PageChangedError();
      if (!onSameAction(call, c, node) || (await readSends()) !== sends)
        return { ok: false, label, reason: focusMoved, touched: true };
      const again = await prepare();
      if (again) return again.ok ? again : { ...again, touched: true };
      active = await focusNow(call, c);
      if (!isOn(active, node)) return { ok: false, label, reason: focusMoved, touched: true };
    }
    // The element has the focus and its text is selected: the typed text replaces it.
    const inserted = await call.until(
      c.turn(call.stopped, async (dispatch, ended) => {
        if (!onSamePage(call, c, node)) throw new PageChangedError();
        if (ended() || !onSameAction(call, c, node) || !isOn(await focusNow(call, c), node))
          return false;
        await dispatch(
          () => [{ method: "Input.insertText", params: { text } }],
          () => onSameAction(call, c, node),
        );
        return true;
      }),
    );
    if (!inserted) return { ok: false, label, reason: focusMoved };
    call.sent = true;
    const field = await onNode(call, c, node, READ_FIELD);
    const notes: string[] = [];
    if (field !== "gone" && field.secret) {
      refs.markPassword(n);
      return { ok: false, label, reason: refused(label), touched: true };
    }
    if (field === "gone" || !field.connected)
      notes.push(`${label} was replaced by the page as the text was entered; read the page`);
    else if (!field.active)
      return {
        ok: false,
        label,
        touched: true,
        reason: `the page moved the focus away from ${label} while the text was entered, so the text may be in another field; read the page`,
      };
    else if (field.value !== text)
      notes.push(`${label} shows ${quoteBrowserText(String(field.value), 40)} instead`);
    if (inside) notes.unshift(`typed into the text field inside ${label}`);
    return { ok: true, label, notes, node };
  }

  /* ---------- The actions ---------- */

  /**
   * The send gate. `sends` is the page's name for what would send, or
   * null: null when the action goes on, or the held result, which says what the engine did about it (it asks the user on a card).
   */
  async function authorizeSend(
    call: Call,
    gate: DriverSendGate | undefined,
    validate: DriverSendApprovalCheck | undefined,
    verb: string,
    label: string,
    sends: unknown,
  ): Promise<{ blocked: BrowserResult } | { current: () => boolean }> {
    if (!gate || typeof sends !== "string" || !sends) return { current: () => true };
    const url = port.url();
    const verdict = await gate({ url, control: sends });
    call.check();
    if ("allowed" in verdict && verdict.allowed === true) {
      const current = () =>
        port.url() === url &&
        Boolean(validate?.({ approvalId: verdict.approvalId, url, control: sends }));
      if (current()) return { current };
    }
    return {
      blocked: failed(
        `${verb} held: ${label} would send a message or email; ${"held" in verdict ? verdict.held : "send approval is no longer valid"}`,
      ),
    };
  }

  /**
   * Whether Enter in `node` (a field typed into) would send: the page's name for what sends, null, or "gone" (the field went away, and
   * Enter is not sent).
   */
  async function enterSends(call: Call, c: CdpSession, node: NodeHandle): Promise<unknown> {
    return onNode(call, c, node, SEND_CHECK, ["enter"]);
  }
  const ENTER_GONE = "Enter was not sent: the field went away before it could be checked";
  const ENTER_FOCUS_CHANGED =
    "Enter was not sent: the focused control or what Enter would send changed; read the page and try again";

  type EnterPin = {
    focus: ActiveElement;
    sends: unknown;
    readSends: () => Promise<unknown>;
    current: () => boolean;
  };

  function sameFocus(before: ActiveElement, after: ActiveElement): boolean {
    if (before.kind === "none") return after.kind === "none";
    return (
      before.kind === "element" &&
      after.kind === "element" &&
      before.sessionId === after.sessionId &&
      before.frameId === after.frameId &&
      before.backendNodeId === after.backendNodeId &&
      before.localName === after.localName
    );
  }

  /** Pins the focus, its document and the proposed send before the gate can wait for an approval. */
  async function authorizeEnter(
    call: Call,
    c: CdpSession,
    gate: DriverSendGate | undefined,
    validate: DriverSendApprovalCheck | undefined,
    verb: string,
    label: string,
    node?: NodeHandle,
  ): Promise<{ blocked?: BrowserResult; pin?: EnterPin }> {
    if (!gate) return {};
    if (!onSamePage(call, c, node)) return { blocked: failed(ENTER_FOCUS_CHANGED) };
    const uses = personInput;
    const focus = await focusNow(call, c);
    if (
      focus.kind === "unknown" ||
      (focus.kind === "element" && focus.localName === "select") ||
      (node && !isOn(focus, node))
    )
      return { blocked: failed(ENTER_FOCUS_CHANGED) };
    const epoch = focus.kind === "element" ? c.epochOf(focus.sessionId, focus.frameId) : null;
    const current = () =>
      personInput === uses &&
      onSameAction(call, c, node) &&
      (focus.kind !== "element" || c.epochOf(focus.sessionId, focus.frameId) === epoch);
    const readSends = () =>
      node
        ? enterSends(call, c, node)
        : call.until(c.evaluate({ frameId: c.mainFrameId() }, ACTIVE_SENDS));
    const sends = await readSends();
    if (sends === "gone") return { blocked: failed(ENTER_GONE) };
    if (!node && sends === "frame")
      return {
        blocked: failed(
          "press Enter failed: the focus is in a frame, where whether Enter would send a message can't be checked; click the control instead",
        ),
      };
    if (typeof sends === "string" && sends && focus.kind !== "element")
      return { blocked: failed(ENTER_FOCUS_CHANGED) };
    const checkedFocus = await focusNow(call, c);
    if (!current() || !onSamePage(call, c, node) || !sameFocus(focus, checkedFocus))
      return { blocked: failed(ENTER_FOCUS_CHANGED) };
    const approval = await authorizeSend(call, gate, validate, verb, label, sends);
    if ("blocked" in approval) return approval;
    return { pin: { focus, sends, readSends, current: () => current() && approval.current() } };
  }

  /**
   * Whether a click on `target` would send (the page's check, or the name the snapshot showed): the held result, "gone", or null to go
   * on. For every action that clicks: click, and upload when the element has no file field.
   */
  async function clickSends(
    call: Call,
    c: CdpSession,
    target: NodeHandle,
    n: number,
  ): Promise<string | null> {
    const sends = await onNode(call, c, target, SEND_CHECK, ["click"]);
    if (typeof sends === "string") return sends;
    if (sends !== null) return "gone";
    const shown = names.get(n);
    return shown && SEND_WORD.test(shown) ? shown : null;
  }

  async function authorizeClick(
    call: Call,
    c: CdpSession,
    gate: DriverSendGate | undefined,
    validate: DriverSendApprovalCheck | undefined,
    verb: string,
    n: number,
    target: { label: string } & NodeHandle,
  ): Promise<{ blocked: BrowserResult } | { pin: ClickPin } | "gone"> {
    const readSends = () => clickSends(call, c, target, n);
    const sends = await readSends();
    if (sends === "gone") return "gone";
    const approval = await authorizeSend(call, gate, validate, verb, target.label, sends);
    if ("blocked" in approval) return approval;
    return { pin: { readSends, sends, current: approval.current } };
  }

  const api = (
    signal: AbortSignal,
    gate?: DriverSendGate,
    validate?: DriverSendApprovalCheck,
  ): DriverApi => ({
    open: ({ url }) =>
      run(signal, async (call) => {
        let href: string;
        try {
          const parsed = new URL(String(url));
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
            return failed("open failed: only http and https addresses can be opened");
          href = parsed.href;
        } catch {
          return failed("open failed: not a valid address");
        }
        const c = (await session(call, true)) as CdpSession;
        c.beginCall();
        // The agent goes to a page of its own choosing: what the person did to the one before is not news to it, and the rule about their
        // use of a page starts over on the new one.
        person = { moved: null, used: false };
        heldForUse = false;
        carried = false;
        return afterNavigation(call, c, `opened ${cleanBrowserUrl(href)}`, port.navigate(href));
      }),

    read: ({ cursor, query }) =>
      run(signal, async (call) => {
        const c = await session(call, false);
        if (!("collectAx" in c)) return c;
        // Said by this read, once; a cursor into text the person has moved on from is not read, the page is read afresh.
        const meanwhile = person.used ? [PERSON_USED] : [];
        const stale = person.moved !== null || person.used;
        const uses = personUses;
        if (cursor !== undefined && !stale) {
          const page = Number(cursor);
          if (!last) await snapshotNow(call, c);
          const total = Math.max(1, last!.pages.length);
          if (!Number.isInteger(page) || page < 1 || page > total)
            return failed(`read failed: cursor must be a page from 1 to ${total}`);
          return view(
            [`read cursor=${page}`, ...notes(c)].join(" · "),
            c.activity(STALE_REQUEST_MS).loading,
            page,
          );
        }
        c.beginCall();
        const snapshot = await snapshotNow(call, c);
        // Told by this read: unless the person used the page again while it was read.
        if (personUses === uses) person.used = false;
        const still = c.activity(STALE_REQUEST_MS).loading;
        if (query !== undefined) {
          const { hits, total } = searchLines(snapshot.lines, query);
          return {
            outcome: [
              `read query ${quoteBrowserText(query, 40)} · ${total} matching line${total === 1 ? "" : "s"}${
                total > hits.length ? ` (first ${hits.length} shown)` : ""
              }`,
              ...meanwhile,
              ...notes(c),
            ].join(" · "),
            url: port.url(),
            title: port.title(),
            status: [
              still ? "loading: still" : "loaded",
              `${snapshot.elements} elements`,
              ...partial(snapshot),
            ].join(" · "),
            body: hits.join("\n") || "(none)",
          };
        }
        return view(["read", ...meanwhile, ...notes(c)].join(" · "), still);
      }),

    click: ({ n }) =>
      run(signal, async (call) => {
        if (!Number.isInteger(n)) return failed("click failed: n must be the number of an element");
        const c = await session(call, false);
        if (!("collectAx" in c)) return c;
        const verb = `click ${n}`;
        return acting(call, c, verb, async () => {
          const target = await locate(call, c, verb, n);
          if (!target.ok) return target.result;
          const { label } = target;
          // A control named for sending waits for the user's yes (its page name, or the name the snapshot showed).
          const approval = await authorizeClick(call, c, gate, validate, verb, n, target);
          if (approval === "gone") return goneResult(call, c, goneLead(verb, label));
          if ("blocked" in approval) return approval.blocked;
          let started = 0;
          let epoch = 0;
          const clicked = await clickElement(call, c, target, approval.pin, () => {
            c.beginCall();
            started = clock.now();
            epoch = c.epochOf(target.sessionId, target.frameId);
          });
          if (clicked.landed === "refused") {
            if (clicked.prep.reason === "gone") return goneResult(call, c, goneLead(verb, label));
            return failed(`${verb} failed: ${clickRefusal(label, clicked.prep)}`);
          }
          const landed = clicked.landed;
          if (landed === "unarmed") return goneResult(call, c, goneLead(verb, label));
          // A click is called a click only when the element heard it. It went away as it was clicked (a link that navigated, a frame
          // that was removed): then only if the document changed.
          const unheard = `${verb} failed: the click was sent, but ${label} did not report receiving it; read the page to see what it did`;
          if (landed === "missed")
            return finish(call, c, { outcome: unheard, started, isError: true });
          return finish(call, c, {
            outcome: `clicked ${label}`,
            started,
            ...(landed === "gone"
              ? {
                  alsoNavigated: () => c.epochOf(target.sessionId, target.frameId) !== epoch,
                  unlessNavigated: `${verb} failed: the click was sent, but ${label} went away before it could report receiving it; read the page to see what it did`,
                }
              : {}),
          });
        });
      }),

    upload: ({ n, files }) =>
      run(signal, async (call) => {
        if (
          !Number.isInteger(n) ||
          !Array.isArray(files) ||
          files.length === 0 ||
          files.some((file) => typeof file !== "string" || !isAbsolute(file))
        )
          return failed(
            "upload failed: n must be the number of an element and files a list of absolute paths",
          );
        const c = await session(call, false);
        if (!("collectAx" in c)) return c;
        const verb = `upload ${n}`;
        return acting(call, c, verb, () => uploadTo(call, c, verb, n, files, gate, validate));
      }),

    type: ({ n, text, submit }) =>
      run(signal, async (call) => {
        if (!Number.isInteger(n) || typeof text !== "string")
          return failed("type failed: n must be the number of an element and text a string");
        const c = await session(call, false);
        if (!("collectAx" in c)) return c;
        const verb = `type ${n}`;
        return acting(call, c, verb, async () => {
          c.beginCall();
          const started = clock.now();
          const typed = await typeInto(call, c, verb, n, text);
          if (!typed.ok) {
            if (typed.gone) return goneResult(call, c, goneLead(verb, typed.label));
            const outcome = `${verb} failed: ${typed.reason}`;
            return typed.touched
              ? finish(call, c, { outcome, started, isError: true })
              : failed(outcome);
          }
          // A page that is not the one the text went into is not asked which element has the focus: what it answers is not about the
          // field, and Enter is not sent to it whatever it says. Choosing an option leaves the focus where it was: with a select in
          // focus, Enter would open its native menu.
          const stranded = submit && !onSamePage(call, c, typed.node) ? strandedBy(call) : null;
          const focus = submit && !stranded ? await focusedSelect(call, c) : "other";
          const selectBlocked = focus === "other" ? undefined : ENTER_NOT_SENT[focus];
          // Enter that would send waits for the user's yes: the text stays typed, Enter is not sent.
          const approval =
            submit && !stranded && !selectBlocked
              ? await authorizeEnter(
                  call,
                  c,
                  gate,
                  validate,
                  `${verb}: Enter`,
                  typed.label,
                  typed.node,
                )
              : {};
          const blocked = selectBlocked ?? approval.blocked?.outcome;
          const entered =
            stranded ??
            (submit && !onSamePage(call, c, typed.node)
              ? strandedBy(call)
              : submit && !blocked
                ? await pressEnter(call, c, typed.node, approval.pin)
                : null);
          c.markAction();
          // What went out, said without the text (a code, a secret): the page the text went into is not the one that is there.
          const went = typed.chose ? `chose in ${typed.label}` : `typed into ${typed.label}`;
          if (entered === "taken") return goneResult(call, c, `${went}; Enter was not sent`);
          const what = typed.chose
            ? `chose ${typed.chose} in ${typed.label}`
            : `typed ${quoteBrowserText(text, 40)} into ${typed.label}`;
          return finish(call, c, {
            outcome: [
              entered === "moved" ? went : what + (entered === "sent" ? " and pressed Enter" : ""),
              // What was read of the field is about the page the text went into, not the one it is now.
              ...(entered === "moved" ? [] : typed.notes),
              ...(entered === "moved" ? [ENTER_MOVED] : []),
              ...(blocked ? [blocked] : []),
              ...(entered === "focus-changed" ? [ENTER_FOCUS_CHANGED] : []),
            ].join(" · "),
            started,
            ...(blocked || entered === "focus-changed" ? { isError: true } : {}),
          });
        });
      }),

    fill: ({ fields, submit }) =>
      run(signal, async (call) => {
        if (
          !Array.isArray(fields) ||
          fields.length === 0 ||
          fields.some((f) => !f || !Number.isInteger(f.n) || typeof f.text !== "string")
        )
          return failed("fill failed: fields must be a list of {n, text}");
        const c = await session(call, false);
        if (!("collectAx" in c)) return c;
        return acting(call, c, "fill", async () => {
          c.beginCall();
          const started = clock.now();
          const notes: string[] = [];
          let done = 0;
          let last: NodeHandle | null = null;
          for (const [i, field] of fields.entries()) {
            const verb = `fill field ${i + 1} (${field.n})`;
            let typed: Awaited<ReturnType<typeof typeInto>>;
            try {
              typed = await typeInto(call, c, verb, field.n, field.text);
            } catch (error) {
              // The page is not the one this field was read in: its text was not sent (what the earlier fields sent is counted).
              if (!(error instanceof PageChangedError)) throw error;
              return goneResult(
                call,
                c,
                `fill stopped at field ${i + 1} (${field.n}): its text was not sent`,
                done === 0 ? "" : `; ${done} earlier field${done === 1 ? " was" : "s were"} filled`,
              );
            }
            if (!typed.ok) {
              const earlier =
                done === 0 && !typed.touched
                  ? ""
                  : `; ${done} earlier field${done === 1 ? " was" : "s were"} filled`;
              if (typed.gone)
                return goneResult(
                  call,
                  c,
                  `fill stopped at field ${i + 1} (${field.n}): ${typed.label} is gone`,
                  earlier,
                );
              const outcome = `fill stopped at field ${i + 1} (${field.n}): ${typed.reason}${earlier}`;
              // What the fields before it did to the page is part of the answer: settle once and show it.
              return done === 0 && !typed.touched
                ? failed(outcome)
                : finish(call, c, { outcome, started, isError: true });
            }
            done++;
            last = typed.node;
            notes.push(...typed.notes);
          }
          const stranded = submit && last && !onSamePage(call, c, last) ? strandedBy(call) : null;
          const focus = submit && !stranded ? await focusedSelect(call, c) : "other";
          const selectBlocked = focus === "other" ? undefined : ENTER_NOT_SENT[focus];
          // Enter that would send waits for the user's yes: the fields stay filled, Enter is not sent.
          const approval =
            submit && !stranded && !selectBlocked && last
              ? await authorizeEnter(
                  call,
                  c,
                  gate,
                  validate,
                  "fill: Enter",
                  `the field ${fields[fields.length - 1].n}`,
                  last,
                )
              : {};
          const blocked = selectBlocked ?? approval.blocked?.outcome;
          const entered =
            stranded ??
            (submit && last && !onSamePage(call, c, last)
              ? strandedBy(call)
              : submit && !blocked && last
                ? await pressEnter(call, c, last, approval.pin)
                : null);
          c.markAction();
          const went = `filled ${done} field${done === 1 ? "" : "s"} (${fields.map((f) => f.n).join(", ")})`;
          if (entered === "taken") return goneResult(call, c, `${went}; Enter was not sent`);
          return finish(call, c, {
            outcome: [
              went + (entered === "sent" ? " and pressed Enter" : ""),
              ...notes,
              ...(entered === "moved" ? [ENTER_MOVED] : []),
              ...(blocked ? [blocked] : []),
              ...(entered === "focus-changed" ? [ENTER_FOCUS_CHANGED] : []),
            ].join(" · "),
            started,
            ...(blocked || entered === "focus-changed" ? { isError: true } : {}),
          });
        });
      }),

    press: ({ key, n }) =>
      run(signal, async (call) => {
        if (!(BROWSER_KEYS as readonly string[]).includes(key))
          return failed(`press failed: key must be one of ${BROWSER_KEYS.join(", ")}`);
        if (n !== undefined) {
          if (!(BROWSER_SCROLL_KEYS as readonly string[]).includes(key))
            return failed(
              `press ${key} failed: n goes only with ${BROWSER_SCROLL_KEYS.join(", ")}; ${key} acts on the page, so leave n out`,
            );
          if (!Number.isInteger(n) || n < 1)
            return failed("press failed: n must be the number of an element");
        }
        const c = await session(call, false);
        if (!("collectAx" in c)) return c;
        if (n !== undefined)
          return acting(call, c, `press ${key} ${n}`, () =>
            scrollBox(call, c, key as (typeof BROWSER_SCROLL_KEYS)[number], n),
          );
        return acting(call, c, `press ${key}`, async () => {
          // On macOS these open a select's native menu, which no one can use here.
          if (key === "ArrowUp" || key === "ArrowDown" || key === "Enter") {
            const focus = await focusedSelect(call, c);
            if (focus !== "other")
              return failed(
                `press ${key} failed: ` +
                  (focus === "select"
                    ? `a select list has the focus, and ${key} would open its menu, which cannot be used here; use type with the select's number and the text of the option`
                    : `the focus is in a frame that cannot be followed (one that just went away, or nested deeper than the page reads), where a select list cannot be ruled out and ${key} would open its menu, which cannot be used here; click an element of the page itself first`) +
                  (key === "Enter" ? ", or click the button that submits the form" : ""),
              );
          }
          // Enter that would send (a focused send control, a message box, a send form) waits for the user's yes.
          const approval =
            key === "Enter"
              ? await authorizeEnter(call, c, gate, validate, "press Enter", "the focused element")
              : {};
          if (approval.blocked) return approval.blocked;
          c.beginCall();
          const started = clock.now();
          if (approval.pin) {
            const entered = await pressEnter(call, c, undefined, approval.pin);
            if (entered !== "sent") return failed(ENTER_FOCUS_CHANGED);
          } else await call.until(send(call, c, keyPress(key as (typeof BROWSER_KEYS)[number])));
          c.markAction();
          return finish(call, c, { outcome: `pressed ${key}`, started });
        });
      }),

    screenshot: ({ full = false } = {}) =>
      run(signal, async (call) => {
        const c = await session(call, false);
        if (!("collectAx" in c)) return c;
        // A page that failed to load shows the browser's own page or nothing: its picture would pass for the site's.
        const failure = port.failure();
        if (failure)
          return failed("screenshot failed: the page did not load; use open again", {
            url: failure.url,
          });
        c.beginCall();
        // What was just done to the page, or what it is still fetching, is let finish first.
        const still = await settle(call, c, SETTLE_CAP_MS);
        const { width, height, parts } = await call.until(c.pictures(full));
        call.check();
        const shows = parts.map(
          (part, i) =>
            `picture ${i + 1}: ${part.top} to ${part.top + part.height} px from the top of the page`,
        );
        const shown = parts[parts.length - 1].top + parts[parts.length - 1].height;
        return {
          outcome: ["took a screenshot", ...notes(c)].join(" · "),
          url: port.url(),
          title: port.title(),
          status: [still ? "loading: still" : "loaded", `the page is ${width}x${height} px`].join(
            " · ",
          ),
          body: [
            ...shows,
            ...(width > SHRUNK_OVER
              ? [`The pictures are wider than ${SHRUNK_OVER} px, so you see them shrunk.`]
              : []),
            ...(full && shown < height
              ? [`The page goes on for ${height - shown} px more that are not shown.`]
              : []),
          ].join("\n"),
          pictures: parts.map((part) => part.data),
        };
      }),

    resize: ({ device, landscape, width, height }) =>
      run(signal, async (call) => {
        const c = await session(call, false);
        if (!("collectAx" in c)) return c;
        const choice =
          device === "pane"
            ? null
            : parseDevice(
                device === undefined
                  ? { width, height }
                  : { id: device, ...(landscape ? { landscape: true } : {}) },
              );
        if (device !== "pane" && !choice)
          return failed("resize failed: that is no device, or no size from 100 to 8192");
        if (!port.resize) return failed("resize failed: this browser cannot change its size");
        const held = await heldBack(call, c, "resize");
        if (held) return held;
        c.beginCall();
        // A resize that fails leaves what the person did still to be told, as `back` does.
        try {
          const userAgent = () => desiredSize?.device?.shape.agent?.userAgent ?? "";
          const before = userAgent();
          port.resize(choice);
          // The manager has told this driver the new layout by now: wait until the page has it.
          if (desiredSize) await call.until(c.setViewport(desiredSize));
          // The quiet the page is waited for starts at the new size: a list may load more for it.
          c.markAction();
          const still = await settle(call, c, SETTLE_CAP_MS);
          await snapshotNow(call, c);
          call.check();
          const shape = choice && deviceShape(choice);
          const size = shape ? `${shape.width}x${shape.height}` : "";
          const what = !choice
            ? "the pane's size"
            : "id" in choice
              ? `${DEVICES[choice.id].name}${choice.landscape ? " turned" : ""} (${size})`
              : size;
          return view(
            [
              `resized to ${what}`,
              ...(userAgent() === before
                ? []
                : ["open the address again so the site answers for this device"]),
              ...notes(c),
            ].join(" · "),
            still,
          );
        } finally {
          keepCarried();
        }
      }),

    back: () =>
      run(signal, async (call) => {
        const c = await session(call, false);
        if (!("collectAx" in c)) return c;
        const held = await heldBack(call, c, "back");
        if (held) return held;
        c.beginCall();
        try {
          return await afterNavigation(call, c, "went back", port.back());
        } finally {
          keepCarried();
        }
      }),
  });

  return {
    /** The actions bound to one call's abort signal: when it aborts, the waits stop and nothing more is sent to the page. */
    forCall: api,
    /**
     * Tells the driver the size the page is laid out at: the pane's own, unscaled (a size is whole pixels between `MIN_VIEWPORT` and
     * `MAX_VIEWPORT`). The change is ordered with the input around it: a click already on its way finishes first, and the next one is
     * worked out in the new layout. The last size told is kept for a tab that attaches later. Rejects when the tab is gone.
     */
    async setViewport(size: PageLayout): Promise<void> {
      if (disposed) throw new Error(goneText(goneWhy));
      if (
        !size ||
        !Number.isFinite(size.width) ||
        !Number.isFinite(size.height) ||
        size.width < 1 ||
        size.height < 1
      )
        throw new RangeError("the size must be a width and a height of at least 1 pixel");
      desiredSize = clampLayout(size);
      if (cdp && !cdp.isClosed()) await cdp.setViewport(desiredSize);
    },
    /**
     * The name the page gave the element `n` names, as it was last shown (raw page data: the caller cleans it before it shows it), or
     * undefined for a ref that was never shown or has no name.
     */
    nameOf(n: number): string | undefined {
      return names.get(n);
    },
    /** Detaches from the tab. Further calls fail with "tab closed". */
    dispose() {
      // Safe to call again: it cleans whatever is attached now.
      if (!disposed) {
        disposed = true;
        for (const stop of off) stop();
      }
      last = null;
      stuck = null;
      labels.clear();
      names.clear();
      forgetNotices();
      promised.clear();
      pageMoved = false;
      desiredSize = null;
      state = "dead";
      cdp?.close("released");
      cdp = null;
      notifyGone();
    },
  };
}
export type BrowserDriver = ReturnType<typeof createBrowserDriver>;
