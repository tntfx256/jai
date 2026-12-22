/**
 * What the agent driver needs from the browser manager, and nothing else. The driver (browser-driver.ts) and the CDP session
 * (browser-cdp.ts) know only this: Electron is never imported, so both run under plain node against a fake port. The manager
 * implements the port in the stage that wires the driver in; until then only tests do.
 *
 * Navigation goes through the manager (`openUrl(chatId, url, "agent")`), so the scheme rules, failure states and the pop-up handler
 * apply to the agent exactly as they do to a person.
 */

import type { DeviceChoice } from "./browser-devices.ts";
import { escapeBrowserText } from "@jai/plugin-api/browser-text";

/** Pointer coordinates in the page, the target document and the root viewport of its CDP session. */
export type MovePoint = {
  x: number;
  y: number;
  localX: number;
  localY: number;
  sessionX: number;
  sessionY: number;
  /** The point in the viewport of each frame of another process between the target's and the page: a frame in a frame. */
  between?: { x: number; y: number }[];
};

/** The layout viewport projected into the view on screen, including Chromium's mobile page zoom. */
export type VisualViewport = { offsetX: number; offsetY: number; scale: number };
export type NativeMovePoint = MovePoint & { viewX: number; viewY: number };

/** Hold the inspector off for the entire mouse turn. `release` is safe before `ready` resolves. */
export interface InputTurn {
  ready: Promise<void>;
  current(): boolean;
  release(): void;
}

/** The host observes native events independently of the isolated-world routing receipt. */
export interface MoveObservation {
  current(): boolean;
  release(): void;
}

/** The part of Electron's `webContents.debugger` the session uses. */
export interface DebuggerLike {
  attach(protocolVersion?: string): void;
  detach(): void;
  isAttached(): boolean;
  /** Optional host coordination for a real browser manager. Plain debugger fixtures do not own an inspector. */
  beginInputTurn?(): InputTurn;
  observeMove?(point: NativeMovePoint): MoveObservation;
  /**
   * Electron's version rejects an empty or undefined `sessionId` ("Empty session id is not allowed"), and reports the page's own session
   * as "" in events. The session never passes one on, and a wrapper around the real debugger must not either: leave the argument out.
   */
  sendCommand(method: string, params?: object, sessionId?: string): Promise<any>;
  removeListener(event: "message" | "detach", listener: (...args: any[]) => void): unknown;
  on(
    event: "message",
    listener: (event: unknown, method: string, params: any, sessionId?: string) => void,
  ): unknown;
  on(event: "detach", listener: (event: unknown, reason: string) => void): unknown;
}

/** Time, so the waiting rules can be run against a clock the test drives. */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** How a navigation ended, once the page finished loading or the load failed. `reason` is a short phrase for the model. */
export type NavigateResult = { ok: true } | { ok: false; reason: string };
/** A page that did not load, as the manager's tab state says. */
export interface PortFailure {
  kind: "offline" | "certificate" | "failed";
  url: string;
}
/**
 * Something the manager did on the agent's behalf, or refused to: a pop-up that opened in this tab, a download it saved, a permission it
 * denied. `download` is set on the notices of a download (it began; it ended, saved or not): the driver tells that it began only if it
 * has not ended by the time the outcome is written, tells every end of a download it told as begun, and never counts one download twice.
 * The text of a download's notice is host-written with its page-derived parts quoted (`quoteBrowserText`, browser-downloads.ts): the driver
 * puts it in the outcome as it is, neither escaped again nor cut.
 */
export interface PortNotice {
  kind: "popup" | "download" | "saved" | "permission" | "blocked" | "crashed" | "app";
  text: string;
  download?: { id: number; phase: "started" | "ended" };
}
/**
 * Why the tab is gone: closed for being unused, closed by the person (`closed-by-user`, from the pane), given up to stay within the view
 * cap, crashed, found stuck by the driver (it did not answer input), released by its chat, or the app is quitting.
 */
export type GoneReason =
  | "closed"
  | "closed-by-user"
  | "evicted"
  | "crashed"
  | "stuck"
  | "released"
  | "quit";

/** What a call on a tab that is gone says, whatever the reason except the person's close. */
export const TAB_CLOSED = "tab closed; open again";
/** What the agent may do once the person closed its tab: the same words in the sentence a call fails with and in the note. */
const CLOSED_CHOICES =
  "You can go on without it, answer, or ask why in your reply. Open a page again only if the task still needs one.";
/**
 * What a call says when the person closed the tab. Host words, with no page text in them. The role of the chat is not known here (the
 * engine words the choices per role elsewhere), so this is the plain sentence, and it has to read right for every role: "ask why in your
 * reply" is true for a chat (its reply is to the user) and an agent (its reply goes to the chat that started it, which can ask), where
 * "ask the user why" would not be: an agent has no way to the user.
 */
export const CLOSED_BY_USER = `The user closed this browser tab. ${CLOSED_CHOICES}`;
/**
 * What the engine tells the model, behind its own label ("Note from JAI (not from the user): "), when the person closed its tab and no
 * call has told it yet and none is running: at the model's next step, or at its chat's next turn. The same choices as the sentence a call
 * fails with, so what the agent reads is the same whichever way it hears.
 */
export const CLOSED_NOTE = `the user closed your browser tab. ${CLOSED_CHOICES}`;
/**
 * The one place a reason becomes the words a call fails with. `reason` is a string and not a `GoneReason` because the CDP session is
 * also closed with whatever Electron says when its debugger detaches ("target closed", "replaced_with_devtools"): those, and every
 * reason but the person's close, are the plain words.
 */
export const goneText = (reason: string | null | undefined): string =>
  reason === "closed-by-user" ? CLOSED_BY_USER : TAB_CLOSED;

/**
 * What the person did to the tab that the agent must hear of: they took it to another page from the pane (the address, Back, Forward,
 * Go Back from an error page; `url` is the address it goes to, or null when it is not known yet), reloaded it, or used its page (a
 * press or a key of theirs in it: not moving the mouse, scrolling, or the app's own shortcuts). Said when they act, before the page
 * commits: an action the agent worked out on the page before is not sent after.
 */
export type PersonEvent =
  | { kind: "navigated"; url: string | null }
  | { kind: "reloaded" }
  | { kind: "used" }
  | { kind: "input" };

/** The longest host a sentence names: it must stay inside what a result keeps of a note. */
const HOST_CHARS = 60;
/**
 * What the agent is told of a person's navigation or reload, in the browser's own words: where the tab went by its host (the URL
 * parser's, never a word of the page, cut short and escaped), and that the numbers it holds are of the page before.
 */
export const personSaid = (
  event: Exclude<PersonEvent, { kind: "used" } | { kind: "input" }>,
): string => {
  if (event.kind === "reloaded")
    return "the user reloaded this page; earlier element numbers are gone";
  let host = "";
  try {
    host = new URL(String(event.url)).host.replace(/^www\./, "");
  } catch {}
  if (host.length > HOST_CHARS) host = host.slice(0, HOST_CHARS - 1) + "…";
  return `the user took this tab to another page${host ? ` (${escapeBrowserText(host)})` : ""}; earlier element numbers are gone`;
};
/** What the agent is told when the person used the page since its last call. */
export const PERSON_USED = "the user used this page since your last call";

export interface PortEvents {
  /** The tab committed a page: a new document, or a change of address within the same one (`inPage`). */
  navigated: { url: string; inPage: boolean };
  person: PersonEvent;
  notice: PortNotice;
  gone: { reason: GoneReason };
}

export interface BrowserPort {
  /**
   * Resolves when the tab has a view with a committed document (about:blank at least), so the debugger can attach. A view with no
   * committed page does not answer debugger commands. Brings the tab back after `gone`: the next call starts a fresh one. May wait for
   * a place among the tabs, and rejects when there is none. `page`: the call is about the page the tab has, so one that gave its page up to
   * save memory loads it again (a call that goes to another address does not need it).
   */
  ready(options?: { page?: boolean }): Promise<void>;
  /** The tab has a page that was opened (or gave one up that can be loaded again): a call other than `open` may attach to it. */
  hasPage?(): boolean;
  /** The tab's debugger. Throws when the tab is gone. */
  debugger(): DebuggerLike;
  /** Draws the tab as a device, or with `null` at the pane's size again, for as long as the agent has the tab. */
  resize?(choice: DeviceChoice | null): void;
  /** Loads an address (http or https) in the tab and resolves when it has loaded or failed, like Electron's loadURL. */
  navigate(url: string): Promise<NavigateResult>;
  /**
   * Goes back one page and resolves when that page has loaded; `{ ok: false }` when there is no earlier page. The blank page a tab
   * starts on is not a page that was opened: back from the first page is `{ ok: false }`, not a return to it.
   */
  back(): Promise<NavigateResult>;
  url(): string;
  title(): string;
  /** The page's load failure, when the tab shows one. */
  failure(): PortFailure | null;
  /** Subscribes; returns the function that unsubscribes. */
  on<K extends keyof PortEvents>(event: K, listener: (payload: PortEvents[K]) => void): () => void;
}
