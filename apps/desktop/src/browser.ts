/**
 * The Browser pane's engine, in the main process: one native web view per tab, the rules that decide what a page may do, and the
 * events the pane draws from. Electron is never imported here: everything it provides comes in through `Deps`, so the rules run
 * under plain node in tests (see browser.test.mjs) and the real objects are wired in main.ts.
 *
 * The rules, enforced here and not by anything a page or a model says:
 * - one persistent partition for people's tabs, so a sign-in survives a restart and nothing else in the app shares it;
 * - the web views get no preload and no node, run sandboxed with context isolation, and never see the app's API;
 * - a tab can be drawn as a device (browser-devices.ts). While a person's tab has one, the manager holds the view's debugger for it
 *   (no domain enabled) and clears its overrides before letting go; while an agent has the tab, its driver sends them;
 * - the address field opens an address, and searches Google for words that are no address (`searchUrl`);
 * - a main frame goes only to http and https, with no user name or password in the address (every redirect checked); anything
 *   else is refused with a notice, whoever has the tab;
 * - permissions, devices and screen sharing are refused, except writing to the clipboard (`PAGE_GRANTS`); a link to another app
 *   (mailto:, zoommtg: …) is asked on JAI's card after the person's press and opened by macOS on their yes (`askAppLink`), never for an
 *   agent's page; a site asking for a certificate gets the one the person chooses on the card (`chooseClientCertificate`); a certificate
 *   error is refused, except for an address on this Mac (localhost, *.localhost, 127.x.x.x, ::1) asked for by a page on this Mac or opened
 *   as the page itself (`acceptsInvalidCertificate`), and for a certificate the person went on past with Continue to the site; a download
 *   is the one thing a page
 *   asks for that is done: it is saved to the person's Downloads folder, without asking, under a plain file name that is never one already
 *   there and marked as a file from the Internet (browser-downloads.ts), and the person and, for an agent's tab, the agent are told how it
 *   ended, see `saveDownload`;
 * - a pop-up the person caused (their press or key within `ACTIVATION_MS`) opens as a tab of its own, on show, linked to its page
 *   (`openPopup`); one a page opens on its own is held, with Open It; an agent's page, a full set of tabs or a page on this Mac loads it
 *   in the tab that asked, and a form that POSTs into a new window on its own is refused, not sent as a GET. An agent's driver hears each
 *   of these in its own words (what became of the page and of the element numbers it holds), see `notify`;
 * - a page's alert() and confirm() never show a native message box. The view host gives the manager each dialog (`pageDialog`): it is
 *   answered quietly while an agent's call runs in the tab or the person is not looking at it (an alert returns, a confirm is false), and
 *   held for JAI's own card otherwise (browser-dialogs.ts has the rules, docs/browser-dialogs-plan.md the reasons). While the person has a
 *   card to answer, an agent's call there is refused at once: the page is frozen, and nothing sent to it would be answered.
 *
 * Tabs. A chat has one set of tabs (the chat at the top of the chain of chats, `Deps.rootChatId`; MAX_TABS at most), and everyone uses any of
 * them: the person from the pane, and the chat's agents (its own and the ones it started). A tab has an id (`t1`) that is never used
 * again while the app runs; a call about one names its chat and its id, and naming one makes nothing. What differs between tabs is only who
 * opened it (one an agent opened and nobody else has used closes when it is idle) and which agent has it now, if any:
 * - an agent has a tab while it works in it (its seat, `Tab.agent`; AGENT_TABS with a page at most, counted apart from the others): the agent
 *   driver (browser-driver.ts) drives it through the port this manager implements (browser-port.ts), and is the one debugger on the page. A
 *   call takes the seat from an agent with no call running there, which is told at its next call; one whose call runs keeps it, and the
 *   other is told the tab is in use. It ends AGENT_IDLE_MS after the last call (not while its chat works a turn that has used the tab);
 * - an agent's calls go to the tab they name (`tab`), else to its own: the one it used last, kept by id, never the one on show. An `open`
 *   that names none never takes over a page the person opened. Element numbers come from one counter for the set, and the fields that were
 *   seen as passwords are the tab's: both hold across a change of agent;
 * - the view of a tab an agent has lives in a never-shown holder window and is never hidden (`setVisible(false)`): a view whose compositor
 *   is hidden produces frames only now and then, so keyboard scrolling and IntersectionObserver stall. "Shown" means moved into the
 *   window's pane, and back into the holder when it leaves the pane. The page is laid out at the pane's own size, unscaled, and the
 *   driver is told that size (`ViewportSize`) each time it changes, in whole pixels. A tab that is not on show keeps the size it
 *   last had, in the holder (the holder window is made at least as large as the largest view in it), so hiding the pane, a dialog's
 *   still or another tab does not lay the page out again; a tab no pane has shown yet takes the size the pane last had in this
 *   window, once, when its view is made, and 1280x800 when it never had one. A person's view that an agent is given moves there as it is
 *   (measured: its form, scroll and focus stay), and back to the main window, hidden unless it is on show, when the agent leaves it;
 * - every view that is not shown is muted;
 * - a tab an agent opened closes when its chat is removed, and when the agent leaves it idle, unless the
 *   person has used it or another agent has it (or, for being idle, it is on show). It gives its page up when the cap needs its place or its
 *   page crashes or stops answering. Stopping an agent keeps it. A tab the person opened or has used is only theirs to close;
 * - the state of a tab says which agent has it and what it is doing with it (`TabState.agent`): `busy` (a call is running, or
 *   the chat is working a turn that has called the tool: a main chat's later turn that does not browse leaves its tab idle), `stopped`
 *   (the agent was stopped; the page stays) and `action` (a short phrase for the pane's strip). They are
 *   sent again whenever one changes. A stop sets `stopped` and clears `busy`; only the next call clears `stopped`, in the same event
 *   that says `busy`, so nothing says "working" after a stop that the stop did not undo;
 * - a navigation the agent starts in a view that is shown in the pane takes the keyboard from the app's composer; it is handed back (see
 *   `Deps.keyboard`), and only for the agent's navigations, never for a person's own;
 * - the debugger refuses every file chooser (browser-cdp.ts) while an agent has the tab. A chooser the person causes (their press,
 *   release or key within a second, nothing of the agent's that could have caused it) is taken from the events the session hears and
 *   opened as a sheet of the app's window (`Deps.chooseFiles`, browser-chooser.ts); any other reaches the session, where it is answered with the
 *   files of the agent's upload that caused it, or is the agent's note.
 *
 * What keeps the number of live web views, and the memory they hold, down:
 * - the views no agent has are capped (`MAX_VIEWS`); the one shown longest ago gives up its page, and its address stays on the tab (`evicted`)
 *   with the last still of the page, so the pane can show how it looked and Reload brings it back;
 * - a sweep (every `SWEEP_MS`, only while a view is alive) closes a view no agent has that has not been the shown tab for `HIDDEN_IDLE_MS`,
 *   trims back to the cap after a temporary overshoot, and, when `Deps.memoryBytes` says the web views hold more than
 *   `Deps.memoryLimitBytes`, closes the one used longest ago;
 * - never given up, by the cap or a sweep: the shown tab, an agent's tab with a call running or whose chat is working a turn that has
 *   used it, and whatever
 *   `Deps.canEvict` says must stay. When nothing else can go the cap is exceeded for the moment (a person's views only: an agent's
 *   tabs wait for a place, see `acquireSlot`);
 * - a view that is not the shown tab is muted, and a person's one is told it may throttle in the background (an agent's never is: a
 *   throttled compositor stalls its driver). No person's view is ever told to stay awake: Electron applies that to the whole window.
 */
import { basename } from "node:path";
import { createBrowserDriver } from "./browser-driver.ts";
import type { BrowserDriver, DriverApi, DriverOptions } from "./browser-driver.ts";
import { DEFAULT_VIEWPORT, clampViewport } from "./browser-cdp.ts";
import {
  DEVICE_CLEAR,
  deviceBounds,
  deviceCommands,
  deviceShape,
  layoutKey,
  parseDevice,
  type DeviceChoice,
  type PageLayout,
} from "./browser-devices.ts";
import type { ViewportSize } from "./browser-cdp.ts";
import { createChooser } from "./browser-chooser.ts";
import type { Icons } from "./browser-favicon.ts";
import {
  FALLBACK_NAME,
  createDownloadNames,
  failedNote,
  newMark,
  plainFileName,
  savedNote,
  sealDownload,
  startedNote,
} from "./browser-downloads.ts";
import type { DownloadFiles, Reserved } from "./browser-downloads.ts";
import { CLOSED_BY_USER, CLOSED_NOTE, TAB_CLOSED, goneText, personSaid } from "./browser-port.ts";
import type {
  BrowserPort,
  DebuggerLike,
  GoneReason,
  InputTurn,
  NativeMovePoint,
  MoveObservation,
  NavigateResult,
  PersonEvent,
  PortEvents,
  PortNotice,
} from "./browser-port.ts";
import { BROWSER_KEYS } from "@jai/plugin-api/browser";
import type {
  BrowserApi,
  BrowserResult,
  SendGate,
  SendApprovalCheck,
} from "@jai/plugin-api/browser";

/** What a send is told when no gate was given (a caller other than the engine): it is not done. */
const NO_SEND_GATE = "sending needs the user's yes, and this browser has no way to ask them";
import { cleanBrowserUrl, escapeBrowserText, quoteBrowserText } from "@jai/plugin-api/browser-text";
import { COVERS, createTabDialogs, decide, quietAnswer, tabShown } from "./browser-dialogs.ts";
import { createPointer, type PickedElement, type Pointer } from "./browser-point.ts";
import type { Cover, PageDialogData, RawDialog, Reply, TabDialogs } from "./browser-dialogs.ts";

/** Where a view is made: hidden in the main window, or visible in the never-shown holder window. */
export type ViewHome = "window" | "holder";
export type Security = "secure" | "insecure" | "certificate";
export type PageKind =
  | "page"
  | "loading"
  | "empty"
  | "offline"
  | "failed"
  | "certificate"
  | "blocked";
export type Rect = { x: number; y: number; width: number; height: number };

export type TabState = {
  /** The chat whose pane lists the tab: the one at the top of the chain of chats, for a tab an agent opened. */
  chatId: string;
  /** The tab's id, never used again while the app runs. */
  tabId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  security: Security;
  page: PageKind;
  /**
   * The page was closed to save memory: no view, the address and title stay, and Reload brings the page back. The pane draws the last
   * still (`Manager.still`) with a notice that stays until the page is back, whenever it is on screen, not only when it happened.
   */
  evicted?: boolean;
  /**
   * The page that was closed to save memory is loading again, and has not reached `dom-ready` yet (or its load failed): the pane keeps
   * its last view up and its own view hidden for as long as this is so, whichever pane that is. Said by the main process, so a pane that
   * is closed and opened again, or a chat that is switched away from and back, finds it. Not said for a page that was never closed.
   */
  reviving?: boolean;
  /** For `blocked`: the scheme of the refused address ("file:"). For `failed`, `certificate` and `offline`: nothing more is needed, the pane has the address. */
  scheme?: string;
  /**
   * The agent that has the tab now (its seat): whose chat, whether a call of it is running or its chat works a turn that has used the tab
   * (`busy`, never after a stop), whether it was stopped (the page stays; cleared by the event that says `busy` for its next call), and
   * while a call runs what it is doing in a few words (`Clicking “Next month”`): one line, cut short, no control or direction characters.
   * Nothing when no agent has it: anyone may use any tab.
   */
  agent?: { chatId: string; busy: boolean; stopped: boolean; action?: string };
  /** The device the tab is drawn as (browser-devices.ts). Left out, its page follows the pane's size. */
  device?: DeviceChoice;
  /**
   * With a device, while the pane has the tab: where the view is, in the pane's CSS px from the corner of the rectangle it sent, and the
   * scale of the page in it. The pane draws the ground round it and its still from this, so there is one fit and not two.
   */
  box?: Rect & { scale: number };
  /** The device's user agent is not the one the page was loaded with: a site that chose by it has answered for the other. */
  reload?: boolean;
  /**
   * When the tab was made: a number that rises with each tab this manager makes (one made again is new), so the pane lists tabs in the order
   * they were opened, also after it is loaded again.
   */
  opened: number;
};

/** `download` is a download that did not end well (a warning); `saved` is one that did. */
export type NoticeKind =
  | "saved"
  | "download"
  | "popup"
  | "popup-held"
  | "app"
  | "blocked"
  | "permission"
  | "crashed";
/** Said to the pane when the person pressed where a file chooser would have opened and an agent was at work in the page (the agent is not told). */
const AGENT_AT_WORK = "An agent is using this page. Try again in a moment.";
export type BrowserEvent =
  | { type: "state"; tab: TabState }
  /** The tab is gone. */
  | { type: "closed"; chatId: string; tabId: string }
  /** `busy` is said to the pane only (an agent is at work where the person pressed): the agent's driver is never told it. */
  | {
      type: "notice";
      chatId: string;
      tabId: string;
      kind: NoticeKind | "busy";
      text: string;
      /** Where a finished download was saved. */
      file?: string;
    }
  /** A page asks something (an alert or a confirm), and waits: the pane shows JAI's card until `dialog-closed` or the person's answer. */
  | {
      type: "dialog";
      chatId: string;
      tabId: string;
      dialog: PageDialogData;
      /** The page has the keyboard as it asks: what the app's page still names as focused (the composer) is not being typed in. */
      pageKeys?: true;
    }
  /** A dialog the pane was sent is over without the person's answer (it was answered quietly, or its page went away). */
  | { type: "dialog-closed"; chatId: string; tabId: string; id: string }
  /** A dialog the pane was sent is now, or no longer, "not the page's first": its card offers, or stops offering, the checkbox. */
  | { type: "dialog-repeat"; chatId: string; tabId: string; id: string; repeat: boolean }
  /** The person pressed in the page of this tab while the pane was taking an address: the keyboard is the page's now. */
  | { type: "pressed"; chatId: string; tabId: string }
  /** The tab's site icon: 32x32 RGBA pixels, or none. */
  | { type: "icon"; chatId: string; tabId: string; pixels: Uint8Array | null }
  /**
   * Point at an Element (browser-point.ts): pointing is on or off in the tab, and while it is on, what the strip says of the element under
   * the pointer (`hover`, page text cleaned to one line) or why it cannot be picked (`refused`).
   */
  | {
      type: "point";
      chatId: string;
      tabId: string;
      on: boolean;
      hover?: string;
      refused?: string;
    }
  /** The person picked an element: a reference for the chat that pointed. Pointing goes on until they end it. */
  | { type: "pointed"; chatId: string; tabId: string; element: PickedElement }
  /** A tab the person caused (a pop-up of their page) is to be the one on show. */
  | { type: "show"; chatId: string; tabId: string };

/* ---------- Addresses ---------- */

export type AddressResult =
  | { ok: true; url: string }
  | { ok: false; kind: "empty" | "invalid" | "blocked"; scheme?: string };

const maxAddressLength = 2048;
/** Schemes that run code or read files: refused by name even when the text has spaces in it. */
const dangerousSchemes = new Set([
  "javascript",
  "data",
  "file",
  "view-source",
  "vbscript",
  "about",
  "blob",
]);
const ipv4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** localhost, *.localhost, 127.x.x.x and ::1: a page on this Mac, which is not "Not Secure" over http. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    (ipv4.test(host) && host.startsWith("127."))
  );
}

/** Whether an address is on this Mac (`isLoopbackHost`); an address that does not parse is not. */
function onThisMac(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Whether a certificate Chromium refused is accepted for this request: only for an address on this Mac (`isLoopbackHost`: localhost,
 * *.localhost, 127.x.x.x, ::1), whose server's own certificate is signed by nobody and whose traffic never leaves the Mac. Judged by the
 * request's own address, so a page on this Mac gets no other site's bad certificate accepted. A page itself (the main frame: typed, a
 * link, a redirect) is accepted on its address alone; a part of a page (a frame, a script, a fetch, a wss: socket such as a dev server's
 * live reload) only when the page it is part of (`pageUrl`, the tab's committed address) is on this Mac too, so a site elsewhere cannot
 * read from a server on this Mac that was kept from it by its certificate. Two things are left as they are for http on this Mac: a site
 * elsewhere can still send the tab itself there (a link, `location`, a form, a redirect; the page is then the tab's, and the site that
 * sent it reads nothing back), and a frame from elsewhere inside a page on this Mac is judged by that page.
 */
export function acceptsInvalidCertificate(
  url: string,
  { isMainFrame, pageUrl }: { isMainFrame: boolean; pageUrl: string },
): boolean {
  return onThisMac(url) && (isMainFrame || onThisMac(pageUrl));
}

/** http and https only. Everything else (file, javascript, data, about, mailto, app schemes) is not a web address. */
export function isWebUrl(text: string): boolean {
  try {
    const { protocol } = new URL(text);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** A web address with a user name or password in it (`https://user:pass@host/`): a page can use one to pass a sign-in on, or to dress up an address. */
export function hasCredentials(text: string): boolean {
  try {
    const url = new URL(text);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.username !== "" || url.password !== "")
    );
  } catch {
    return false;
  }
}

/** A certificate of the person's as Electron offers it to a site (`select-client-certificate`). */
export type ClientCertificate = {
  subjectName?: string;
  issuerName?: string;
  /** Seconds since 1970. */
  validExpiry?: number;
  fingerprint: string;
};
/** How the card lists a certificate: its name, who issued it, and when it ends. */
export function describeCertificate(certificate: ClientCertificate): {
  subject: string;
  issuer: string;
  expires: string;
} {
  const expiry = Number(certificate.validExpiry);
  return {
    subject: String(certificate.subjectName ?? "").slice(0, 200) || "Certificate",
    issuer: String(certificate.issuerName ?? "").slice(0, 200) || "Unknown issuer",
    expires: Number.isFinite(expiry)
      ? new Date(expiry * 1000).toLocaleDateString("en-GB", {
          day: "numeric",
          month: "short",
          year: "numeric",
        })
      : "unknown",
  };
}

/**
 * Typed text that is searched for, not opened: words with a space, or one word that is no host (no dot, colon, slash or bracket, and not
 * localhost). The pane's list decides the same way (renderer addressList.ts `isSearchText`). An address that is refused (a user name in
 * it, a bad port) is not a search.
 */
/** Schemes whose text is an address whatever follows them: never searched for. */
const addressSchemes = new Set(
  "javascript vbscript data file about blob http https ftp mailto tel view-source chrome".split(
    " ",
  ),
);
export function isSearchText(text: string): boolean {
  const typed = text.trim();
  if (!typed || /^[/~]/.test(typed)) return false;
  // Something that starts with a scheme is an address ("mailto:x", "localhost:3000"), and so are words after a scheme that runs or
  // opens things ("javascript: …"). Words after a word and a colon ("Error: ENOENT", "note: buy milk") are words.
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(typed)?.[1]?.toLowerCase();
  if (scheme && (!/\s/.test(typed) || addressSchemes.has(scheme))) return false;
  if (/\s/.test(typed)) return true;
  return !/[.:/[]/.test(typed) && !/^localhost$/i.test(typed);
}

/** The address of a search for what the person typed in the address field (`go`): Google's. */
export const searchUrl = (text: string): string =>
  `https://www.google.com/search?q=${encodeURIComponent(text.trim())}`;

/** What any tab may load as a page: a web address with no credentials in it. */
export const isLoadable = (text: string): boolean => isWebUrl(text) && !hasCredentials(text);

/**
 * What the address field opens as an address. A bare host gets https, except a page on this Mac, which gets http. Words and spaces are
 * no address (`invalid`): `go` searches for them (`searchUrl`). Anything that starts with another scheme is refused as such, so the pane
 * can say what it refused.
 */
export function normalizeAddress(input: unknown): AddressResult {
  if (typeof input !== "string") return { ok: false, kind: "invalid" };
  const text = input.trim();
  if (!text) return { ok: false, kind: "empty" };
  if (text.length > maxAddressLength || /\p{Cc}/u.test(text)) return { ok: false, kind: "invalid" };
  // A scheme is letters then a colon. "localhost:3000" and "example.com:8080" are a host and a port; "note: hi" and "a.com:/x" are words, not schemes.
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text);
  const hostAndPort = /^[^\s:/?#]+:\d+(?:[/?#]|$)/.test(text);
  let candidate = text;
  const name = scheme?.[1].toLowerCase() ?? "";
  // Refused as a scheme: the ones that run or read things, however they are typed, and any plausible scheme written as one (no spaces, no dots).
  const refused =
    scheme &&
    !hostAndPort &&
    (dangerousSchemes.has(name) || (!/\s/.test(text) && /^[a-z][a-z0-9+-]*$/i.test(name)));
  if (refused) {
    if (name !== "http" && name !== "https")
      return { ok: false, kind: "blocked", scheme: `${name}:` };
    if (!/^[a-z]+:\/\//i.test(text)) return { ok: false, kind: "invalid" };
  } else {
    if (/\s/.test(text)) return { ok: false, kind: "invalid" };
    const host = /^(\[[0-9a-f:.]+\]|[^/?#:]+)/i.exec(text)?.[1] ?? "";
    if (!host) return { ok: false, kind: "invalid" };
    // After the host only a port, a path, a query or a fragment may follow.
    if (!/^(?::\d+)?(?:[/?#]|$)/.test(text.slice(host.length)))
      return { ok: false, kind: "invalid" };
    // No search: a single word is not a host, except this Mac.
    if (!host.includes(".") && !isLoopbackHost(host) && !host.startsWith("["))
      return { ok: false, kind: "invalid" };
    candidate = `${isLoopbackHost(host) ? "http" : "https"}://${text.replace(/^\/\//, "")}`;
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, kind: "invalid" };
  }
  if (!url.hostname || url.username || url.password) return { ok: false, kind: "invalid" };
  return { ok: true, url: url.href };
}

export const securityOf = (url: string): Security => {
  try {
    const { protocol, hostname } = new URL(url);
    // A file on this Mac (browser-local.ts) is no connection: nothing to call not secure.
    if (protocol === "https:" || protocol === "file:") return "secure";
    return protocol === "http:" && isLoopbackHost(hostname) ? "secure" : "insecure";
  } catch {
    return "secure";
  }
};

/** Chromium's built-in PDF viewer is an extension of this id, loaded into a frame of the page that shows the PDF. */
const pdfViewer = /^chrome-extension:\/\/mhjfbmdgcfjbbpaeojofohoefgiehjai(?:\/|$)/;

/** A frame may load this. A page's own frames may also use the inert schemes pages build themselves with, and a PDF's page its viewer. */
export function allowNavigation(url: string, isMainFrame: boolean): boolean {
  if (hasCredentials(url)) return false;
  if (isWebUrl(url)) return true;
  if (isMainFrame) return false;
  if (pdfViewer.test(url)) return true;
  return url === "about:blank" || url === "about:srcdoc" || /^(blob|data):/i.test(url);
}

/** What a failed load means for the pane. Chromium's net error numbers: -3 is a cancelled load (a redirect or a new address), -106 offline, -200 to -299 certificates. */
export function classifyLoadError(code: number): "ignore" | "offline" | "certificate" | "failed" {
  if (code === -3 || code === 0) return "ignore";
  if (code === -106) return "offline";
  if (code <= -200 && code >= -299) return "certificate";
  return "failed";
}

/** The persistent partition of the Browser's cookies and storage in the packaged app. */
export const BROWSER_PARTITION = "persist:jai-browser";
/** The same, for the app run from source (`electron .`), so a dev run never reads or writes the installed app's cookies. */
export const BROWSER_DEV_PARTITION = "persist:jai-browser-dev";

/**
 * The partition the Browser keeps its cookies in. Packaged cookies are encrypted at rest (the cookie-encryption fuse, flipped by
 * `package-mac.mjs`) and a run from source is not, so the two must not share a folder: Chromium would find rows it cannot read, or
 * rows in plain text beside encrypted ones. `process.defaultApp` is true when Electron is given the app as an argument (`electron .`,
 * and what `pnpm start` runs) and undefined in a packaged app, whose executable is still named Electron: `app.isPackaged` is not
 * used because it is false for both. Main chooses once and hands the name to everything that opens the partition (the manager, the
 * address list, the import); nothing else writes the name.
 */
export const browserPartition = (defaultApp: boolean | undefined): string =>
  defaultApp === true ? BROWSER_DEV_PARTITION : BROWSER_PARTITION;

/* ---------- What the manager needs ---------- */

/**
 * The preferences of every web view: no preload and no node, a sandbox, context isolation, and nothing that reaches the app.
 *
 * Electron shows a page's alert() and confirm() as a native message box (a window in front of the person, even over a view in the
 * never-shown holder) and answers the page when it is closed. No view of this app may ever do that. Electron's listener is what would show
 * the box and what holds a page until it is answered, so the view host (browser-host.ts `createView`) takes that listener's place at once, in
 * every view: JAI's answers quietly or holds the dialog for the person's own card. While an agent's call runs in the tab it is always quiet
 * (alert returns, confirm gives false), and the agent's debugger hears the dialog (`Page.javascriptDialogOpening`, then
 * `Page.javascriptDialogClosed`: measured, Electron 45.5, also for a page that alerts while it loads), so the outcome of a call still says
 * what the page asked. Measured too, with the debugger attached and not answering: the listener's answer is the page's, when it comes.
 * A beforeunload never was a message box: Electron emits `will-prevent-unload` and the page stays, unless the driver's answer goes out as
 * the dialog opens (browser-cdp.ts, during a call). The event is private to Electron (`-run-dialog`, known for 45.5): the host checks the
 * listener count and the arguments, and a test pins the version, so an upgrade stops until the hook is checked again. `safeDialogs` is
 * Electron's own "stop this app creating dialogs" checkbox, which lives in the listener that is replaced, so it acts on no view (the cap is
 * JAI's, in browser-dialogs.ts).
 * A view made `quiet`: the host could not take Electron's listener over (it is not where it expects it, as an Electron upgrade could
 * cause), so it makes the view again with `disableDialogs`, which answers every dialog quietly and shows no box.
 *
 * `prompt()` is not supported by Electron and throws in the page.
 */
export const viewWebPreferences = (partition: string, quiet = false) => ({
  partition,
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
  safeDialogs: true,
  disableDialogs: quiet,
  navigateOnDragDrop: false,
});

type Listener = (...args: any[]) => void;
export type WebContentsLike = {
  on(event: string, listener: Listener): unknown;
  loadURL(url: string): Promise<void>;
  getURL(): string;
  getTitle(): string;
  isLoading(): boolean;
  isDestroyed(): boolean;
  /** A local page's view sends no WebRTC over UDP (browser-local.ts). */
  setWebRTCIPHandlingPolicy?(policy: "disable_non_proxied_udp"): void;
  /** Whether this page has the keyboard, and giving it the keyboard (a person's page, when it asked a dialog and was answered). */
  isFocused?(): boolean;
  focus?(): void;
  stop(): void;
  reload(): void;
  close(): void;
  /** Gives the page the keyboard. */
  focus?(): void;
  setWindowOpenHandler(
    handler: (details: {
      url: string;
      disposition: string;
      /** Set (not null) when a form with `target=_blank` opened the window: what it would POST. */
      postBody?: unknown;
    }) =>
      | { action: "deny" }
      | {
          action: "allow";
          outlivesOpener?: boolean;
          /** Puts the pop-up's contents (Electron's `options.webContents`) in a view of JAI's, and returns them. */
          createWindow?: (options: { webContents?: unknown }) => unknown;
        },
  ): void;
  capturePage(): Promise<{ toJPEG(quality: number): Uint8Array; isEmpty(): boolean }>;
  /** A page that is not on screen is silent. */
  setAudioMuted(muted: boolean): void;
  /** Whether the page may slow its timers and animations while it is not on screen. */
  setBackgroundThrottling(allowed: boolean): void;
  /** Runs code of the app's beside the page, in a world its scripts do not share: the site's icon is decoded there (browser-favicon.ts). */
  executeJavaScriptInIsolatedWorld?(world: number, scripts: { code: string }[]): Promise<unknown>;
  /** The page's renderer process, so its memory can be read; the memory sweep skips a view that cannot say. */
  getOSProcessId?(): number;
  removeListener(event: string, listener: Listener): unknown;
  /** The page's debugger: attached only while an agent has the tab. */
  debugger: DebuggerLike;
  navigationHistory: {
    canGoBack(): boolean;
    canGoForward(): boolean;
    goBack(): void;
    goForward(): void;
    getActiveIndex(): number;
    getEntryAtIndex(index: number): { url: string };
  };
};
export type ViewLike = {
  webContents: WebContentsLike;
  setBounds(rect: Rect): void;
  setVisible(visible: boolean): void;
  setBackgroundColor(color: string): void;
};
/**
 * The page's view is square (Electron's `setBorderRadius` rounds all four corners or none, and the top two meet the toolbar), so the
 * container's rounded bottom is drawn by two small views the host puts over its bottom corners (browser-corners.ts): `bounds` is the
 * page view's rectangle, `radius` the arc the page is clear inside, `ring` the hairline's width across the next pixels, `ground` what the
 * container sits on outside the arc and `hairline` its edge, both plain #rrggbb. All in the window's pixels (zoom applied).
 */
export type CornersSpec = {
  bounds: Rect;
  radius: number;
  ring: number;
  ground: string;
  hairline: string;
};
export type SessionLike = {
  setPermissionRequestHandler(
    handler:
      | ((
          contents: unknown,
          permission: string,
          callback: (granted: boolean) => void,
          details?: { externalURL?: string },
        ) => void)
      | null,
  ): void;
  setPermissionCheckHandler(
    handler: ((contents: unknown, permission: string) => boolean) | null,
  ): void;
  /** Requests as they start: used only to keep an agent's page from a host whose invalid certificate the person went past. */
  webRequest?: {
    onBeforeRequest(
      listener: (
        details: { url: string; webContents?: unknown },
        callback: (answer: { cancel: boolean }) => void,
      ) => void,
    ): void;
  };
  setDevicePermissionHandler(handler: (() => boolean) | null): void;
  setDisplayMediaRequestHandler(
    handler: ((request: unknown, callback: (streams: object) => void) => void) | null,
  ): void;
  on(event: string, listener: Listener): unknown;
};
export type Deps = {
  /** The partition for people's tabs. */
  partition: string;
  getSession(partition: string): SessionLike;
  /**
   * A new web view. It must have no preload, and run sandboxed with context isolation. Made for the "window" it is part of the main window
   * and hidden. For the "holder" it is part of the holder window (never shown) at `size` (the holder is made at least that large) and visible,
   * with background throttling off.
   */
  createView(partition: string, home: ViewHome, size?: ViewportSize, adopt?: unknown): ViewLike;
  /**
   * Moves a view into the main window or into the holder window. The manager sets its bounds. Into the holder it gives
   * the view's size, and the holder is made at least that large first (a view that is larger than its window is clipped).
   */
  placeView(view: ViewLike, where: "pane" | "holder", size?: ViewportSize): void;
  /** Removes the view from the window it is in; the manager then closes its contents. */
  removeView(view: ViewLike): void;
  /** Native input cover over the visible view while pointing has yielded to an agent. */
  pointingShield?(view: ViewLike, blocked: boolean): void;
  /** The window's page zoom factor, which scales the rectangle the pane measures. */
  zoomFactor(): number;
  emit(event: BrowserEvent): void;
  /** The colour behind a page while it loads, until the pane says what the theme's is. */
  background(): string;
  /** Puts the corners over the shown page's bottom, or takes them away (`null`: no page is shown, or its bottom is square). Asked only when it changes. */
  corners?(spec: CornersSpec | null): void;
  /** How many of a person's views may be alive at once (`MAX_VIEWS`). */
  maxViews?: number;
  /**
   * Whether the app lets this tab's view be given up (to the cap, the idle sweep and the memory sweep) and told it may throttle in the
   * background. `false` protects it. The shown tab, and an agent's tab with a call running or whose chat is working a turn that has
   * used it, are protected without this.
   */
  canEvict?(chatId: string, tabId: string): boolean;
  /** The clock the idle sweep reads (Date.now). For tests. */
  now?(): number;
  /** How much memory these web view processes hold, in bytes. With `memoryLimitBytes`, turns the memory sweep on. */
  memoryBytes?(processIds: number[]): number;
  /** The most the web views may hold before the sweep closes the one used longest ago, one per sweep. */
  memoryLimitBytes?: number;
  /** How often the sweep looks (`SWEEP_MS`). */
  sweepMs?: number;
  /** How long a person's view may stay hidden before the sweep closes it (`HIDDEN_IDLE_MS`). */
  hiddenIdleMs?: number;
  /** How long after a failed layout of an agent's page it is told once more (`SIZE_RETRY_MS`). */
  sizeRetryMs?: number;
  /** How often the shown page's still is renewed (`STILL_REFRESH_MS`). */
  stillRefreshMs?: number;
  /** How long a still may take before the view is hidden without one. */
  stillTimeoutMs?: number;
  /** Called for a shortcut typed into a page that the app also uses (⌘K and the like). */
  forwardKey?(key: { key: string; shift: boolean }): void;
  /**
   * Whether a chat is working (its turn is running). Its agent tab is not closed for being idle, is not given up for another and is
   * said to be driven only while the running turn has called the tool: a chat's turn that never browses leaves its tab alone.
   */
  chatWorking?(chatId: string): boolean;
  /** The chat at the top of the chain of chats that started this one, found once when its agent tab is made. Defaults to the chat itself. */
  rootChatId?(chatId: string): string;
  /** What a chat is called, for the sentence that says which agent has a tab another asked for. */
  chatTitle?(chatId: string): string | undefined;
  /** How many agent tabs may be live at once (3). */
  agentTabs?: number;
  /** How long a full cap makes a new agent tab wait for a place before it fails (5 s). */
  agentWaitMs?: number;
  /** How long an agent tab unused for (no call, not on show, never used by the person) is kept (5 minutes). */
  agentIdleMs?: number;
  /** The driver of an agent's tab, given the chat it belongs to. For tests; defaults to the real one. */
  createDriver?(options: DriverOptions, chatId: string): BrowserDriver;
  /**
   * The app's keyboard. A page the agent navigates, while its view is shown in the pane, takes the keyboard from the composer. `held`
   * says whether the app's own page has it now (asked when an agent call begins); `give` hands it back to the app's page, and does
   * nothing unless the app is the active one and its page lost the keyboard (taking the keyboard of another app is not the aim).
   * `active` says whether the app's window is the active one: a page is not focused (which also brings its window to the front) while
   * it is not. Taken as active when it is not given.
   */
  keyboard?: {
    held(): boolean;
    give(): void;
    /** Whether the app's window is the active one: a page is given the focus only then. */
    active?(): boolean;
    /** Gives the keyboard back to a person's page after they answered its dialog; does nothing unless the window is the active one. */
    giveToPage?(contents: { isDestroyed(): boolean; isFocused(): boolean; focus(): void }): void;
  };
  /**
   * Whether the main window is on screen: not minimized and not hidden. A person's tab is hidden while it is not (a page's dialog is
   * answered quietly), whatever the pane last said. Defaults to true. The app in the background, its window covered or on another Space
   * counts as on screen unless this says otherwise: the main process has no event of its own for those, and whether the window reads as
   * not visible then was never measured (plan §2, Step 0 (i)).
   */
  windowShown?(): boolean;
  /** How long a dialog of a chat link's first load is held for the pane to show the tab (1,000 ms). For tests. */
  dialogWaitMs?: number;
  /**
   * The sheet of the app's window where the person chooses files for a chooser they caused in an agent's tab (browser-chooser.ts): the
   * paths, or null when they chose none. Without it the debugger keeps refusing every chooser, as it did before. Never called for a
   * chooser the agent or the page asked for on its own.
   */
  chooseFiles?(request: { multiple: boolean; accept: string }): Promise<string[] | null>;
  /**
   * The addresses visited (browser-history.ts), told what was committed: write only. The manager never reads it back, so nothing an agent
   * can call reaches it. Every tab tells it; it never throws into a page, and the manager does not wait for it.
   */
  history?: HistorySink;
  /** The name of the app that opens a link of another scheme (`app.getApplicationNameForProtocol`), or "" when none does. */
  appForLink?(link: string): string;
  /** Opens a link of another scheme in the app for it (main.ts hands it to macOS), once the person said yes on JAI’s card. */
  openApp?(link: string): void;
  /** Finds the pixels of the icon a page names (browser-favicon.ts). Without it the tabs have none. */
  icons?: Icons;
  /**
   * Where a download is saved (browser-downloads.ts): the person's Downloads folder, which main gives (`app.getPath("downloads")`), how
   * to tell that a name in it is taken, which file a path is, how to mark a file as one from the Internet and read the mark back, and to
   * remove one that has none.
   * Without it nothing can be saved: every download is cancelled and said to have failed.
   */
  downloads?: DownloadFiles;
  /**
   * HTML files on this Mac the person opens by typing their address (browser-local.ts). Without it a `file:` address is the Blocked page,
   * as every address that is not a web one.
   */
  local?: LocalPagesLike;
};

/** The part of browser-local.ts the manager uses. */
export type LocalPagesLike = {
  /** The session local pages run in, closed to the network; never the Browser's. */
  partition: string;
  /** Resolves once that session is closed and serves the pages: no local page loads before. */
  ready(): Promise<void>;
  open(text: string): { page: string } | { refused: true } | null;
  isPage(url: string): boolean;
  sameFolder(a: string, b: string): boolean;
  shown(url: string): string;
};

/** The part of Electron's `DownloadItem` the manager uses. */
export type DownloadItemLike = {
  getFilename(): string;
  setSavePath(path: string): void;
  cancel(): void;
  /** `updated` says `progressing` or `interrupted`; `done` says `completed`, `cancelled` or `interrupted`. */
  on(event: "updated" | "done", listener: (event: unknown, state: string) => void): unknown;
};

/** What the manager says to the address list: a page was committed, and its title became known. */
export type HistorySink = {
  visit(url: string, title: string): void;
  retitle(url: string, title: string): void;
};

/** The most agent tabs that are live at once. People's views are counted apart (maxViews). */
export const AGENT_TABS = 3;
/** How long a dialog of a chat link's first load is held for the pane to open, before it is answered quietly. */
export const DIALOG_WAIT_MS = 1_000;
/** How long a new agent tab waits for a place when every tab is in use, before it fails. */
export const AGENT_WAIT_MS = 5_000;
/** How long after the person's press or key a page's pop-up or app link is theirs: Chromium's own window for a user gesture. */
export const ACTIVATION_MS = 5_000;
/** The most tabs one chat's set holds. */
export const MAX_TABS = 10;
/** How long an agent keeps a tab it does not call; one it opened that nobody has used is closed then, unless it is on show. */
export const AGENT_IDLE_MS = 5 * 60_000;
/** The most views of a person's that are alive at once. */
export const MAX_VIEWS = 5;
/** How long a person's view may stay hidden (not the shown tab) before the sweep closes it. */
export const HIDDEN_IDLE_MS = 10 * 60_000;
/** How often the sweep looks, while a view is alive. */
export const SWEEP_MS = 30_000;
/** How often the page on screen has its still renewed. */
export const STILL_REFRESH_MS = 15_000;
/** The least time between two stills that a page's own events ask for (a load ending, an in-page navigation). */
const STILL_EVENT_GAP_MS = 1_000;
/** How soon after a page comes on screen with no still of it (it loaded while hidden) the first one is taken: a view just shown paints a moment later. */
const STILL_FIRST_MS = 1_000;
/**
 * How long a capture for the still's renewal may go unanswered before the page is captured again: more than twice the slowest seen (50 to
 * 110 ms, and 1.3 to 2.3 s for the first of a session: `docs/design/browser-pane.md`, spike (c)), and a third of the refresh.
 */
export const STILL_CAPTURE_LIMIT_MS = 5_000;
/** How many renewals may be let go of unanswered, one after another, before no more are taken of the view (`Tab.stillLetGo`). */
const STILL_LET_GO_MAX = 3;
const GIB = 1024 ** 3;
/**
 * What the web views may hold, from the memory the Mac has: a fifth of it, never under 1.5 GiB (a small Mac still gets the 4 to 5 pages
 * the app expects) and never over 3 GiB (a large one does not hold pages it is not showing). Chosen, not measured.
 */
export const viewMemoryLimit = (totalBytes: number): number =>
  Math.min(3 * GIB, Math.max(1.5 * GIB, totalBytes / 5));
/** The longest `action` the pane is sent, in characters. */
export const ACTION_CHARS = 120;
/** The longest element name an `action` quotes. */
const ACTION_NAME_CHARS = 40;
/** Host-written reasons a navigation did not happen; the driver puts them in the outcome line as they are. */
const REFUSED_REASON =
  "the page went to an address that is not allowed (only http and https, with no user name or password in it)";
const NOT_LOADED = "the page could not be loaded";
const NOT_LEFT = "the page did not let go of the page that was open";
const NO_EARLIER = "there is no earlier page";
const WAIT_STOPPED = "the wait for a browser tab was stopped";
const ERR_ABORTED = -3;
/** How often a tab waiting for a place looks again. */
const AGENT_POLL_MS = 250;

/** Whether a call's result is one that tells the agent the person closed its tab (the sentence ends a failed outcome). */
const toldClosed = (result: unknown) => {
  const { isError, outcome } = (result ?? {}) as { isError?: unknown; outcome?: unknown };
  return isError === true && typeof outcome === "string" && outcome.endsWith(CLOSED_BY_USER);
};

/** A result with a sentence of the host's added as one more line of its outcome. */
const withNote = <T>(result: T, note: string): T => {
  if (typeof result !== "object" || result === null) return result;
  const { outcome } = result as { outcome?: unknown };
  return {
    ...result,
    outcome: typeof outcome === "string" && outcome ? `${outcome} · ${note}` : note,
  };
};
/** The same, for the sentence that tells the agent the person closed its tab, unless the result says it already. */
const withClosedNote = <T>(result: T): T =>
  toldClosed(result) ? result : withNote(result, CLOSED_BY_USER);
/** What an agent is told once of a tab that another agent has used since its last call there. */
const TAKEN_NOTE = "another agent used this tab since your last call";
/** Why a picture of the whole page is one of the part on screen. */
const SHOWN_NOTE =
  "the user is looking at this tab, so only the part on screen was taken; press PageDown and take another for the rest";
/** What a call on a page that waits for the person's answer says: nothing is sent to it. */
const ASKING = "the user is answering a dialog from this page; wait, or ask them";
/** The longest title, and the longest address, a row of `tabs` or a sentence about a tab quotes. */
const NAME_CHARS = 60;
const ROW_URL_CHARS = 300;

/** One attempt to bring an agent's tab up: it may wait for a place, and a call that is stopped while it waits cancels it. */
type Start = { cancelled: boolean; promise: Promise<void> };

type Agent = {
  chatId: string;
  /** The tab it has (its seat): `tab.agent` is this while it has it. */
  tab: Tab;
  /** It has one of the places for tabs agents work in: its view is placed as one (the holder, or the pane), and not before. */
  placed: boolean;
  driver: BrowserDriver;
  listeners: { [K in keyof PortEvents]: Set<(payload: PortEvents[K]) => void> };
  /** Calls in flight: a tab with one is never given up for another and never closed for being idle. */
  calls: number;
  idle: ReturnType<typeof setTimeout> | null;
  /** Rises with every call, every input of the person's and every load: the lowest is the oldest. */
  active: number;
  /** The tab has a view with a committed page, which the debugger may attach to. */
  alive: boolean;
  /** Closed for good (released, idle, closed by the person, or the app is quitting): nothing may use it again. */
  closed: boolean;
  /** Why it was closed, so a call that was waiting on it says so (`goneText`): set with `closed`. */
  closedBy: GoneReason | null;
  /** The attempt to bring the tab up that is under way, so a second `ready()` joins it. A stopped call cancels it. */
  start: Start | null;
  /** What to call when the tab goes, for each wait that holds on its page. */
  pending: Set<() => void>;
  port: BrowserPort;
  /** The calls running now that were not stopped when they began, oldest first: the driver runs one at a time, so the first is the one that acts. */
  running: { action: string }[];
  /** The agent was stopped, and has not made a call since. */
  stopped: boolean;
  /**
   * A call of the chat's turn that is running now has used this tab. The chat working counts for the tab only while this is set.
   * `refreshAgents` clears it once the turn is over.
   */
  turnUsed: boolean;
  /** The app's page had the keyboard when the call that is running began. */
  held: boolean;
  /** The person used the page (a key, a click) since that call began: the keyboard is theirs. */
  input: boolean;
  /** The key and mouse events the agent's debugger has sent and the page has not answered yet: an input event the page reports that is one of these is the agent's. */
  dispatched: Dispatched[];
  moveObservation: NativeMoveObservation | null;
  /** Whether a file chooser in this tab is the person's, and the sheet for it (browser-chooser.ts); null without `Deps.chooseFiles`. */
  chooser: ReturnType<typeof createChooser> | null;
  /** A page began loading while a call was running, and has not stopped loading: its events are still the agent's. */
  loading: boolean;
  /** How many times the person took the tab to another page or reloaded it, and what the agent is told of the last: a load it started that they overtook is theirs. */
  moves: number;
  moved: string;
};

type Tab = {
  id: string;
  /** The chat whose set the tab is in. */
  chatId: string;
  /** Which tab this manager made when (`TabState.opened`). */
  opened: number;
  /** The agent chat that opened it, or null: the person did. */
  openedBy: string | null;
  /** The person has used it (opened it, a press or a key in its page, an address, Back, Forward, Reload): it is never closed for being idle. */
  used: boolean;
  /** The pane has been told of it. An agent's tab is first told when it has a page: one that waits for a place is not a tab yet. */
  listed: boolean;
  /** Its site's icon: 32x32 RGBA pixels. */
  icon: Uint8Array | null;
  /** How many times an icon was looked for, or made of no use: one that comes after another is not the page's. */
  iconAsked: number;
  /** The fields of its pages that were seen as passwords, kept when the agent changes: they stay redacted for the life of the tab. */
  passwords: Set<string>;
  /**
   * The device the tab is drawn as, or null: kept with the tab, also while it has no view. While the pane shows it, the view takes the
   * device's place in the page area (`deviceBounds`); elsewhere the view keeps the pane's size.
   */
  device: DeviceChoice | null;
  /**
   * The device the agent that has the tab set, over the person's: `null` is the pane's size, left out the agent set none. It ends when the
   * agent leaves the tab, or when the person sets one.
   */
  agentDevice?: DeviceChoice | null;
  /** Where the view of a device was last put in the pane (`TabState.box`). */
  box: TabState["box"];
  /** How much the page is scaled down on screen: 1 while it is not on show. */
  scale: number;
  /** The person's device on its view's debugger; null while there is none, or an agent's session is the one that sends. */
  link: DeviceLink | null;
  /** The device user agent the page's last commit was made with (empty: the Browser's own). */
  loadedAgent: string;
  /** The address a new view is about to load, while it is on a blank page taking its device (`loadAsDevice`). */
  priming: string | null;
  /** Counts the loads of a tab, so that one that was waiting for its device does not run after a later one. */
  loads: number;
  /** What an agent's page was last asked to be laid out at, for the one retry. */
  layout: PageLayout | null;
  view: ViewLike | null;
  /** The person is pointing at an element of the page (browser-point.ts): the engine's inspector is on, through the view's debugger. */
  pointer: Pointer | null;
  /** Which session the view is in: the Browser's, or the local pages' own (browser-local.ts). A page of the other kind gets a new view. */
  viewKind: "web" | "local";
  /** The address the person asked for that was refused, shown as the blocked page until they go back. */
  blocked: { text: string; scheme: string } | null;
  failure: { kind: "offline" | "certificate" | "failed"; url: string } | null;
  /** When the person last pressed or typed in the page (`now()`): what a page does within `ACTIVATION_MS` of it is theirs (a pop-up, an app link). */
  personAt: number;
  /** A pop-up the page tried to open on its own: its address, opened as a tab if the person presses Open It. */
  heldPopup: string | null;
  /** The invalid certificate the page's own address showed, by its host and fingerprint: Continue to the site accepts it for the app's run. */
  certError: { host: string; fingerprint: string } | null;
  /** The tab whose page opened this one as a pop-up: shown after the pop-up closes itself. */
  openerTab: string | null;
  /** While an agent's session holds the debugger: its sessions of the page's frames from other sites, by session id, with their address. */
  agentFrames: Map<string, string> | null;
  /**
   * The last still of the page and the address it was taken at. A tab closed to save memory gives it only for that address: the person may
   * have typed another that never loaded, and the closed tab is at that one.
   */
  lastStill: { image: string; url: string } | null;
  /** The address the view's page has committed (a main-frame navigation, in the page or not), empty until one has: what a still is of. */
  pageUrl: string;
  /**
   * The address last told to the address list as a visit. A commit that is told no visit (an error answer, an address that is not a page)
   * empties it, so the same address loading after one is a visit, and a title is told only while it is this page's. A reload commits the
   * address it holds.
   */
  toldUrl: string;
  /** Rises with every committed page, so a capture of the page before is never kept or shown for the page after. */
  generation: number;
  /** The page given up to stay within the cap: its address stays, and Reload brings it back. */
  evicted: { url: string; title: string } | null;
  /**
   * The evicted page this tab is loading again, until its document is ready (`dom-ready`, which is the main process's stand-in for
   * "painted") or the load has ended without a failure: Stop puts the tab back as it was (closed, with its still), and another address
   * ends it. A load that failed leaves it standing, for Try Again. Reload clears `evicted` at once, so this is what remembers it.
   */
  reviving: { url: string; title: string } | null;
  lastShown: number;
  /** Since when the tab has not been the shown one, for the idle sweep; null while it is. */
  hiddenSince: number | null;
  /** Whether the view was last told it may throttle in the background; `false` while an agent has it. */
  appliedThrottle: boolean | null;
  /** The timer that renews the still while the view is on screen. */
  stillTimer: ReturnType<typeof setInterval> | null;
  /** The first still of a page that came on screen without one (see `STILL_FIRST_MS`). */
  stillFirst: ReturnType<typeof setTimeout> | null;
  /** The renewal of the still under way, as the timer that lets go of it after `STILL_CAPTURE_LIMIT_MS`; null when none is. */
  capturing: ReturnType<typeof setTimeout> | null;
  /** When the last renewal of the still ended: it answered, failed, or was let go of. */
  stillAt: number;
  /** How many captures have been asked for, and which of them the last view came from (an older one that answers later does not replace it). */
  stillAsked: number;
  stillKept: number;
  /** How many renewals were let go of since a capture of the view last settled; at `STILL_LET_GO_MAX` they take no more of it (until a commit, a new view, the view is shown again, or one settles). */
  stillLetGo: number;
  title: string;
  appliedVisible: boolean;
  appliedBounds: string;
  appliedBackground: string;
  /** The agent that has the tab now. */
  agent: Agent | null;
  /** Its page's process is gone and the view with it stands: nothing answers there until a page commits. The address it was at, or was asked for since. */
  crashed: { url: string } | null;
  /** The timer that closes a tab an agent opened, nobody has used since and no agent has. */
  unusedTimer: ReturnType<typeof setTimeout> | null;
  appliedMuted: boolean | null;
  /** While an agent has the tab (and a place): the view is in the pane (shown) or in the holder window. */
  appliedPlace: "pane" | "holder" | null;
  /**
   * An agent's view: the size its page is laid out at. The pane's own while it is shown, then kept in the holder, also for a view that is
   * made again for the same tab; first decided when the first view is made (the size the pane last had, or the default).
   */
  size: ViewportSize | null;
  /** The size the driver was last told, as `WxH`; empty when it was not told one for this view (or the last try failed). */
  appliedSize: string;
  /** The size the driver failed to lay the page out at (`WxH`): told again once after `SIZE_RETRY_MS`, and not again until the size changes. */
  failedSize: string;
  sizeRetry: ReturnType<typeof setTimeout> | null;
  /** How many sizes told to the driver it has not answered yet, and how many were told: the view and the page are two layouts apart until it has. */
  sizing: number;
  sizeGen: number;
  /** A main-frame navigation was refused since the port last cleared this: how a refused redirect is told from a load that did not finish. */
  refused: boolean;
  /** What an agent's tab said last about what its agent is doing (see `agentFields`), so a change is said once. */
  marks: string;
  /** The dialogs of its page that are held, and the rules that answer them. */
  dialogs: TabDialogs;
  /** The page had the keyboard when its dialog opened, so it is given back after the person answers. */
  pageHadKeys: boolean;
  /** A link from the chat opened it and its first page has not finished loading (see `pageDialog`). `committed` is that page's own commit. */
  chatLink: { committed: boolean } | null;
  /** The timers of the dialogs that wait for the pane. */
  waits: Set<ReturnType<typeof setTimeout>>;
  /** Whether the page has the keyboard, and when it last lost it: a click in a corner of it takes the keyboard, and it is given back to the page. */
  pageFocused: boolean;
  pageBlurredAt: number;
};

/** The design's copy for a refused address, whether it was typed or a page tried to go there. */
const blockedText = "Blocked an address that isn’t a web page.";
/** What an agent is told of a tab showing a file on this Mac (browser-local.ts): it never reads one. */
const LOCAL_TAB_TEXT =
  "this tab shows a file on this Mac, which an agent can't read; open a web address in a tab of your own";
const localLeavesText =
  "A file on this Mac can’t open web addresses itself. Type the address to open it.";
const blockedCredentialsText = "Blocked an address with a user name or password in it.";
const forwardedKeys = new Set(["k", "b", "n", ","]);
/** A tab's id, as the pane and an agent name it. */
export const isTabId = (value: unknown): value is string =>
  typeof value === "string" && /^t\d{1,9}$/.test(value);
const clampRadius = (radius: unknown) =>
  typeof radius === "number" && Number.isFinite(radius)
    ? Math.min(32, Math.max(0, Math.round(radius)))
    : 0;
/** A colour the pane may name: #rrggbb and nothing else. */
const plainColour = (value: unknown): string | null =>
  typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : null;
/** How long after the driver failed to lay an agent's page out at the pane's size it is told once more. */
const SIZE_RETRY_MS = 1_000;
/** How long after a page lost the keyboard a cover that took it counts as the one that took it (the page's blur and the cover's focus come together). */
const CORNER_KEY_MS = 300;
const GONE = Symbol("gone");

/** A key or mouse event the agent's debugger sent to the page (`Input.dispatchKeyEvent`, `Input.dispatchMouseEvent`) and its parameters. */
export type Dispatched = {
  method: "Input.dispatchKeyEvent" | "Input.dispatchMouseEvent";
  params: Record<string, unknown>;
  /** When it was sent (the manager's clock). */
  at: number;
  /** A measured click can be reported in its frame or view coordinates by Electron. */
  point?: NativeMovePoint;
  begun?: boolean;
  claimed?: boolean;
};
/** An input event as the page reports it before handling it: Electron's `before-input-event` and `before-mouse-event`. */
export type PageInput =
  | { kind: "key"; event: Record<string, unknown> }
  | { kind: "mouse"; event: Record<string, unknown> };

/** What the page calls each type of event the debugger can send. */
const mouseTypes: Record<string, string> = {
  mouseMoved: "mouseMove",
  mousePressed: "mouseDown",
  mouseReleased: "mouseUp",
  mouseWheel: "mouseWheel",
};
const keyTypes: Record<string, string> = {
  keyDown: "keyDown",
  rawKeyDown: "keyDown",
  keyUp: "keyUp",
};
/** What a page is granted without asking: writing to the clipboard, as a Copy button does. Everything else is refused. */
export const PAGE_GRANTS: ReadonlySet<string> = new Set(["clipboard-sanitized-write"]);

/** The agent's commands the engine's inspector would take as the person's pick while they point: the mouse, touch and drags. */
const POINTER_TAKES =
  /^Input\.(dispatchMouseEvent|dispatchTouchEvent|dispatchDragEvent|emulateTouchFromMouseEvent|synthesize)/;

/** What an agent's session set on the page (browser-cdp.ts `attach`), undone when it lets go while the debugger is held by another. */
const AGENT_UNDO: ReadonlyArray<[string, object]> = [
  ["Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }],
  ["Page.setInterceptFileChooserDialog", { enabled: false }],
  ...DEVICE_CLEAR,
  ["Emulation.setFocusEmulationEnabled", { enabled: false }],
];

/** The person's mouse events dropped while the inspector is off for the agent: a press, a release and a right click, never a move or the wheel. */
const PRESSES: ReadonlySet<string> = new Set(["mouseDown", "mouseUp", "contextMenu"]);

/**
 * Who may hold a view's debugger: an agent's session, the person's pointer, the device of a person's tab, and the loading of a page an
 * agent brings back, for its device (`loadAsDevice`).
 */
type DebuggerHolder = "agent" | "pointer" | "device" | "priming";
/** A person's tab drawn as a device: its hold on the view's debugger, what the page was last told and what it is to be told. */
type DeviceLink = {
  debugger: DebuggerLike;
  sent: string;
  wanted: PageLayout | null;
  /** How often the page stopped being as told (`forgetSent`): a sending that was under way then counts for nothing. */
  forgotten: number;
  /** The sending under way, which whoever asks meanwhile waits for too. */
  busy: Promise<void> | null;
  /** Takes the link's listener off the debugger. */
  off(): void;
};
/**
 * Chromium gives a view's drawing surface the full size of the page it is told to emulate, and tells Electron nothing: the page then
 * spills out of its box until the box changes (seen on Electron 45; browser-device-person-electron.test.mjs). What gives a view its
 * box back, by its contents.
 */
const reboxers = new WeakMap<object, () => void>();
/** A command as sent; after one that sizes the page, the view is given its box again. */
function sizing(
  contents: object,
  method: string,
  sessionId: string | undefined,
  sent: Promise<any>,
): Promise<any> {
  // A frame of another site has a session of its own, and no view to put back.
  if (sessionId || method !== "Emulation.setDeviceMetricsOverride") return sent;
  return Promise.resolve(sent).then((result) => {
    reboxers.get(contents)?.();
    return result;
  });
}

/** Who holds each view's debugger now, by the view. */
const debuggerHolders = new WeakMap<object, Set<DebuggerHolder>>();
/**
 * A view's one debugger, shared by the agent's session in the tab and the person's pointer: the pointer stays on while an agent works in
 * the tab. Electron attaches a view's debugger once, so it is attached at the first holder's `attach` and detached when
 * the last lets it go. Each holder's listeners stay its own.
 */
export function sharedDebugger(
  contents: { debugger: DebuggerLike },
  who: DebuggerHolder,
): DebuggerLike {
  const real = contents.debugger;
  const holders = () => {
    let set = debuggerHolders.get(contents);
    if (!set) debuggerHolders.set(contents, (set = new Set()));
    return set;
  };
  return {
    attach(version) {
      // Detached from outside (the page went, or the engine let it go): whoever held it before holds it no more.
      if (!real.isAttached()) {
        holders().clear();
        real.attach(version);
      }
      holders().add(who);
    },
    detach() {
      const set = holders();
      set.delete(who);
      if (set.size === 0 && real.isAttached()) real.detach();
    },
    isAttached: () => holders().has(who) && real.isAttached(),
    sendCommand: (method, params, sessionId) =>
      sizing(
        contents,
        method,
        sessionId,
        sessionId ? real.sendCommand(method, params, sessionId) : real.sendCommand(method, params),
      ),
    on: ((event: "message", listener: (...args: any[]) => void) =>
      real.on(event, listener)) as DebuggerLike["on"],
    removeListener: (event, listener) => real.removeListener(event, listener),
  };
}

/** Modifier bits of `Input.dispatchKeyEvent`. */
const MODIFIERS = { alt: 1, control: 2, meta: 4, shift: 8 } as const;
/** Positions are floats on both sides; one pixel of rounding is not another place. */
const SAME_PLACE = 0.5;

/**
 * Whether an input event the page reports is one of the events the agent's debugger sent and the page has not answered yet: the same
 * kind of event (down, up, move), at the same place for the mouse, with the same key and modifiers for the keyboard. Anything else that
 * arrives while the agent is sending (a person's click elsewhere, a key they typed) is the person's.
 */
export function isDispatched(pending: readonly Dispatched[], input: PageInput): boolean {
  const { event } = input;
  return pending.some((sent) => {
    const { params } = sent;
    if (input.kind === "mouse") {
      if (sent.method !== "Input.dispatchMouseEvent") return false;
      const wanted = mouseTypes[String(params.type)];
      if (!wanted || event.type !== wanted) return false;
      const near = (a: unknown, b: unknown) =>
        typeof a === "number" && typeof b === "number" && Math.abs(a - b) < SAME_PLACE;
      if (!near(params.x, event.x) || !near(params.y, event.y)) return false;
      // The button only when both say which: a move has none.
      return (
        typeof params.button !== "string" ||
        params.button === "none" ||
        typeof event.button !== "string" ||
        params.button === event.button
      );
    }
    if (sent.method !== "Input.dispatchKeyEvent") return false;
    const wanted = keyTypes[String(params.type)];
    if (!wanted || event.type !== wanted || event.key !== params.key) return false;
    const bits = typeof params.modifiers === "number" ? params.modifiers : 0;
    return (Object.keys(MODIFIERS) as (keyof typeof MODIFIERS)[]).every(
      (name) => Boolean(event[name]) === Boolean(bits & MODIFIERS[name]),
    );
  });
}

/** Whether the page has an earlier page that was opened: the blank page an agent's tab starts on is not one, for the person or the agent. */
const hasEarlierPage = (history: WebContentsLike["navigationHistory"]) => {
  const index = history.getActiveIndex();
  return (
    history.canGoBack() && index >= 1 && history.getEntryAtIndex(index - 1)?.url !== "about:blank"
  );
};

/** How long a mouse command of the agent's that the page has not answered is taken to be on its way (`mouseInFlight`). */
export const IN_FLIGHT_MS = 1_000;

/**
 * Whether a mouse event of the agent's own, of the same kind (and the same button, when both say which), is on its way to the page,
 * sent no longer than `IN_FLIGHT_MS` before `now`. The page may report such an event at another place than it was sent to: a frame
 * from another site reports it in its own coordinates (measured, Electron 45.5: the frame's offset in its parent is taken off, for a
 * press, a move and a release alike). It cannot be told from a person's event then, so it is the agent's; a person's event of that
 * kind while it is on its way is not told either. A command the page has not answered for longer (a page that hung) is not on its way:
 * it would make every press of the person's the agent's for as long as it stays unanswered.
 */
export function mouseInFlight(
  pending: readonly Dispatched[],
  input: PageInput,
  now: number,
): boolean {
  if (input.kind !== "mouse") return false;
  const { event } = input;
  return pending.some((sent) => {
    if (
      sent.method !== "Input.dispatchMouseEvent" ||
      mouseTypes[String(sent.params.type)] !== event.type ||
      now - sent.at >= IN_FLIGHT_MS
    )
      return false;
    const { button } = sent.params;
    return (
      typeof button !== "string" ||
      button === "none" ||
      typeof event.button !== "string" ||
      button === event.button
    );
  });
}

type NativeMoveObservation = {
  point: NativeMovePoint;
  started: boolean;
  observed: boolean;
  ambiguous: boolean;
};

function mouseAtPoint(event: PageInput["event"], point: NativeMovePoint): boolean {
  const { x, y, localX, localY, sessionX, sessionY, between, viewX, viewY } = point;
  const near = (a: unknown, b: number) => typeof a === "number" && Math.abs(a - b) <= 1;
  return (
    (near(event.x, x) && near(event.y, y)) ||
    (near(event.x, localX) && near(event.y, localY)) ||
    (near(event.x, sessionX) && near(event.y, sessionY)) ||
    // Seen on the hosted runner: a move into a frame in a frame, reported in the coordinates of the frame between them.
    (between?.some((at) => near(event.x, at.x) && near(event.y, at.y)) ?? false) ||
    (near(event.x, viewX) && near(event.y, viewY))
  );
}

/** While the inspector is off, only a started, matching press may reach the page.
 * A same-button event elsewhere is not proof of an agent's input. */
function claimPointingPress(pending: readonly Dispatched[], input: PageInput): boolean {
  if (input.kind !== "mouse") return false;
  const matched = pending.find((sent) => {
    if (!sent.begun || sent.claimed) return false;
    if (isDispatched([sent], input)) return true;
    return (
      sent.point !== undefined &&
      mouseAtPoint(input.event, sent.point) &&
      isDispatched([sent], {
        kind: "mouse",
        event: { ...input.event, x: sent.params.x, y: sent.params.y },
      })
    );
  });
  if (!matched) return false;
  matched.claimed = true;
  return true;
}

/** Accept at most the first native move at one of its mapped coordinates. Electron may omit
 * native events, so the driver must always obtain the separate trusted isolated-world receipt. */
function observeNativeInput(probe: NativeMoveObservation, input: PageInput): boolean {
  const { event } = input;
  const expected =
    input.kind === "mouse" && event.type === "mouseMove" && mouseAtPoint(event, probe.point);
  if (probe.started && !probe.observed && !probe.ambiguous && expected) {
    probe.observed = true;
    return true;
  }
  ((globalThis as { __moves?: string[] }).__moves ??= []).push(
    `native ${input.kind} ${event.type} at ${(event as { x?: number }).x},${(event as { y?: number }).y} started=${probe.started} observed=${probe.observed} already=${probe.ambiguous} want=${JSON.stringify(probe.point)}`,
  );
  probe.ambiguous = true;
  return false;
}

/** Keys that are a modifier alone: pressing one is not working in the page. */
const MODIFIER_KEYS = new Set(["Meta", "Shift", "Control", "Alt", "CapsLock"]);
/** What the person does in a page that can end in a chooser: pressing and letting go, a key down and up. Moving and the wheel never do. */
const GESTURE_EVENTS = new Set(["mouseDown", "mouseUp", "keyDown", "keyUp"]);

/** The host of an address, as a person reads it; a text that is not an address is returned as it is. */
const hostOf = (url: string) => {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "file:")
      return decodeURIComponent(parsed.pathname.split("/").filter(Boolean).at(-1) ?? "");
    return parsed.host.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** The longest host an agent's notice names: the sentence around it must stay inside what the driver keeps of a note. */
const AGENT_HOST_CHARS = 60;
/**
 * The host of an address as the URL parser gives it (never a word of the page), cut short and escaped, for a sentence the agent reads;
 * empty when the text is not an address.
 */
const agentHostOf = (url: string) => {
  try {
    const host = new URL(url).host.replace(/^www\./, "");
    return escapeBrowserText(
      host.length > AGENT_HOST_CHARS ? host.slice(0, AGENT_HOST_CHARS - 1) + "…" : host,
    );
  } catch {
    return "";
  }
};

// What a page's words must not carry into a line the app writes: control characters, line and paragraph separators, and the format
// characters (zero-width ones, and the ones that change the direction a text runs in, so a name could reorder the words around it), but not
// the zero-width non-joiner and joiner (U+200C, U+200D): Persian and Indic words need them.
const unseen = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
/** Text that may come from a page, as one line for the pane: no control or direction characters, runs of blanks as one space, cut to `max` characters. */
export function cleanAction(text: unknown, max = ACTION_CHARS): string {
  const clean = String(text ?? "")
    .replace(unseen, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...clean];
  return chars.length > max ? chars.slice(0, Math.max(0, max - 1)).join("") + "…" : clean;
}

/**
 * What the pane's strip says an agent is doing for a call: a few words from the action and the element it names (`Clicking “Next month”`),
 * never what is typed or the values filled in, and never more of an address than its host. The element's name is the page's: it goes
 * through `cleanAction`, and the quotes inside it are straightened so it cannot close its own quotes.
 */
export function actionText(
  action: string,
  request: unknown,
  nameOf: (n: number) => string | undefined,
): string {
  const asked = (request && typeof request === "object" ? request : {}) as Record<string, unknown>;
  const element = (verb: string, fallback: string) => {
    const name = typeof asked.n === "number" ? nameOf(asked.n) : undefined;
    const label = name ? cleanAction(name, ACTION_NAME_CHARS).replace(/[“”]/g, '"') : "";
    return label ? `${verb} “${label}”` : fallback;
  };
  let text: string;
  switch (action) {
    case "open":
      text =
        typeof asked.url === "string" && asked.url
          ? `Opening ${hostOf(asked.url)}`
          : "Opening a page";
      break;
    case "read":
      text = "Reading the page";
      break;
    case "click":
      text = element("Clicking", "Clicking an element");
      break;
    case "type":
      text = element("Typing into", "Typing into a field");
      break;
    case "fill":
      text = Array.isArray(asked.fields)
        ? `Filling in ${asked.fields.length} field${asked.fields.length === 1 ? "" : "s"}`
        : "Filling in a form";
      break;
    case "upload": {
      const files = Array.isArray(asked.files) ? asked.files : [];
      const name =
        files.length === 1 ? cleanAction(basename(String(files[0])), ACTION_NAME_CHARS) : "";
      text = name ? `Uploading ${name}` : `Uploading ${files.length} files`;
      break;
    }
    case "press":
      text =
        typeof asked.key === "string" && (BROWSER_KEYS as readonly string[]).includes(asked.key)
          ? `Pressing ${asked.key}`
          : "Pressing a key";
      break;
    case "screenshot":
      text = "Looking at the page";
      break;
    case "back":
      text = "Going back";
      break;
    case "resize":
      text = "Resizing the page";
      break;
    default:
      text = "Working in the page";
  }
  return cleanAction(text);
}

/** Checks the rectangle a renderer sends before it reaches a native view. */
export function validRect(rect: unknown): Rect | null {
  if (!rect || typeof rect !== "object") return null;
  const { x, y, width, height } = rect as Record<string, unknown>;
  for (const value of [x, y, width, height])
    if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 100_000)
      return null;
  if ((width as number) < 0 || (height as number) < 0) return null;
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}

/**
 * Hides every native view when the main window's page is reloaded or crashes: its pane is gone, and no one is left to say where a view
 * should be, so a view would stay up over the new page. Returns what takes the listeners off again.
 */
export function watchMainPage(
  contents: {
    on(event: string, listener: Listener): unknown;
    removeListener(event: string, listener: Listener): unknown;
  },
  hide: () => void,
): () => void {
  // A new page was committed in the window's main frame (a reload, and the first load): the old one, and its pane, are gone. Not when a
  // navigation starts, which the app may still cancel (main.ts stops the window from navigating), and not for a change within the page
  // (`did-navigate-in-page`), which keeps the pane.
  const committed = () => hide();
  const gone = () => hide();
  contents.on("did-navigate", committed);
  contents.on("render-process-gone", gone);
  return () => {
    contents.removeListener("did-navigate", committed);
    contents.removeListener("render-process-gone", gone);
  };
}

export function createBrowserManager(deps: Deps) {
  const tabs = new Map<string, Tab>();
  const maxViews = deps.maxViews ?? MAX_VIEWS;
  const now = deps.now ?? Date.now;
  const sweepMs = deps.sweepMs ?? SWEEP_MS;
  const hiddenIdle = deps.hiddenIdleMs ?? HIDDEN_IDLE_MS;
  const stillRefresh = deps.stillRefreshMs ?? STILL_REFRESH_MS;
  const agentTabs = deps.agentTabs ?? AGENT_TABS;
  const agentWait = deps.agentWaitMs ?? AGENT_WAIT_MS;
  const agentIdle = deps.agentIdleMs ?? AGENT_IDLE_MS;
  const stillTimeout = deps.stillTimeoutMs ?? 150;
  const sizeRetryMs = deps.sizeRetryMs ?? SIZE_RETRY_MS;
  const session = deps.getSession(deps.partition);
  const local = deps.local;
  /** An address as the person and the agent read it: a local page as its `file:` address (browser-local.ts). */
  const shown = (url: string) => (local ? local.shown(url) : url);
  /** A page's own title, but never a local page's address: Chromium gives a page with no `<title>` its address as its title. */
  const titleOf = (title: string) => (local?.isPage(title) ? "" : title);
  /**
   * A tab showing a file on this Mac, or that will again on Reload: an agent never has its page (only the person opens a local page, and an
   * agent never reads one).
   */
  const isLocalTab = (tab: Tab) =>
    Boolean(
      local &&
      ((tab.viewKind === "local" && tab.view && !tab.view.webContents.isDestroyed()) ||
        (tab.evicted && local.isPage(tab.evicted.url))),
    );
  /** A page a tab keeps across eviction and a crash: a web address, or a local page the person opened. */
  const isPageUrl = (url: string) => isWebUrl(url) || Boolean(local?.isPage(url));
  const downloadNames = deps.downloads ? createDownloadNames(deps.downloads) : null;
  /** The downloads that are whole and being marked as from the Internet. */
  const seals = new Set<Promise<void>>();
  /** Numbers the downloads, so an agent's driver can tell the end of one from the beginning of another. */
  let downloadCount = 0;
  const views = new WeakSet<object>();
  let disposed = false;
  let viewport: {
    chatId: string | null;
    /** The tab the pane shows; null when it has none. */
    tabId: string | null;
    rect: Rect | null;
    /** The radius of the container's bottom corners as the pane drew them, 0 where the page's bottom is square. */
    radius: number;
    visible: boolean;
    still: boolean;
    /** What covers the pane's page area (see browser-dialogs.ts). Read for a dialog only at the moment it is raised. */
    cover: Cover;
    background: string;
    /** What the container sits on and its hairline, said by the pane; none until it does. */
    ground: string | null;
    hairline: string | null;
    /** The pane has the address of the tab on show being typed: the app's own field holds the keyboard, whatever else takes it. */
    editing: boolean;
  } = {
    chatId: null,
    tabId: null,
    rect: null,
    radius: 0,
    visible: false,
    still: false,
    cover: "none",
    background: deps.background(),
    ground: null,
    hairline: null,
    editing: false,
  };
  /**
   * The size the pane last had in this window, whoever's tab it showed: the pane says nothing (no rectangle) while it is hidden, so this is
   * the last one it did say. An agent's tab that no pane has shown yet is laid out at it.
   */
  let lastPane: ViewportSize | null = null;
  /** What the corners were last asked to be, as text: they are asked again only for a change. */
  let appliedCorners = "";
  let seen = 0;
  let openings = 0;
  /** The sweep's timer: set while a view is alive, and cleared by `dispose`. */
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Calls that wait for a place among the agent tabs; each wakes when one frees. */
  const slotWaiters = new Set<() => void>();
  /**
   * The chats whose agent tab the person closed and whose agent has not been told yet. A call that was running on the tab is told by its
   * own failure (`track` forgets the chat then); otherwise the next call is: an `open` makes a fresh tab, any other action fails once
   * with the sentence. The tab itself is gone, so this is kept per chat. Nothing is kept across a restart.
   */
  const closedByUser = new Set<string>();
  /**
   * How many calls of each chat are in flight (queued, waiting for a place or running), whatever became of their tab. A close leaves the
   * agent untold while one is: it is told by that call's own failure. Only when none is left is the mark owed to the engine's note.
   */
  const calling = new Map<string, number>();
  /** The tab each agent chat used last, and the one it opened: by id, for the app's run. */
  const own = new Map<string, string>();
  const made = new Map<string, string>();
  const roots = new Map<string, string>();
  /** The tabs of a chat that another agent has used since its last call there: it is told once. */
  const takenFrom = new Map<string, Set<string>>();
  /** The next element number of each set: a number of one tab is never a number of another. */
  const numbers = new Map<string, { next: number }>();

  /*
   * The session: nothing a page asks for is granted, except that a page may write to the clipboard (a Copy button: `PAGE_GRANTS`) and a
   * download is saved to Downloads (`saveDownload`). Reading the clipboard stays refused. No preload is registered on it, and the views
   * are made without one.
   */
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (PAGE_GRANTS.has(permission)) return callback(true);
    // A link to another app (mailto:, tel:, zoommtg: …): the person is asked on JAI's card (`askAppLink`).
    if (permission === "openExternal")
      return askAppLink(contents, String(details?.externalURL ?? ""), callback);
    notifyAll(
      "permission",
      `A page asked for “${permission}”. JAI Browser refuses all requests of that kind.`,
      contents,
    );
    callback(false);
  });
  session.setPermissionCheckHandler((_contents, permission) => PAGE_GRANTS.has(permission));
  session.setDevicePermissionHandler(() => false);
  session.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  session.on(
    "will-download",
    (event: { preventDefault(): void }, item: DownloadItemLike, contents: unknown) =>
      saveDownload(event, item, contents),
  );
  for (const event of ["select-hid-device", "select-serial-port", "select-usb-device"]) {
    session.on(
      event,
      (
        selecting: { preventDefault(): void },
        _details: unknown,
        callback?: (id?: string) => void,
      ) => {
        selecting.preventDefault();
        callback?.();
      },
    );
  }

  function tabOf(contents: unknown): Tab | undefined {
    for (const tab of tabs.values()) if (tab.view?.webContents === contents) return tab;
    return undefined;
  }
  /**
   * Tells the pane, and for an agent's tab the driver as well, unless the agent was stopped and has not called since: the driver puts
   * what happened in the outcome of the next call (the one that is running, or the first after it). The pane's `text` is for a person;
   * the agent gets `agentText` (what happened to the page and what that means for the element numbers it holds), or `text` when the
   * two are the same.
   */
  function notify(tab: Tab, kind: NoticeKind, text: string, agentText = text) {
    deps.emit({ type: "notice", chatId: tab.chatId, tabId: tab.id, kind, text });
    // After a stop the page is the person's until the agent's next call: what they do with it (a pop-up, a download) is not
    // something the browser did for the agent, and the agent is not told it.
    if (tab.agent && !tab.agent.stopped)
      tell(tab.agent, { kind: kind === "popup-held" ? "popup" : kind, text: agentText });
  }
  function tell(agent: Agent, notice: PortNotice) {
    for (const listener of Array.from(agent.listeners.notice)) listener(notice);
  }
  function notifyAll(kind: NoticeKind, text: string, contents: unknown) {
    const tab = tabOf(contents);
    if (tab) notify(tab, kind, text);
  }

  /* ---------- A page's alert() and confirm() in a person's tab (browser-dialogs.ts has the rules) ---------- */

  /** The main window is on screen. A window that cannot be asked (it is gone) is not. */
  function windowOn(): boolean {
    try {
      return deps.windowShown ? deps.windowShown() : true;
    } catch {
      return false;
    }
  }
  const dialogWait = deps.dialogWaitMs ?? DIALOG_WAIT_MS;
  /**
   * Puts a question on JAI's card in the tab's page area: a page's own alert or confirm, or one of JAI's (`app`, `certificate`). Shown at
   * once, held for the pane, or answered quietly, by `decide`.
   */
  function askCard(tab: Tab, dialog: RawDialog, answer: Reply) {
    const window = windowOn();
    const mode = decide({
      tabShown: tabShown(tab.chatId, tab.id, viewport, window),
      windowShown: window,
      cover: viewport.cover,
      firstLoad: tab.chatLink !== null,
    });
    const raised = tab.dialogs.raise(
      { ...dialog, insecure: securityOf(dialog.origin) === "insecure" },
      { mode, generation: tab.generation },
      answer,
    );
    if (raised.kind === "waiting") waitForPane(tab, raised.id);
  }

  /** Invalid certificates the person chose to go on past (Continue to the site), by host and fingerprint, until JAI quits. */
  const acceptedCertificates = new Set<string>();
  /**
   * Their hosts. An agent's page never reaches one: the engine reuses a connection it already accepted without asking again, so the
   * certificate's own answer cannot keep an agent out (measured): its navigations and requests to these hosts are refused instead.
   */
  const acceptedHosts = new Set<string>();
  const agentWorks = (tab: Tab | undefined) => Boolean(tab?.agent && !tab.agent.stopped);
  /** An agent's page asking for a host the person went past: refused. */
  const agentPastCertificate = (tab: Tab | undefined, url: string) =>
    acceptedHosts.size > 0 && agentWorks(tab) && acceptedHosts.has(hostOf(url));
  let requestsWatched = false;
  function watchRequests() {
    if (requestsWatched) return;
    requestsWatched = true;
    session.webRequest?.onBeforeRequest((details, callback) =>
      callback({ cancel: agentPastCertificate(tabOf(details.webContents), details.url) }),
    );
  }
  /** The certificate the person chose for each host that asked for one, by its fingerprint, until JAI quits. */
  const chosenCertificates = new Map<string, string>();
  /** Schemes a link may never hand to another app, whoever asks. */
  const neverExternal =
    /^(?:javascript|vbscript|file|data|blob|about|chrome|chrome-extension|devtools|view-source|http|https|ws|wss|ftp|jai|electron|smb|afp|nfs|cifs|vnc|ssh|telnet|shortcuts|applescript|help|x-apple\.systempreferences|x-man-page|itms-services|ms-[a-z-]+|search-ms):/i;

  /** A link another app opens: a scheme of its own, and none that runs or reads things or is the web's. */
  const appLink = (link: string) =>
    /^[a-z][a-z0-9+.-]*:/i.test(link) &&
    !neverExternal.test(link) &&
    link.length <= maxAddressLength;
  /**
   * A page's link to another app (`openExternal`: mailto:, tel:, zoommtg: …). Asked on JAI's card in a person's tab that they pressed or
   * typed in within `ACTIVATION_MS`; refused in an agent's tab (the agent and the person are told), and when the page tries it on its own.
   * Electron opens the app once the callback says yes.
   */
  function askAppLink(contents: unknown, link: string, callback: (granted: boolean) => void) {
    const tab = tabOf(contents);
    if (!tab || disposed || !link || neverExternal.test(link) || link.length > maxAddressLength)
      return callback(false);
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(link)?.[1]?.toLowerCase();
    if (!scheme) return callback(false);
    let app = "";
    try {
      app = deps.appForLink?.(link) ?? "";
    } catch {
      /* no name: "another app" */
    }
    const what = app || "another app";
    const pageUrl = tab.view?.webContents.getURL() || tab.pageUrl;
    const page = hostOf(pageUrl) || "This page";
    if (tab.agent && !tab.agent.stopped) {
      notify(
        tab,
        "app",
        `An agent’s page tried to open ${what}. Only you can open other apps.`,
        `the page tried to open ${what} (a ${scheme}: link); agents can't open other apps, so nothing was opened`,
      );
      return callback(false);
    }
    if (now() - tab.personAt > ACTIVATION_MS) {
      notify(tab, "app", `${page} tried to open ${what} on its own.`);
      return callback(false);
    }
    let origin = "";
    try {
      origin = new URL(pageUrl).origin;
    } catch {
      /* an opaque page: "This page" */
    }
    askCard(tab, { type: "app", message: link, origin, embedded: false, app }, (granted) =>
      callback(granted),
    );
  }

  /** Answers a page at once, the way `disableDialogs` would: an alert returns, a confirm is false. */
  function answerQuietly(reply: Reply, type: RawDialog["type"]) {
    const [success, text] = quietAnswer(type);
    reply(success, text);
  }
  /** The dialog is shown to the person: the pane is sent it, and the app's page takes the keyboard to answer it with. */
  function showDialog(tab: Tab, dialog: PageDialogData) {
    if (disposed) return;
    // Whether the page had the keyboard when the person was first asked: once the app's page takes it for the card, the next dialog finds
    // the page without it, which says nothing about where it was before.
    const pageKeys = tab.view?.webContents.isFocused?.() === true;
    if (pageKeys) tab.pageHadKeys = true;
    deps.emit({
      type: "dialog",
      chatId: tab.chatId,
      tabId: tab.id,
      dialog,
      ...(pageKeys ? { pageKeys } : {}),
    });
    deps.keyboard?.give();
  }
  /**
   * What the pane's viewport and the window say about this tab's held dialogs, looked at whenever either changes. Only these hide a
   * dialog that is already shown: the pane no longer showing this tab (another chat, an agent's tab, closed or without room) or the window
   * being minimized or hidden. `still` and `cover` are not read: the card itself sets both. A dialog that waits for the pane is shown when
   * the pane shows the tab (unless an app modal is over the page), and is answered quietly when the pane shows another tab first.
   */
  function reconcile(tab: Tab) {
    const dialogs = tab.dialogs;
    if (dialogs.held() === 0) return;
    if (!windowOn()) return stopDialogs(tab);
    if (tabShown(tab.chatId, tab.id, viewport, true)) {
      if (dialogs.waiting() === 0) return;
      if (viewport.cover === "modal") dialogs.expireAll();
      else dialogs.show();
      return;
    }
    const elsewhere =
      viewport.visible &&
      viewport.chatId !== null &&
      !(viewport.chatId === tab.chatId && viewport.tabId === tab.id);
    if (dialogs.held() > dialogs.waiting() || elsewhere) stopDialogs(tab);
  }
  /** Every held dialog is answered quietly: the person is not looking at the tab. The keyboard is not moved. */
  function stopDialogs(tab: Tab) {
    tab.pageHadKeys = false;
    tab.dialogs.hidden();
  }
  /** The page went away (the Ending table in docs/browser-dialogs-plan.md §3.1). */
  function endDialogs(tab: Tab, kind: "navigated" | "cancelled" | "crashed" | "destroyed") {
    tab.pageHadKeys = false;
    tab.dialogs.ended(kind);
  }
  function clearWaits(tab: Tab) {
    for (const timer of tab.waits) clearTimeout(timer);
    tab.waits.clear();
  }
  /** A dialog waits for the pane, but never longer than `dialogWait`: then the page is answered quietly. */
  function waitForPane(tab: Tab, id: string) {
    const timer = setTimeout(() => {
      tab.waits.delete(timer);
      tab.dialogs.expire(id);
    }, dialogWait);
    (timer as { unref?(): void }).unref?.();
    tab.waits.add(timer);
  }

  /**
   * A download, from whichever tab: saved to the Downloads folder without asking, under the plain name `reserve` gives (never one that is
   * there, and never a path of the page's). Electron opens its own Save panel for a download that is not given a path in this same tick,
   * so the path is set here and nothing in this function may wait; a download that cannot be given one is cancelled. Nothing is opened
   * or shown in Finder.
   *
   * The file is marked as one from the Internet when it is whole (the quarantine attribute; Electron does not write it for a file saved to
   * a path), before anything is said of it (`sealDownload`). Its identity (`dev`, `ino`) is taken when it is whole, not before: while it downloads
   * the path can hold a placeholder that Chromium then renames its own file over (measured). A link is never marked or removed.
   * A file that has no mark is removed and the download said to have failed. The name is held until then.
   *
   * What is said: the person's pane hears when it ended (saved, or failed; a cancelled one is nothing to say), if the tab is still there.
   * An agent's driver hears that it began and how it ended (browser-driver.ts joins the two), if the download was the agent's when it
   * began: its tab had not been stopped (what a person does with the page after a stop is not the agent's, and neither is a download they
   * start), and the tab is still there at the end (a tab closed and opened again is another's). The item may end after the
   * page, the tab or the app is gone: nothing here touches `contents`, the item is only listened to, and nothing is said once the
   * manager is disposed.
   */
  function saveDownload(
    event: { preventDefault(): void },
    item: DownloadItemLike,
    contents: unknown,
  ) {
    const tab = tabOf(contents);
    const agent = tab?.agent && !tab.agent.stopped ? tab.agent : null;
    const id = ++downloadCount;
    let name = FALLBACK_NAME;
    let reserved: Reserved | null = null;
    try {
      name = plainFileName(item.getFilename());
      const files = deps.downloads;
      if (disposed || !downloadNames || !files) throw new Error("nowhere to save");
      reserved = downloadNames.reserve(name);
      name = reserved.name;
      item.setSavePath(reserved.path);
      const held = reserved;
      let concluded = false;
      const conclude = (state: string) => {
        if (concluded) return;
        concluded = true;
        concludeDownload(tab, agent, id, name, held.path, state);
      };
      const value = newMark(files);
      // A transfer that breaks can be resumed, so Electron says so here and not as `done` (which then never comes): nothing here resumes
      // one, so it ends now, and is cancelled so that no half of a file is left under the name.
      item.on("updated", (_event, state) => {
        if (state !== "interrupted") return;
        conclude(state);
        try {
          item.cancel();
        } catch {}
      });
      item.on("done", (_event, state) => {
        if (state !== "completed") {
          held.release();
          conclude(state);
          return;
        }
        // Whole: marked before anything is said (or the file is gone and the download failed), and its name is held until then. The
        // app, the tab or the page may be gone by the time it is: nothing here waits for them, and nothing is said to a tab that is not there.
        const sealing = sealDownload(files, held.path, value)
          .then((sealed) => {
            held.release();
            conclude(sealed ? state : "interrupted");
          })
          .catch(() => held.release())
          .finally(() => seals.delete(sealing));
        seals.add(sealing);
      });
    } catch {
      reserved?.release();
      event.preventDefault();
      try {
        item.cancel();
      } catch {}
      concludeDownload(tab, agent, id, name, "", "interrupted");
      return;
    }
    if (agent && !disposed)
      tell(agent, {
        kind: "download",
        text: startedNote(name),
        download: { id, phase: "started" },
      });
  }
  /** How a download ended (Electron's `done` states: completed, cancelled, interrupted) is said as above. */
  function concludeDownload(
    tab: Tab | undefined,
    agent: Agent | null,
    id: number,
    name: string,
    path: string,
    state: string,
  ) {
    if (disposed || !tab || tabs.get(tab.id) !== tab) return;
    const saved = state === "completed";
    const cancelled = state === "cancelled";
    if (!cancelled)
      deps.emit({
        type: "notice",
        chatId: tab.chatId,
        tabId: tab.id,
        kind: saved ? "saved" : "download",
        text: saved ? `Saved “${name}” to Downloads.` : `“${name}” couldn’t be downloaded.`,
        // For the notification's Show in Finder.
        ...(saved ? { file: path } : {}),
      });
    if (agent)
      tell(agent, {
        kind: saved ? "saved" : "download",
        text: saved ? savedNote(path) : failedNote(name, cancelled ? "was cancelled" : "failed"),
        download: { id, phase: "ended" },
      });
  }

  /** The device a tab is drawn as now: the agent's, while one that set it has the tab, else the person's. */
  const deviceOf = (tab: Tab): DeviceChoice | null =>
    tab.agent && tab.agentDevice !== undefined ? tab.agentDevice : tab.device;
  /** The user agent a device brings, or nothing: the Browser's own. */
  const userAgentOf = (choice: DeviceChoice | null) =>
    choice ? (deviceShape(choice).agent?.userAgent ?? "") : "";

  /** What an agent's page is to be laid out at: its device, or else the size its view has. */
  function pageLayout(tab: Tab, size: ViewportSize, scale: number): PageLayout {
    const choice = deviceOf(tab);
    if (!choice) return size;
    const shape = deviceShape(choice);
    const chrome = (process.versions.chrome ?? "0").split(".")[0];
    return { width: shape.width, height: shape.height, device: { shape, scale, chrome } };
  }

  function snapshot(tab: Tab): TabState {
    const contents = tab.view?.webContents;
    const live = contents && !contents.isDestroyed() ? contents : null;
    const url = tab.blocked
      ? tab.blocked.text
      : shown(tab.failure?.url ?? tab.priming ?? live?.getURL() ?? "");
    const base = {
      chatId: tab.chatId,
      tabId: tab.id,
      opened: tab.opened,
      ...agentFields(tab),
      ...(deviceOf(tab) ? { device: deviceOf(tab)!, ...(tab.box ? { box: tab.box } : {}) } : {}),
      ...(live && tab.pageUrl && userAgentOf(deviceOf(tab)) !== tab.loadedAgent
        ? { reload: true }
        : {}),
      ...(tab.reviving ? { reviving: true } : {}),
      url,
      title: tab.title || (url ? hostOf(url) : ""),
      canGoBack:
        Boolean(live && hasEarlierPage(live.navigationHistory)) || Boolean(tab.blocked && live),
      canGoForward: Boolean(live?.navigationHistory.canGoForward()) && !tab.blocked,
      loading: Boolean(live?.isLoading()) && !tab.blocked,
    };
    if (tab.blocked)
      return {
        ...base,
        security: "secure",
        page: "blocked",
        scheme: tab.blocked.scheme,
        canGoBack: true,
        loading: false,
      };
    if (tab.failure)
      return {
        ...base,
        security: tab.failure.kind === "certificate" ? "certificate" : "secure",
        page: tab.failure.kind,
        loading: false,
      };
    if (!live && tab.evicted)
      return {
        ...base,
        url: shown(tab.evicted.url),
        title: tab.evicted.title || hostOf(shown(tab.evicted.url)),
        security: securityOf(shown(tab.evicted.url)),
        page: "empty",
        canGoBack: false,
        canGoForward: false,
        loading: false,
        evicted: true,
      };
    if (!live)
      return {
        ...base,
        url: "",
        title: "",
        security: "secure",
        page: "empty",
        canGoBack: false,
        canGoForward: false,
        loading: false,
      };
    return { ...base, security: securityOf(url), page: base.loading ? "loading" : "page" };
  }
  /**
   * The chat is working a turn that has used this tab. A chat that is working says nothing about its tab before then: a main chat's turn
   * that answers without browsing must not mark the page it left idle as driven, or keep it open for good.
   */
  const turnWorks = (agent: Agent) => agent.turnUsed && Boolean(deps.chatWorking?.(agent.chatId));
  /** What a tab says about the agent that has it: whether it is working, whether it was stopped, and what it is doing. Nothing when none has. */
  function agentFields(tab: Tab): Pick<TabState, "agent"> | null {
    const agent = tab.agent;
    if (!agent) return null;
    // A stopped agent is not working, whatever else is true (a call that has not finished unwinding, a turn that began after the stop):
    // only a call that begins after the stop says `busy` again.
    const busy = !agent.stopped && (agent.running.length > 0 || turnWorks(agent));
    const action = busy ? agent.running[0]?.action : undefined;
    return {
      agent: {
        chatId: agent.chatId,
        busy,
        stopped: agent.stopped,
        ...(action ? { action } : {}),
      },
    };
  }

  /**
   * The person took an agent's tab to another page, or reloaded it, from the pane: its driver hears it now, before the page commits (the
   * agent's actions that were worked out on the page before are not sent to the one that comes). A tab with no page has nothing to tell.
   */
  function personActs(tab: Tab, event: PersonEvent) {
    personUsed(tab);
    const agent = tab.agent;
    if (!agent || agent.closed) return;
    if (!tab.view || tab.view.webContents.isDestroyed()) return;
    tellPerson(agent, "url" in event && event.url ? { ...event, url: shown(event.url) } : event);
  }
  /** The person used the tab, with its page or without: it is never closed for being idle from now on. */
  function personUsed(tab: Tab) {
    tab.used = true;
    if (tab.agent) armIdle(tab.agent);
  }
  function tellPerson(agent: Agent, event: PersonEvent) {
    if (event.kind !== "input") personUsed(agent.tab);
    if (event.kind !== "used" && event.kind !== "input") {
      agent.moves++;
      agent.moved = personSaid(event);
    }
    for (const listener of Array.from(agent.listeners.person)) listener(event);
  }
  /** The address of the entry `offset` pages from the one the tab is at (-1 back, 1 forward), null when there is none. */
  const entryUrl = (history: WebContentsLike["navigationHistory"], offset: number) =>
    history.getEntryAtIndex(history.getActiveIndex() + offset)?.url ?? null;

  function publish(tab: Tab) {
    tab.marks = JSON.stringify(agentFields(tab));
    say(tab);
    layout();
  }
  /** Tells the pane of the tab. A tab an agent opened is told of once it has an address: one that waits for a place is not there yet. */
  function say(tab: Tab) {
    const state = snapshot(tab);
    tab.listed ||= state.page !== "empty" || Boolean(state.url);
    if (tab.listed) deps.emit({ type: "state", tab: state });
  }
  /** Says what changed about the agent that has a tab, when something did: which, busy, stopped or what it is doing. */
  function syncAgent(tab: Tab) {
    if (disposed || tabs.get(tab.id) !== tab) return;
    const marks = JSON.stringify(agentFields(tab));
    if (marks === tab.marks) return;
    tab.marks = marks;
    say(tab);
  }

  /** Puts every native view where the pane says, or hides it. Called after anything that could move or show one. */
  function layout() {
    if (disposed) return;
    const rect = viewport.visible ? viewport.rect : null;
    // Inset by the container's hairline is the pane's job; here only the rounding to whole device-independent pixels.
    const zoom = rect ? deps.zoomFactor() || 1 : 1;
    const bounds = rect && {
      x: Math.round(rect.x * zoom),
      y: Math.round(rect.y * zoom),
      width: Math.max(0, Math.round(rect.width * zoom)),
      height: Math.max(0, Math.round(rect.height * zoom)),
    };
    if (bounds && bounds.width > 0 && bounds.height > 0)
      lastPane = clampViewport({ width: bounds.width, height: bounds.height });
    let shown: Rect | null = null;
    for (const tab of tabs.values()) {
      const view = tab.view;
      if (!view || view.webContents.isDestroyed()) continue;
      const state = snapshot(tab);
      // The pane is open on this tab. A page scaled into no room is not shown: the scale would be nothing.
      const inPane =
        bounds !== null &&
        tab.chatId === viewport.chatId &&
        tab.id === viewport.tabId &&
        (!tab.agent?.placed || (bounds.width > 0 && bounds.height > 0));
      const showing =
        inPane && !viewport.still && (state.page === "page" || state.page === "loading");
      // A page that is not in the pane makes no sound (a hidden tab, and a view waiting in the holder). A still stands in for the page while
      // an overlay is up (⌘K), and the page behind it plays on: a video does not cut out.
      if (tab.appliedMuted !== !inPane) {
        view.webContents.setAudioMuted(!inPane);
        tab.appliedMuted = !inPane;
      }
      // A view no agent has that is not on show is told it may slow its timers (Electron's default, said so that the plan's rule is kept in
      // the code). The shown view, and one the app protects (see `isProtected`), are left as Electron has them, and none of those is ever told
      // to stay awake: Electron's docs say `false` makes the whole window draw and changes what the Page Visibility API says. One an agent
      // has is told once (it is made so in the holder): its driver needs frames from it whether or not it is in the pane.
      const seated = Boolean(tab.agent?.placed);
      if (seated && tab.appliedThrottle !== false) {
        view.webContents.setBackgroundThrottling(false);
        tab.appliedThrottle = false;
      } else if (
        !seated &&
        tab.appliedThrottle !== true &&
        (tab.appliedThrottle === false || (!inPane && !isProtected(tab)))
      ) {
        view.webContents.setBackgroundThrottling(true);
        tab.appliedThrottle = true;
      }
      tab.hiddenSince = inPane ? null : (tab.hiddenSince ?? now());
      const pane = showing ? bounds : null;
      // A tab with a device has its view where the device fits in the pane; `pane` stays the size the pane has.
      const device = deviceOf(tab);
      const fit = inPane && device ? deviceBounds(bounds, deviceShape(device)) : null;
      // A still stands in the same box while the view is hidden, so the box is said whenever the pane has the tab.
      if (inPane) placeBox(tab, fit, zoom);
      const at = pane ? (fit?.bounds ?? pane) : null;
      tab.scale = (pane && fit?.scale) || 1;
      if (seated) placeAgent(tab, view, at, pane, tab.scale);
      else placeUser(tab, view, at, pane);
      syncDevice(tab);
      // The corners round the bottom of the pane: only a view that covers it takes them.
      if (at && pane && coversBottom(at, pane)) shown = at;
      syncStillTimer(tab);
    }
    placeCorners(shown, zoom);
  }

  /**
   * The corners over the bottom of the page on show: only where the pane said its bottom is round (it says 0 under a strip or without a
   * rounded container) and in what colours. Radius and hairline scale with the page zoom as the rectangle does.
   */
  function placeCorners(bounds: Rect | null, zoom: number) {
    const { radius, ground, hairline } = viewport;
    const spec: CornersSpec | null =
      bounds && radius > 0 && ground && hairline
        ? {
            bounds,
            radius: Math.max(1, Math.round(radius * zoom)),
            ring: Math.max(1, Math.round(zoom)),
            ground,
            hairline,
          }
        : null;
    const key = spec ? JSON.stringify(spec) : "";
    if (key === appliedCorners) return;
    appliedCorners = key;
    deps.corners?.(spec);
  }

  /** Says where a device's view is in the pane, when that changed (`TabState.box`). */
  function placeBox(tab: Tab, fit: ReturnType<typeof deviceBounds> | null, zoom: number) {
    const rect = viewport.rect;
    const box =
      fit && rect
        ? {
            x: fit.bounds.x / zoom - rect.x,
            y: fit.bounds.y / zoom - rect.y,
            width: fit.bounds.width / zoom,
            height: fit.bounds.height / zoom,
            scale: fit.scale,
          }
        : undefined;
    if (JSON.stringify(box) === JSON.stringify(tab.box)) return;
    tab.box = box;
    say(tab);
  }

  /**
   * The device of a person's tab, told to its page through a hold of its own on the view's debugger (no domain is enabled). While an
   * agent has the tab its session sends everything, in the queue its input goes through, and nothing is sent from here; the person's
   * device is told again after the agent lets go, which undoes what was set. A page that has not committed takes none yet.
   */
  function syncDevice(tab: Tab, blank = false): Promise<void> {
    const contents = tab.view?.webContents;
    if (!contents || contents.isDestroyed()) return Promise.resolve();
    if (tab.agent) {
      forgetSent(tab);
      return Promise.resolve();
    }
    if (!tab.device) {
      releaseDevice(tab);
      return Promise.resolve();
    }
    // Nothing committed (`getURL()` names the page being loaded before that): the debugger would never be answered.
    if (tab.crashed || !(tab.pageUrl || blank)) return Promise.resolve();
    let link = tab.link;
    if (!link) {
      try {
        const share = sharedDebugger(contents, "device");
        share.attach("1.3");
        // Detached from outside (the page went, or the engine let it go): the next look attaches again.
        const gone = () => {
          if (tab.link === made) tab.link = null;
        };
        const made: DeviceLink = {
          debugger: share,
          sent: "",
          wanted: null,
          forgotten: 0,
          busy: null,
          off: () => share.removeListener("detach", gone),
        };
        share.on("detach", gone);
        link = tab.link = made;
      } catch (error) {
        console.error("browser: could not draw a tab as its device:", error);
        return Promise.resolve();
      }
    }
    link.wanted = pageLayout(tab, tab.size ?? DEFAULT_VIEWPORT, tab.scale);
    return tellDevice(tab, link);
  }

  /** Sends a link's page the layout it is to have: the last one asked for, however many were while it was sending. */
  function tellDevice(tab: Tab, link: DeviceLink): Promise<void> {
    if (link.busy) return link.busy;
    if (!link.wanted?.device || layoutKey(link.wanted) === link.sent) return Promise.resolve();
    // Cleared by the sending itself as it ends: a size asked for just after would else find it still there and be left unsent.
    link.busy = sendDevice(tab, link);
    return link.busy;
  }

  /** The page is not as it was told (an agent's seat, a crash): the next look tells it again. */
  function forgetSent(tab: Tab) {
    if (!tab.link) return;
    tab.link.sent = "";
    tab.link.wanted = null;
    tab.link.forgotten++;
  }

  async function sendDevice(tab: Tab, link: DeviceLink): Promise<void> {
    try {
      while (tab.link === link && !tab.agent) {
        const layout = link.wanted;
        if (!layout?.device || layoutKey(layout) === link.sent) break;
        const { shape, scale, chrome } = layout.device;
        const forgotten = link.forgotten;
        // Asked before each command: one sent after the device was taken off, or under an agent's own, would stay on the page.
        const stale = () => tab.link !== link || !!tab.agent || link.forgotten !== forgotten;
        for (const [method, params] of deviceCommands(shape, scale, chrome)) {
          if (stale()) break;
          await link.debugger.sendCommand(method, params);
        }
        if (!stale()) link.sent = layoutKey(layout);
      }
    } catch (error) {
      // A page that is going: its next commit is told again.
      console.error("browser: a page did not take its device:", error);
    } finally {
      link.busy = null;
    }
  }

  /** Takes a person's device off its page. The overrides are cleared first: another holder can keep the debugger attached. */
  function releaseDevice(tab: Tab) {
    const link = tab.link;
    if (!link) return;
    tab.link = null;
    link.off();
    const cleared = DEVICE_CLEAR.map(([method, params]) =>
      Promise.resolve(link.debugger.sendCommand(method, params)).catch(() => {}),
    );
    // Not let go when a device was set again meanwhile: that hold is this one's name.
    void Promise.all(cleared).then(() => {
      if (!tab.link) link.debugger.detach();
    });
  }

  /**
   * Loads `url` in a view made for a tab with a device: a blank page first, told of the device, so that no script of the page, and not its
   * request, sees the Mac. The blank entry is no page (`hasEarlierPage`), so Back does not show it.
   */
  function loadAsDevice(tab: Tab, view: ViewLike, url: string): Promise<void> {
    const contents = view.webContents;
    const load = ++tab.loads;
    tab.priming = null;
    const choice = deviceOf(tab);
    if (!choice || contents.getURL()) return contents.loadURL(url);
    tab.priming = url;
    const overtaken = () => tab.loads !== load || tab.view !== view || contents.isDestroyed();
    // An agent's session is not attached to a new view yet, and `syncDevice` sends nothing for its tab: the device is held here while the
    // page is asked for, and the session sends its own when it attaches.
    // A name of its own: letting go must not take the person's hold, which may be made while the page loads.
    const share = tab.agent ? sharedDebugger(contents, "priming") : null;
    const told = async () => {
      if (!share) return syncDevice(tab, true);
      share.attach("1.3");
      const { device } = pageLayout(tab, tab.size ?? DEFAULT_VIEWPORT, 1);
      if (!device) return;
      for (const [method, params] of deviceCommands(device.shape, 1, device.chrome))
        await share.sendCommand(method, params);
    };
    return contents
      .loadURL("about:blank")
      .then(() => (overtaken() ? undefined : told()))
      .catch(() => {})
      .then(() => {
        if (overtaken()) return;
        tab.priming = null;
        return contents.loadURL(url);
      })
      .finally(() => {
        // Not cleared first: an agent's session that attached meanwhile has its own on the page, and letting go of the last hold
        // clears everything.
        if (share && !contents.isDestroyed()) share.detach();
      });
  }

  const coversBottom = (view: Rect, pane: Rect) =>
    view.x === pane.x && view.width === pane.width && view.y + view.height === pane.y + pane.height;

  function placeUser(tab: Tab, view: ViewLike, bounds: Rect | null, pane: Rect | null) {
    // An agent had it: it comes back to the main window, hidden unless it is on show there.
    if (tab.appliedPlace === "holder") {
      view.setVisible(false);
      deps.placeView(view, "pane");
      tab.appliedBounds = "";
    } else if (tab.appliedPlace === "pane") tab.appliedVisible = true;
    tab.appliedPlace = null;
    if (bounds) {
      tab.size = clampViewport(pane ?? bounds);
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      if (key !== tab.appliedBounds) {
        view.setBounds(bounds);
        tab.appliedBounds = key;
      }
      if (tab.appliedBackground !== viewport.background) {
        view.setBackgroundColor(viewport.background);
        tab.appliedBackground = viewport.background;
      }
      tab.lastShown = ++seen;
      if (!tab.appliedVisible) {
        view.setVisible(true);
        tab.appliedVisible = true;
      }
    } else if (tab.appliedVisible) {
      view.setVisible(false);
      tab.appliedVisible = false;
    }
    deps.pointingShield?.(view, tab.pointer?.paused === true);
  }

  /**
   * An agent's view is never hidden (see the top of this file): shown, it is in the pane, and its page is laid out at the pane's size;
   * otherwise it is back in the holder window at the size it last had, which is not laid out again. A view an agent has just been given is
   * in the main window, shown or hidden: it is not hidden from here on.
   */
  function placeAgent(
    tab: Tab,
    view: ViewLike,
    bounds: Rect | null,
    pane: Rect | null,
    scale: number,
  ) {
    const hidden = tab.appliedPlace === null && !tab.appliedVisible;
    if (tab.appliedPlace === null && tab.appliedVisible) tab.appliedPlace = "pane";
    tab.appliedVisible = false;
    if (hidden && !bounds) {
      const size = tab.size ?? (tab.size = clampViewport(lastPane ?? DEFAULT_VIEWPORT));
      deps.placeView(view, "holder", size);
      tab.appliedPlace = "holder";
      tab.appliedBounds = "";
    }
    if (bounds) {
      // The view follows the pane at once, as a person's does; the page's layout follows in the driver's queue (`applySize`).
      const size = clampViewport(pane ?? bounds);
      tab.size = size;
      if (tab.appliedPlace !== "pane") {
        deps.placeView(view, "pane");
        tab.appliedPlace = "pane";
        tab.appliedBounds = "";
      }
      const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      if (key !== tab.appliedBounds) {
        view.setBounds(bounds);
        tab.appliedBounds = key;
      }
      if (tab.appliedBackground !== viewport.background) {
        view.setBackgroundColor(viewport.background);
        tab.appliedBackground = viewport.background;
      }
      if (hidden) view.setVisible(true);
      tab.lastShown = ++seen;
      applySize(tab, pageLayout(tab, size, scale));
    } else {
      const size = tab.size ?? (tab.size = clampViewport(lastPane ?? DEFAULT_VIEWPORT));
      if (tab.appliedPlace !== "holder") {
        deps.placeView(view, "holder", size);
        tab.appliedPlace = "holder";
        tab.appliedBounds = "";
      }
      const key = `holder,${size.width},${size.height}`;
      if (tab.appliedBounds !== key) {
        view.setBounds({ x: 0, y: 0, ...size });
        tab.appliedBounds = key;
      }
      if (hidden) view.setVisible(true);
      // Not on show, the view keeps the pane's size and only the page is told of the device, at full scale.
      applySize(tab, pageLayout(tab, size, 1));
    }
    deps.pointingShield?.(view, tab.pointer?.paused === true);
  }

  /**
   * Tells the driver the size the page is laid out at, once per change. The driver queues it behind the input in flight and keeps only the
   * last of several (a pane that is being dragged). While the driver has not answered, the view and the page are two layouts apart: no
   * still is taken then (`refreshStill`), and one that was being taken is let go (`capture`).
   */
  function applySize(tab: Tab, wanted: PageLayout, retrying = false) {
    const agent = tab.agent;
    if (!agent || agent.closed) return;
    const size = { ...wanted, ...clampViewport(wanted) };
    tab.layout = size;
    const key = layoutKey(size);
    if (tab.appliedSize === key) return;
    // A size the driver failed at (a page that does not answer) is not sent again by every event after it: its one retry is waiting, or
    // has failed, and only another size is sent.
    if (tab.failedSize === key && !retrying) return;
    if (tab.failedSize !== key) {
      if (tab.sizeRetry) clearTimeout(tab.sizeRetry);
      tab.sizeRetry = null;
      tab.failedSize = "";
    }
    tab.appliedSize = key;
    tab.sizeGen++;
    tab.sizing++;
    agent.driver
      .setViewport(size)
      .then(() => {
        if (tab.appliedSize === key) tab.failedSize = "";
      })
      .catch((error) => {
        // A tab that went away has no page left to lay out. Any other failure leaves the page at the wrong size: say so, and try once more
        // after a moment (a quiet page sends no event that would).
        if (agent.closed || !agent.alive || tab.appliedSize !== key) return;
        tab.appliedSize = "";
        tab.failedSize = key;
        console.error("browser: could not lay out an agent's page at the pane's size:", error);
        if (retrying || tab.sizeRetry) return;
        tab.sizeRetry = setTimeout(() => {
          tab.sizeRetry = null;
          if (disposed || agent.closed || !tab.layout || tab.failedSize !== key) return;
          applySize(tab, tab.layout, true);
        }, sizeRetryMs);
        (tab.sizeRetry as { unref?(): void }).unref?.();
      })
      .finally(() => {
        tab.sizing--;
      });
  }

  /** A new view or page starts with no capture held against it: the old one's, if they ever answer, change nothing of it. */
  function freeStill(tab: Tab) {
    if (tab.capturing) clearTimeout(tab.capturing);
    tab.capturing = null;
    tab.stillLetGo = 0;
  }
  /** Ends pointing in a tab, if it is on: the engine's inspector goes with the debugger, and the pane is told. */
  function endPointing(tab: Tab) {
    const pointer = tab.pointer;
    if (!pointer) return;
    tab.pointer = null;
    pointer.stop();
  }
  /** Why the person cannot point at the tab's page now, or null. */
  function pointBlocked(tab: Tab): string | null {
    const live = tab.view && !tab.view.webContents.isDestroyed() ? tab.view.webContents : null;
    if (!live || tab.blocked || tab.failure || !isPageUrl(live.getURL()))
      return "There’s no page to point at.";
    if (live.isLoading()) return "The page is loading.";
    return null;
  }

  /** Turns the engine's inspector on in a person's tab: refused with the reason while it cannot be (`pointBlocked`). */
  async function startPointing(tab: Tab): Promise<{ ok: boolean; reason?: string }> {
    const blocked = pointBlocked(tab);
    if (blocked) return { ok: false, reason: blocked };
    const contents = tab.view!.webContents;
    const said = (extra: { hover?: string; refused?: string } = {}) =>
      deps.emit({ type: "point", chatId: tab.chatId, tabId: tab.id, on: true, ...extra });
    const pointer: Pointer = createPointer({
      debugger: sharedDebugger(contents, "pointer"),
      // The agent's sessions of the page's frames when it holds the debugger; else none, and the pointer attaches them itself.
      frameSessions: () =>
        tab.agentFrames
          ? Array.from(tab.agentFrames, ([sessionId, url]) => ({ sessionId, url }))
          : null,
      pageUrl: () => shown(contents.getURL()),
      onInputBlocked: (blocked) => {
        if (tab.view) deps.pointingShield?.(tab.view, blocked);
      },
      onHover: (hover) =>
        said(
          !hover ? {} : "refused" in hover ? { refused: hover.refused } : { hover: hover.label },
        ),
      onPick: (element) =>
        deps.emit({ type: "pointed", chatId: tab.chatId, tabId: tab.id, element }),
      onEnd: () => {
        if (tab.pointer === pointer) tab.pointer = null;
        deps.emit({ type: "point", chatId: tab.chatId, tabId: tab.id, on: false });
      },
    });
    tab.pointer = pointer;
    try {
      await pointer.start();
    } catch {
      if (tab.pointer === pointer) tab.pointer = null;
      return { ok: false, reason: "The page can’t be pointed at." };
    }
    // The tab may have gone, or its page moved on, while the inspector was turned on.
    if (tab.pointer !== pointer) {
      pointer.stop();
      return { ok: false, reason: "closed" };
    }
    said();
    return { ok: true };
  }

  function destroyView(tab: Tab) {
    endPointing(tab);
    const view = tab.view;
    if (tab.agent) tab.agent.placed = false;
    if (!view) return;
    // A page that was on show leaves the corners over nothing: they are asked to go once the view is gone.
    const wasShown = tab.appliedVisible || tab.appliedPlace === "pane";
    // The page goes away with its dialogs: the pane is told, and the page is not answered (there is none to answer).
    clearWaits(tab);
    endDialogs(tab, "destroyed");
    tab.chatLink = null;
    tab.view = null;
    // The view's debugger went with it.
    tab.link?.off();
    tab.link = null;
    tab.priming = null;
    tab.scale = 1;
    tab.appliedVisible = false;
    tab.appliedBounds = "";
    tab.appliedMuted = null;
    tab.appliedThrottle = null;
    tab.appliedPlace = null;
    tab.appliedSize = "";
    tab.hiddenSince = null;
    tab.crashed = null;
    tab.pageUrl = "";
    // A view that is gone is not loading a closed page again. (`evictView` and `backToEvicted`, which keep the page, read `reviving` first.)
    tab.reviving = null;
    stopStillTimer(tab);
    freeStill(tab);
    try {
      deps.removeView(view);
    } catch {
      /* the window may already be gone */
    }
    try {
      if (!view.webContents.isDestroyed()) view.webContents.close();
    } catch {
      /* already closed */
    }
    if (wasShown) layout();
    wakeSlots();
  }

  /** The tabs of a chat's set, in the order they were opened. */
  const setOf = (chatId: string) =>
    Array.from(tabs.values()).filter((tab) => tab.chatId === chatId);
  /** A new tab in a chat's set, with no page. The caller has seen that the set has room. */
  function makeTab(chatId: string, openedBy: string | null): Tab {
    const opened = ++openings;
    const tab: Tab = {
      id: `t${opened}`,
      chatId,
      opened,
      openedBy,
      used: openedBy === null,
      listed: openedBy === null,
      passwords: new Set(),
      icon: null,
      iconAsked: 0,
      view: null,
      pointer: null,
      viewKind: "web",
      blocked: null,
      failure: null,
      personAt: 0,
      heldPopup: null,
      certError: null,
      openerTab: null,
      agentFrames: null,
      lastStill: null,
      pageUrl: "",
      toldUrl: "",
      generation: 0,
      evicted: null,
      reviving: null,
      lastShown: 0,
      hiddenSince: null,
      appliedThrottle: null,
      stillTimer: null,
      stillFirst: null,
      capturing: null,
      stillAt: Number.NEGATIVE_INFINITY,
      stillAsked: 0,
      stillKept: 0,
      stillLetGo: 0,
      title: "",
      appliedVisible: false,
      appliedBounds: "",
      appliedBackground: "",
      agent: null,
      crashed: null,
      unusedTimer: null,
      appliedMuted: null,
      appliedPlace: null,
      size: null,
      appliedSize: "",
      device: null,
      box: undefined,
      scale: 1,
      link: null,
      loadedAgent: "",
      priming: null,
      loads: 0,
      layout: null,
      failedSize: "",
      sizeRetry: null,
      sizing: 0,
      sizeGen: 0,
      refused: false,
      marks: "",
      dialogs: createTabDialogs({
        show: (dialog) => showDialog(tab, dialog),
        close: (id) => {
          if (!disposed)
            deps.emit({ type: "dialog-closed", chatId: tab.chatId, tabId: tab.id, id });
        },
        update: (id, repeat) => {
          if (!disposed)
            deps.emit({ type: "dialog-repeat", chatId: tab.chatId, tabId: tab.id, id, repeat });
        },
      }),
      pageHadKeys: false,
      chatLink: null,
      waits: new Set(),
      pageFocused: false,
      pageBlurredAt: Number.NEGATIVE_INFINITY,
    };
    tabs.set(tab.id, tab);
    return tab;
  }

  /* ---------- Agent tabs ---------- */

  const agentLive = () =>
    Array.from(tabs.values()).filter(
      (tab) => tab.agent?.placed && tab.view && !tab.view.webContents.isDestroyed(),
    );
  /**
   * An agent's tab that may be given up for another: nothing is calling it, its chat is not working a turn that used it (the same two
   * facts the pane's "driving" mark comes from, see `agentFields`) and the app does not protect it.
   */
  const evictable = (tab: Tab) =>
    tab.agent !== null &&
    !tab.agent.closed &&
    tab.agent.calls === 0 &&
    !turnWorks(tab.agent) &&
    deps.canEvict?.(tab.chatId, tab.id) !== false;
  /** The tab the pane is showing now (a still in its place under an overlay does not make it any less so). */
  const isShown = (tab: Tab) =>
    viewport.visible && viewport.chatId === tab.chatId && viewport.tabId === tab.id;
  /** A view that the cap and the sweeps leave alone, and that is not told it may throttle: the shown tab, an agent's busy tab, and what the app protects. */
  /** A page with a pop-up of its own still open: the pop-up may report back to it (a sign-in), so its page is kept. */
  const hasPopup = (tab: Tab) =>
    Array.from(tabs.values()).some((other) => other.openerTab === tab.id && other.view);
  const isProtected = (tab: Tab) =>
    isShown(tab) ||
    hasPopup(tab) ||
    (tab.agent ? !evictable(tab) : deps.canEvict?.(tab.chatId, tab.id) === false);

  /** Whether `tab` may have a view now: a place is free, or the oldest idle agent tab gave its up. Never gives up a working tab, the tab on show or a person's. */
  function makeRoom(tab: Tab): boolean {
    const others = agentLive().filter((other) => other !== tab);
    if (others.length < agentTabs) return true;
    // Never the tab on show: its page is what the person is looking at.
    const victim = others
      .filter((other) => evictable(other) && !isShown(other))
      .sort((a, b) => (a.agent as Agent).active - (b.agent as Agent).active)[0];
    if (!victim) return false;
    yieldPlace(victim);
    return true;
  }
  /**
   * An agent's tab that nothing is calling gives its place up. A tab only an agent has used gives its page up with it; one the person opened
   * or has used keeps its page, as an ordinary tab.
   */
  function yieldPlace(tab: Tab) {
    if (tab.used && tab.agent) endSeat(tab.agent, "released");
    else evictView(tab);
  }
  function wakeSlots() {
    const waiting = [...slotWaiters];
    slotWaiters.clear();
    for (const wake of waiting) wake();
  }
  /** Resolves when a place may have freed (a tab went, or a call ended), or soon: whether a chat is still working is not announced. */
  function nextChange(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        slotWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, AGENT_POLL_MS);
      (timer as { unref?(): void }).unref?.();
      slotWaiters.add(done);
    });
  }
  /** The tab's view, made now if it has none. What the tab showed before (a crash, a failure, a page given up) is not what it shows now. */
  function claimView(agent: Agent, tab: Tab): ViewLike {
    // Pointing goes on: the debugger is shared (`sharedDebugger`), and the inspector lets go of the agent's mouse (`wrapDebugger`).
    agent.placed = true;
    if (tab.view && !tab.view.webContents.isDestroyed()) {
      layout();
      return tab.view;
    }
    tab.failure = null;
    tab.blocked = null;
    tab.evicted = null;
    return ensureView(tab);
  }
  /**
   * Waits for a place among the agent tabs, up to the wait, and returns the tab's view. The view is made in the same synchronous step
   * that wins the place, so a place that was won cannot be taken by a call that was woken by the same freed place: that one looks
   * again, finds none, and goes on waiting for what is left of its time.
   */
  async function acquireSlot(a: Agent, tab: Tab, attempt: Start): Promise<ViewLike> {
    if (a.placed && tab.view && !tab.view.webContents.isDestroyed()) return claimView(a, tab);
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      wakeSlots();
    }, agentWait);
    (timer as { unref?(): void }).unref?.();
    try {
      for (;;) {
        if (a.closed || disposed) throw new Error(closedText(a));
        // Looked at before `makeRoom`, which may give up another tab: a call that was stopped takes nothing.
        if (attempt.cancelled) throw new Error(WAIT_STOPPED);
        if (makeRoom(tab)) return claimView(a, tab);
        if (expired) throw new Error(`${agentTabs} browser tabs are in use; finish or try again`);
        await nextChange();
      }
    } finally {
      clearTimeout(timer);
    }
  }

  function makeAgent(tab: Tab, chatId: string): Agent {
    const agent: Agent = {
      chatId,
      tab,
      placed: false,
      driver: null as unknown as BrowserDriver,
      listeners: { navigated: new Set(), person: new Set(), notice: new Set(), gone: new Set() },
      calls: 0,
      idle: null,
      active: ++seen,
      alive: false,
      closed: false,
      closedBy: null,
      start: null,
      pending: new Set(),
      port: null as unknown as BrowserPort,
      running: [],
      stopped: false,
      turnUsed: false,
      held: false,
      input: false,
      dispatched: [],
      moveObservation: null,
      chooser: null,
      loading: false,
      moves: 0,
      moved: "",
    };
    const chooseFiles = deps.chooseFiles;
    if (chooseFiles)
      agent.chooser = createChooser({
        now,
        idle: () => agent.calls === 0 && agent.dispatched.length === 0,
        shown: () => {
          const tab = agentTab(agent);
          // A still in the page's place means a dialog (or a menu) is over it: the sheet would open over that.
          return Boolean(
            tab && isShown(tab) && !viewport.still && (deps.keyboard?.active?.() ?? true),
          );
        },
        page: () => agentTab(agent)?.generation ?? -1,
        occupied: () =>
          deps.emit({
            type: "notice",
            chatId: tab.chatId,
            tabId: tab.id,
            kind: "busy",
            text: AGENT_AT_WORK,
          }),
        send: (method, params, sessionId) => {
          const live = agentContents(agent);
          if (!live) return Promise.reject(new Error(closedText(agent)));
          const { debugger: real } = live.contents;
          return sizing(
            live.contents,
            method,
            sessionId,
            !sessionId
              ? real.sendCommand(method, params)
              : real.sendCommand(method, params, sessionId),
          );
        },
        chooseFiles,
      });
    agent.port = makePort(agent);
    let counter = numbers.get(tab.chatId);
    if (!counter) numbers.set(tab.chatId, (counter = { next: 1 }));
    agent.driver = (deps.createDriver ?? createBrowserDriver)(
      {
        port: agent.port,
        onStuck: () => stuck(agent),
        numbers: counter,
        passwords: tab.passwords,
      },
      chatId,
    );
    tab.agent = agent;
    if (tab.unusedTimer) clearTimeout(tab.unusedTimer);
    tab.unusedTimer = null;
    armIdle(agent);
    return agent;
  }
  /**
   * The agent leaves the tab, which stays, as the page it is: its driver is told and lets go of the page, and the view is an ordinary one,
   * unless another agent is given the tab in the same step (`next`), which has its place and its view as they are.
   */
  function endSeat(agent: Agent, reason: "released" | "quit", next = false) {
    const tab = agent.tab;
    if (tab.agent !== agent) return;
    agent.closedBy = reason;
    agent.closed = true;
    agent.alive = false;
    agent.placed = false;
    if (agent.idle) clearTimeout(agent.idle);
    agent.idle = null;
    for (const listener of Array.from(agent.listeners.gone)) listener({ reason });
    endWaits(agent);
    agent.driver.dispose();
    for (const set of Object.values(agent.listeners)) set.clear();
    tab.agent = null;
    forgetSent(tab);
    // The agent's device goes with it; the person's choice is the tab's again.
    const drawn = tab.agentDevice !== undefined;
    delete tab.agentDevice;
    tab.appliedSize = "";
    tab.failedSize = "";
    if (tab.sizeRetry) clearTimeout(tab.sizeRetry);
    tab.sizeRetry = null;
    if (disposed) return;
    if (drawn && next) say(tab);
    if (next) return;
    // What the agent did counts as use of the page, for what is given up first, and the time it is hidden for starts no
    // earlier than the agent's last use of it.
    tab.lastShown = Math.max(tab.lastShown, agent.active);
    if (tab.hiddenSince !== null) tab.hiddenSince = Math.max(tab.hiddenSince, now() - agentIdle);
    wakeSlots();
    layout();
    // The view is an ordinary one now, and counts as one; it is not itself given up for that.
    trimToCap(0, tab);
    armUnused(tab);
    syncAgent(tab);
    if (drawn) say(tab);
  }
  /** A tab an agent opened, that nobody has used and no agent has, closes after the time an agent keeps one, unless it is on show. */
  function armUnused(tab: Tab) {
    if (tab.unusedTimer) clearTimeout(tab.unusedTimer);
    tab.unusedTimer = null;
    if (tab.used || tab.openedBy === null || tab.agent || disposed) return;
    tab.unusedTimer = setTimeout(() => {
      tab.unusedTimer = null;
      if (tab.used || tab.agent || disposed) return;
      if (isShown(tab)) return armUnused(tab);
      closeTab(tab, "closed");
    }, agentIdle);
    (tab.unusedTimer as { unref?(): void }).unref?.();
  }
  /** What a call that finds the agent's tab closed says: the person's close has its own sentence, every other end the plain one. */
  const closedText = (agent: Agent) => goneText(agent.closedBy);
  /** A call of the agent's runs in its tab, or input it sent is on its way: what the page asks now is its doing. */
  const agentActs = (agent: Agent) => agent.calls > 0 || agent.dispatched.length > 0;
  const agentTab = (agent: Agent): Tab | null => {
    const { tab } = agent;
    return tab.agent === agent && !agent.closed && tabs.get(tab.id) === tab ? tab : null;
  };
  /** The tab and its page, when the tab is up (it has a committed page and nothing has taken it away). */
  function agentContents(agent: Agent) {
    const tab = agentTab(agent);
    const contents = tab?.view?.webContents;
    return tab && contents && !contents.isDestroyed() && agent.alive ? { tab, contents } : null;
  }

  function armIdle(agent: Agent) {
    if (agent.idle) clearTimeout(agent.idle);
    agent.idle = null;
    if (agent.closed || disposed || agent.calls > 0) return;
    agent.idle = setTimeout(() => {
      agent.idle = null;
      if (agent.closed || disposed) return;
      const { tab } = agent;
      // A chat that is working a turn that used the tab may call again at any moment: it keeps it, and is looked at again later.
      if (agent.calls > 0 || turnWorks(agent)) return armIdle(agent);
      // A tab the person opened or has used is never closed for being idle (plan §7): the agent leaves it, and it is an ordinary tab.
      if (tab.used || tab.openedBy === null) return endSeat(agent, "released");
      // One on show is not closed while it is: the strip's "the tab stays open".
      if (isShown(tab)) return armIdle(agent);
      closeTab(tab, "closed");
    }, agentIdle);
    (agent.idle as { unref?(): void }).unref?.();
  }
  /** Something used the tab: it is not idle. */
  function touch(agent: Agent) {
    agent.active = ++seen;
    armIdle(agent);
  }
  /**
   * The page got a key or a click. The keyboard is the person's from then on, unless the event is one the agent's own debugger sent (the
   * page reports it before the command is answered, so it is still in `dispatched`): an event that differs from every one of those in
   * what it is, where it is or which key it is, is the person's, even while the agent is sending.
   */
  function inputIsOurs(agent: Agent, input: PageInput, pointingPress = false): boolean {
    return agent.moveObservation
      ? observeNativeInput(agent.moveObservation, input)
      : pointingPress
        ? claimPointingPress(agent.dispatched, input)
        : isDispatched(agent.dispatched, input) || mouseInFlight(agent.dispatched, input, now());
  }
  function used(agent: Agent, input: PageInput, ours = inputIsOurs(agent, input)) {
    if (!ours) {
      agent.input = true;
      // All independently observed person input fences a pending pointer-routing proof, even
      // when a move or wheel is not otherwise described as using the page.
      tellPerson(agent, { kind: "input" });
      // Their press, or their key: that is working in the page. Moving the mouse over it, scrolling it, letting go and a modifier key
      // alone are not.
      const press = input.kind === "mouse" ? "mouseDown" : "keyDown";
      if (input.event.type === press && !MODIFIER_KEYS.has(String(input.event.key)))
        tellPerson(agent, { kind: "used" });
      // A chooser the page asks for just after their press, release or key is theirs (browser-chooser.ts).
      if (
        GESTURE_EVENTS.has(String(input.event.type)) &&
        !MODIFIER_KEYS.has(String(input.event.key))
      )
        agent.chooser?.person();
    }
    touch(agent);
  }

  /**
   * The call that is bringing the tab up was stopped: its wait for a place ends, and it makes no view and gives up no other tab. The
   * next `ready()` starts afresh.
   */
  function cancelStart(agent: Agent) {
    const attempt = agent.start;
    if (!attempt) return;
    attempt.cancelled = true;
    agent.start = null;
    wakeSlots();
  }

  /** Rejects what waits on the page of this tab. */
  function endWaits(agent: Agent) {
    for (const stop of Array.from(agent.pending)) stop();
  }
  /** Settles when `promise` does, or with GONE when the tab goes first. */
  function untilGone<T>(agent: Agent, promise: Promise<T>): Promise<T | typeof GONE> {
    return new Promise((resolve, reject) => {
      const onGone = () => {
        agent.pending.delete(onGone);
        resolve(GONE);
      };
      agent.pending.add(onGone);
      promise.then(
        (value) => {
          agent.pending.delete(onGone);
          resolve(value);
        },
        (error) => {
          agent.pending.delete(onGone);
          reject(error);
        },
      );
    });
  }

  /** The tab's view goes (given up, crashed, stuck): the driver is told first, so it detaches from a page that is still there. The tab stays, and the next `open` makes a new view. */
  function dropAgentView(tab: Tab, reason: GoneReason) {
    const agent = tab.agent;
    if (!agent) return;
    agent.alive = false;
    for (const listener of Array.from(agent.listeners.gone)) listener({ reason });
    endWaits(agent);
    destroyView(tab);
  }
  /** Gives up a tab's view to save memory: the address and title stay, and the pane says why the page is gone; Reload brings it back. */
  function evictView(tab: Tab) {
    const before = snapshot(tab);
    const contents = tab.view?.webContents;
    // The Blocked page says an address that is no page: the page the view is on under it is the one that stays.
    const own = contents && !contents.isDestroyed() ? contents.getURL() : "";
    const url = isWebUrl(before.url) ? before.url : isPageUrl(own) ? own : "";
    // A view still loading an evicted page has no address of its own yet: the page it was asked for is the one that stays.
    tab.evicted = url ? { url, title: tab.title } : tab.reviving;
    tab.reviving = null;
    // The page is alive for this moment and is being closed on purpose (the cap, a sweep): a dialog it holds is answered quietly, once,
    // as a hidden tab's is, and its card (if the pane was sent one) is taken away. The shown tab is never given up, so this is a dialog that
    // waited for the pane. A view that is destroyed from outside has no page left to answer (`destroyView`).
    stopDialogs(tab);
    if (tab.agent) dropAgentView(tab, "evicted");
    else destroyView(tab);
    tab.failure = null;
    tab.blocked = null;
    publish(tab);
  }
  /** A reload of an evicted page was stopped: the tab is closed again, as it was, and its still is still good. */
  function backToEvicted(tab: Tab, was: { url: string; title: string }) {
    tab.reviving = null;
    // Stop on the reload: the page it was loading may be held in a dialog (its card over the last view). It is answered quietly once, and
    // the card goes, before the view does.
    stopDialogs(tab);
    if (tab.agent) dropAgentView(tab, "evicted");
    else destroyView(tab);
    tab.failure = null;
    tab.blocked = null;
    tab.evicted = was;
    publish(tab);
  }
  /** The page's renderer is gone, or the driver found it stuck: the dead view is closed, and the next `open` makes a fresh one. */
  function deadAgentPage(tab: Tab, url: string, reason: "crashed" | "stuck") {
    tab.failure = { kind: "failed", url };
    dropAgentView(tab, reason);
    publish(tab);
  }
  function stuck(agent: Agent) {
    const tab = agentTab(agent);
    const contents = tab?.view?.webContents;
    if (!tab || !contents || contents.isDestroyed()) return;
    notify(tab, "crashed", "The page stopped answering.");
    deadAgentPage(tab, contents.getURL(), "stuck");
  }

  /** Closes a tab for good: an agent that has it is told and its driver disposed, the view destroyed, the tab forgotten. */
  function closeTab(tab: Tab, reason: "closed" | "closed-by-user" | "released" | "quit") {
    if (tabs.get(tab.id) !== tab) return;
    // Who is told once, by its next call (unless a call that was running has told it by then, see `track`): the agents whose own tab this is.
    // Any other end than the person's close forgets it.
    for (const [chatId, id] of Array.from(own)) {
      if (id !== tab.id) continue;
      own.delete(chatId);
      if (reason === "closed-by-user") closedByUser.add(chatId);
      else closedByUser.delete(chatId);
    }
    for (const [chatId, id] of Array.from(made)) if (id === tab.id) made.delete(chatId);
    for (const taken of takenFrom.values()) taken.delete(tab.id);
    const agent = tab.agent;
    if (agent) {
      // Said before the waits are woken: a call that is waiting for a place reads it when it looks again.
      agent.closedBy = reason;
      agent.closed = true;
      agent.alive = false;
      if (agent.idle) clearTimeout(agent.idle);
      agent.idle = null;
      for (const listener of Array.from(agent.listeners.gone)) listener({ reason });
      endWaits(agent);
      agent.driver.dispose();
      for (const set of Object.values(agent.listeners)) set.clear();
    }
    // Forgotten first: the view's own events have nothing to say of a tab that is gone.
    tabs.delete(tab.id);
    destroyView(tab);
    if (tab.sizeRetry) clearTimeout(tab.sizeRetry);
    if (tab.unusedTimer) clearTimeout(tab.unusedTimer);
    wakeSlots();
    if (tab.listed && !disposed) deps.emit({ type: "closed", chatId: tab.chatId, tabId: tab.id });
  }

  /**
   * Wraps the real debugger: an empty session id is left out, and a page that is gone is not asked. The agent's input is noted for the
   * rule of a file chooser (what the agent sent, and when the page answered, is the last time its click could have activated a page
   * script), and a chooser that is the person's is taken from the events the session hears (browser-chooser.ts).
   */
  function wrapDebugger(tab: Tab, contents: WebContentsLike, agent: Agent): DebuggerLike {
    const real = contents.debugger;
    // The person may be pointing at the page: the debugger is theirs too.
    const share = sharedDebugger(contents, "agent");
    // What the session listens with, and what it was given in its place.
    const heard = new Map<unknown, (...args: any[]) => void>();
    // The agent's sessions of the page's frames from other sites, for the pointer (`frameSessions`). Nothing is sent from here: the engine
    // is still announcing the frame when this runs (browser-cdp.ts, rule 1).
    const frames = (_event: unknown, method: string, params: any) => {
      if (!tab.agentFrames) return;
      if (method === "Target.attachedToTarget" && params?.targetInfo?.type === "iframe")
        tab.agentFrames.set(String(params.sessionId), String(params.targetInfo.url ?? ""));
      else if (method === "Target.detachedFromTarget")
        tab.agentFrames.delete(String(params?.sessionId));
    };
    // The scripts the session put on the page (the print stub), by the answer that names each.
    const scripts: Array<Promise<unknown>> = [];
    /** Takes the session's scripts and domains off a debugger that another holder keeps, as detaching would have. */
    const undoSession = () => {
      const send = (method: string, params?: object) =>
        void Promise.resolve(real.sendCommand(method, params)).catch(() => {});
      for (const [method, params] of AGENT_UNDO) send(method, params);
      for (const added of scripts.splice(0))
        void added
          .then((answer) => {
            const identifier = (answer as { identifier?: string } | null)?.identifier;
            if (identifier) send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
          })
          .catch(() => {});
      send("Network.disable");
      send("Accessibility.disable");
      // The pointer draws with these two.
      if (debuggerHolders.get(contents)?.has("pointer")) return;
      send("DOM.disable");
      send("Page.disable");
    };
    let turn: InputTurn | null = null;
    let observation: MoveObservation | null = null;
    let pressPoint: NativeMovePoint | undefined;
    return {
      beginInputTurn: () => {
        if (turn) throw new Error("a browser input turn is already running");
        const pointer = tab.pointer;
        let released = false;
        let ready = !pointer;
        const held: InputTurn = {
          ready: pointer
            ? pointer.pause().then(() => {
                ready = true;
              })
            : Promise.resolve(),
          current: () =>
            ready &&
            !released &&
            !agent.closed &&
            tab.agent === agent &&
            !contents.isDestroyed() &&
            tab.view?.webContents === contents &&
            tab.pointer === pointer,
          release: () => {
            if (released) return;
            released = true;
            if (turn === held) turn = null;
            pressPoint = undefined;
            pointer?.resume();
          },
        };
        turn = held;
        return held;
      },
      observeMove: (point): MoveObservation => {
        if (agent.moveObservation) throw new Error("a browser move is already being observed");
        pressPoint = undefined;
        const probe: NativeMoveObservation = {
          point,
          started: false,
          observed: false,
          ambiguous: false,
        };
        agent.moveObservation = probe;
        const observed: MoveObservation = {
          current: () => agent.moveObservation === probe && !probe.ambiguous,
          release: () => {
            if (agent.moveObservation === probe) {
              if (probe.started && !probe.ambiguous) pressPoint = probe.point;
              agent.moveObservation = null;
            }
            if (observation === observed) observation = null;
          },
        };
        observation = observed;
        return observed;
      },
      attach: (version) => {
        // The frames the pointer attached itself go first, so the agent's auto-attach announces them to it.
        tab.pointer?.yieldFrames();
        share.attach(version);
        tab.agentFrames = new Map();
        real.on("message", frames);
      },
      detach: () => {
        turn?.release();
        observation?.release();
        real.removeListener("message", frames);
        tab.agentFrames = null;
        if (contents.isDestroyed()) return;
        share.detach();
        // The person is pointing, or their tab has a device, so the debugger stays: what the agent's session set on the page is undone
        // here, as detaching would have (frames and workers no longer wait for it, a file chooser opens, the page's size, focus and
        // `print` are its own again, and no domain reports).
        if (real.isAttached()) {
          undoSession();
          // Pointing goes on in the page's frames from other sites: the pointer attaches them itself now.
          tab.pointer?.takeFrames();
        }
      },
      isAttached: () => !contents.isDestroyed() && share.isAttached(),
      // Electron rejects an empty or undefined session id ("Empty session id is not allowed") and reports the page's own session as "".
      sendCommand: (method, params, sessionId) => {
        const pointerInput = POINTER_TAKES.test(method);
        // A prepared turn must never wait for a different inspector after its final validity check.
        if (pointerInput && turn && !turn.current())
          return Promise.reject(new Error("the browser input turn changed"));
        // Noted before it is sent: the page reports the event while the command is still being answered.
        const dispatch: Dispatched | null =
          method === "Input.dispatchKeyEvent" || method === "Input.dispatchMouseEvent"
            ? { method, params: { ...params }, at: now() }
            : null;
        if (dispatch) agent.dispatched.push(dispatch);
        const input = method.startsWith("Input.");
        if (input) agent.chooser?.agent();
        const send = () => {
          if (dispatch) {
            dispatch.begun = true;
            dispatch.at = now();
            if (
              pressPoint &&
              dispatch.method === "Input.dispatchMouseEvent" &&
              dispatch.params.x === pressPoint.x &&
              dispatch.params.y === pressPoint.y
            )
              dispatch.point = pressPoint;
          }
          if (
            method === "Input.dispatchMouseEvent" &&
            (params as { type?: string })?.type === "mouseMoved" &&
            agent.moveObservation
          )
            agent.moveObservation.started = true;
          return sizing(
            contents,
            method,
            sessionId,
            !sessionId
              ? real.sendCommand(method, params)
              : real.sendCommand(method, params, sessionId),
          );
        };
        // A driver turn has already paused the inspector. Other debugger users retain the one-command pause.
        const pointer = pointerInput && !turn ? tab.pointer : null;
        const sent = pointer
          ? pointer
              .pause()
              .then(send)
              .finally(() => pointer.resume())
          : send();
        if (method === "Page.addScriptToEvaluateOnNewDocument" && !sessionId) scripts.push(sent);
        if (!dispatch && !input) return sent;
        return Promise.resolve(sent).finally(() => {
          if (dispatch) agent.dispatched.splice(agent.dispatched.indexOf(dispatch), 1);
          if (input) agent.chooser?.agent();
        });
      },
      on: ((event: string, listener: (...args: any[]) => void) => {
        if (event !== "message" || !agent.chooser) return real.on(event as "message", listener);
        const chooser = agent.chooser;
        const wrapped = (e: unknown, method: string, params: any, sessionId?: string) => {
          // A frame that goes ends what was asked of it; the session hears of it as before.
          if (method === "Target.detachedFromTarget") chooser.detached(String(params?.sessionId));
          const taken =
            method === "Page.fileChooserOpened" &&
            chooser.offer(params ?? {}, sessionId || undefined, (plain) => {
              // Late, and the session may have stopped listening: it is not told then.
              if (heard.get(listener) !== wrapped) return;
              listener(e, method, plain ? { ...params, unavailable: true } : params, sessionId);
            });
          if (!taken) listener(e, method, params, sessionId);
        };
        heard.set(listener, wrapped);
        return real.on("message", wrapped);
      }) as DebuggerLike["on"],
      removeListener: (event, listener) => {
        const wrapped = heard.get(listener);
        heard.delete(listener);
        return real.removeListener(event, wrapped ?? listener);
      },
    };
  }

  /** Brings the tab to a view with a committed page (its own again, when `page` is wanted and it gave it up; else a blank one), so the debugger can attach. */
  async function start(agent: Agent, attempt: Start, page: boolean): Promise<void> {
    if (disposed || agent.closed) throw new Error(closedText(agent));
    const tab = agentTab(agent);
    if (!tab) throw new Error(closedText(agent));
    if (isLocalTab(tab)) throw new Error(LOCAL_TAB_TEXT);
    const gaveUp = page && !hasView(tab) ? tab.evicted : null;
    const view = await acquireSlot(agent, tab, attempt);
    const contents = view.webContents;
    if (gaveUp && !contents.getURL()) {
      tab.evicted = gaveUp;
      const loaded = await untilGone(
        agent,
        Promise.race([
          loadIn(tab, gaveUp.url).catch(() => {}),
          new Promise<void>((resolve) =>
            // Not the blank page a device is told to first.
            contents.on("did-navigate", (_event: unknown, url: string) => {
              if (url !== "about:blank") resolve();
            }),
          ),
        ]),
      );
      if (loaded === GONE) throw new Error(closedText(agent));
    }
    // A page loaded by `openUrl` has a committed page already. A new view has none, and does not answer the debugger until it does.
    if (!contents.getURL()) {
      const loaded = await untilGone(agent, contents.loadURL("about:blank"));
      if (loaded === GONE) throw new Error(closedText(agent));
    }
    if (agent.closed || tab.view !== view || contents.isDestroyed())
      throw new Error(closedText(agent));
    agent.alive = true;
  }

  /** Resolves when the page that is loading stops, or with GONE when the tab goes first. */
  function stopsLoading(agent: Agent, contents: WebContentsLike) {
    return new Promise<"stopped" | typeof GONE>((resolve) => {
      const finish = (value: "stopped" | typeof GONE) => {
        contents.removeListener("did-stop-loading", onStop);
        agent.pending.delete(onGone);
        resolve(value);
      };
      const onStop = () => finish("stopped");
      const onGone = () => finish(GONE);
      contents.on("did-stop-loading", onStop);
      agent.pending.add(onGone);
    });
  }
  /** Runs `start` (a navigation that has no promise of its own) and resolves when the page has loaded or failed. */
  function loadsAfter(agent: Agent, contents: WebContentsLike, start: () => void) {
    return new Promise<"loaded" | typeof GONE>((resolve) => {
      let loading = false;
      const finish = (value: "loaded" | typeof GONE) => {
        contents.removeListener("did-start-loading", onStart);
        contents.removeListener("did-stop-loading", onStop);
        contents.removeListener("did-navigate-in-page", onInPage);
        contents.removeListener("did-fail-load", onFail);
        agent.pending.delete(onGone);
        resolve(value);
      };
      const onStart = () => {
        loading = true;
      };
      const onStop = () => {
        if (loading) finish("loaded");
      };
      const onInPage = (_event: unknown, _url: string, isMainFrame: boolean) => {
        if (isMainFrame) finish("loaded");
      };
      const onFail = (
        _event: unknown,
        code: number,
        _text: string,
        _url: string,
        isMainFrame: boolean,
      ) => {
        if (isMainFrame && classifyLoadError(code) !== "ignore") finish("loaded");
      };
      const onGone = () => finish(GONE);
      contents.on("did-start-loading", onStart);
      contents.on("did-stop-loading", onStop);
      contents.on("did-navigate-in-page", onInPage);
      contents.on("did-fail-load", onFail);
      agent.pending.add(onGone);
      start();
      // The navigation starts at once, before a listener could hear it.
      loading ||= contents.isLoading();
    });
  }

  const isAborted = (error: unknown) =>
    (error as { errno?: number } | null)?.errno === ERR_ABORTED ||
    (error as { code?: string } | null)?.code === "ERR_ABORTED";

  async function navigateAgent(agent: Agent, url: string): Promise<NavigateResult> {
    const live = agentContents(agent);
    if (!live) return { ok: false, reason: closedText(agent) };
    const { tab, contents } = live;
    const before = tab.generation;
    tab.refused = false;
    // A tab showing a file on this Mac has its view in the local pages' session: going to the web would close it under the agent's call.
    if (tab.viewKind === "local")
      return {
        ok: false,
        reason: LOCAL_TAB_TEXT,
      };
    const started = begin(tab, url);
    if (!started.ok)
      return {
        ok: false,
        reason:
          started.reason === "credentials"
            ? "an address with a user name or password in it is not allowed"
            : started.reason === "not-web"
              ? "only http and https addresses can be opened"
              : TAB_CLOSED,
      };
    const ended = await untilGone(
      agent,
      started.loading.then(
        () => null,
        (error: unknown) => ({ error }),
      ),
    );
    if (ended === GONE) return { ok: false, reason: closedText(agent) };
    if (ended === null) return { ok: true };
    if (tab.refused) return { ok: false, reason: REFUSED_REASON };
    if (isAborted(ended.error)) {
      // ERR_ABORTED is also what a load reports when the page it was leaving asked to confirm (beforeunload) and the debugger
      // accepted: loadURL rejects, and the navigation goes on a moment later (measured: about 1 ms, with the page loading all the while).
      // So it is not a failure by itself: wait for the loading to stop, then see whether a page was committed since the call began. If one
      // was, the navigation happened and is accepted, and the outcome names the address the page really has (`port.url()` reads `getURL()`),
      // not the one that was asked for.
      if (contents.isLoading() && (await stopsLoading(agent, contents)) === GONE)
        return { ok: false, reason: closedText(agent) };
      if (tab.failure || tab.generation > before) return { ok: true };
      return { ok: false, reason: tab.refused ? REFUSED_REASON : NOT_LEFT };
    }
    // A failed load has put its failure in the tab (offline, certificate, failed): the driver reads it from `failure()`.
    if (tab.failure) return { ok: true };
    return { ok: false, reason: NOT_LOADED };
  }

  async function backAgent(agent: Agent): Promise<NavigateResult> {
    const live = agentContents(agent);
    if (!live) return { ok: false, reason: closedText(agent) };
    const { tab, contents } = live;
    const history = contents.navigationHistory;
    // The blank page a tab starts on is not a page that was opened.
    if (!hasEarlierPage(history)) return { ok: false, reason: NO_EARLIER };
    tab.blocked = null;
    tab.failure = null;
    const ended = await untilGone(
      agent,
      loadsAfter(agent, contents, () => history.goBack()),
    );
    return ended === GONE ? { ok: false, reason: closedText(agent) } : { ok: true };
  }

  /**
   * A navigation of the agent's that the person overtook (they took the tab elsewhere, or reloaded it, while it ran) is not the agent's:
   * the page that committed is theirs, whatever the load reported (a load that is replaced by another is aborted, and an aborted load
   * that was followed by a commit is taken as a navigation that happened). It ends with what the person did.
   */
  async function unlessOvertaken(
    agent: Agent,
    navigation: () => Promise<NavigateResult>,
  ): Promise<NavigateResult> {
    const moves = agent.moves;
    const result = await navigation();
    return agent.moves !== moves && !agent.closed ? { ok: false, reason: agent.moved } : result;
  }

  /** The 1a port for one agent's tab. */
  function makePort(agent: Agent): BrowserPort {
    const tabState = () => {
      const tab = agentTab(agent);
      return tab ? snapshot(tab) : null;
    };
    return {
      ready(options) {
        if (!agent.start) {
          const attempt: Start = { cancelled: false, promise: Promise.resolve() };
          attempt.promise = start(agent, attempt, options?.page === true).finally(() => {
            if (agent.start === attempt) agent.start = null;
          });
          agent.start = attempt;
        }
        return agent.start.promise;
      },
      hasPage() {
        const tab = agentTab(agent);
        return Boolean(
          tab && !isLocalTab(tab) && (tab.evicted || (hasView(tab) && isWebUrl(tab.pageUrl))),
        );
      },
      debugger() {
        const live = agentContents(agent);
        if (!live) throw new Error(closedText(agent));
        if (isLocalTab(live.tab)) throw new Error(LOCAL_TAB_TEXT);
        return wrapDebugger(live.tab, live.contents, agent);
      },
      resize(choice) {
        const tab = agentTab(agent);
        if (!tab) throw new Error(closedText(agent));
        const device = choice === null ? null : parseDevice(choice);
        // `null` means the pane's size and is over the person's choice: a device that is not one must not become it.
        if (choice !== null && !device) throw new RangeError("that is not a device size");
        tab.agentDevice = device;
        tab.sizeGen++;
        say(tab);
        layout();
      },
      navigate: (url) => unlessOvertaken(agent, () => navigateAgent(agent, url)),
      back: () => unlessOvertaken(agent, () => backAgent(agent)),
      url: () => tabState()?.url ?? "",
      title: () => tabState()?.title ?? "",
      failure() {
        const state = tabState();
        return state &&
          (state.page === "offline" || state.page === "certificate" || state.page === "failed")
          ? { kind: state.page, url: state.url }
          : null;
      },
      on(event, listener) {
        const listeners = agent.listeners[event] as Set<typeof listener>;
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  }

  /** A view that was destroyed from outside (not by this manager) is cleaned up like one that was closed: it must not be counted, or stay in its window. */
  function reapDestroyed() {
    for (const tab of Array.from(tabs.values())) {
      if (!tab.view || !tab.view.webContents.isDestroyed()) continue;
      if (tab.agent) dropAgentView(tab, "closed");
      else destroyView(tab);
    }
  }
  /** A person's views that are alive, other than `except`. */
  const userViews = (except?: Tab) =>
    Array.from(tabs.values()).filter(
      (other) =>
        other !== except &&
        !other.agent?.placed &&
        other.view &&
        !other.view.webContents.isDestroyed(),
    );
  /** The tab that was shown least recently of those the cap may give up, or undefined. */
  const oldestOf = (candidates: Tab[]) =>
    candidates.filter((other) => !isProtected(other)).sort((a, b) => a.lastShown - b.lastShown)[0];
  /** Gives up the people's views over the cap, the one shown longest ago first. Stops when only protected ones are left: the cap is exceeded for the moment. */
  function trimToCap(room: number, except?: Tab) {
    for (;;) {
      const live = userViews(except);
      if (live.length + room <= maxViews) return;
      const victim = oldestOf(live);
      if (!victim) return;
      evictView(victim);
    }
  }

  /**
   * The person's page opened a pop-up: a new tab of the chat, after the others, made around the contents Electron made for it, and put on
   * show. Returns those contents for Electron (`createWindow`). The pop-up closing itself (`window.close()`) closes its tab, and the page
   * that opened it is shown again.
   */
  function openPopup(opener: Tab, contents: unknown): unknown {
    const tab = makeTab(opener.chatId, null);
    tab.openerTab = opener.id;
    const view = ensureView(tab, "web", contents);
    const own = view.webContents as WebContentsLike & {
      once?(event: string, listener: () => void): unknown;
    };
    own.once?.("close", () => {
      // Only the page's own window.close(): a view the app gives up to save memory (`destroyView`) is no longer the tab's when it closes.
      if (tabs.get(tab.id) !== tab || tab.view !== view) return;
      const back = tab.openerTab ? tabs.get(tab.openerTab) : undefined;
      const wasShown = isShown(tab);
      closeTab(tab, "closed");
      if (back && wasShown) deps.emit({ type: "show", chatId: back.chatId, tabId: back.id });
    });
    publish(tab);
    const from = opener.view?.webContents.getURL() || opener.pageUrl;
    notify(tab, "popup", `${hostOf(from) || "A page"} opened this tab.`);
    // On show when its page is: a pop-up of a page the person has left does not pull the pane to it.
    if (isShown(opener)) deps.emit({ type: "show", chatId: tab.chatId, tabId: tab.id });
    return view.webContents;
  }

  function ensureView(tab: Tab, kind: Tab["viewKind"] = tab.viewKind, adopt?: unknown): ViewLike {
    if (tab.view && !tab.view.webContents.isDestroyed()) return tab.view;
    reapDestroyed();
    const seated = Boolean(tab.agent);
    if (!seated) {
      // The cap is on live views, not on tabs: the one shown least recently gives up its page. An agent's tabs have a cap of their own.
      trimToCap(1, tab);
    } else if (!makeRoom(tab)) {
      throw new Error(`${agentTabs} browser tabs are in use; finish or try again`);
    }
    // An agent's page is laid out at the size the pane last had when it is first made, and keeps the size it has after that.
    if (seated) tab.size ??= clampViewport(lastPane ?? DEFAULT_VIEWPORT);
    const view = deps.createView(
      kind === "local" && local ? local.partition : deps.partition,
      seated ? "holder" : "window",
      (seated && tab.size) || undefined,
      adopt,
    );
    tab.view = view;
    tab.viewKind = kind === "local" && local ? "local" : "web";
    if (tab.viewKind === "local")
      view.webContents.setWebRTCIPHandlingPolicy?.("disable_non_proxied_udp");
    views.add(view);
    view.setBackgroundColor(viewport.background);
    tab.appliedBackground = viewport.background;
    // Silent from the first moment: a page that plays on load must not be heard before the first layout.
    view.webContents.setAudioMuted(true);
    tab.appliedMuted = true;
    if (tab.agent) {
      tab.agent.placed = true;
      tab.appliedPlace = "holder";
      tab.appliedThrottle = false;
    } else view.setVisible(false);
    wire(tab, view);
    armSweep();
    return view;
  }

  /** An address as the address list keeps it: the same page at another fragment is one page. */
  const withoutFragment = (url: string) => url.replace(/#.*$/s, "");

  /** Tells the address list. A page is never held up by it, and never hears of its failures. */
  function tellHistory(kind: "visit" | "retitle", url: string, title: string) {
    // The address list keeps web addresses: never a local page, whose address is a path on this Mac.
    if (!isWebUrl(url)) return;
    try {
      deps.history?.[kind](url, title);
    } catch {
      /* the list is a convenience */
    }
  }

  const siteOf = (url: string) => {
    try {
      return new URL(url).origin;
    } catch {
      return "";
    }
  };
  function setIcon(tab: Tab, pixels: Uint8Array | null) {
    if (tab.icon === pixels || disposed || tabs.get(tab.id) !== tab) return;
    tab.icon = pixels;
    if (tab.listed) deps.emit({ type: "icon", chatId: tab.chatId, tabId: tab.id, pixels });
  }

  /**
   * Puts a view in the pane back into its box. Setting the box it has does nothing, so it is one pixel short first. A view in the
   * holder is left as large as its page: nobody sees it spill.
   */
  function rebox(tab: Tab, view: ViewLike) {
    if (tab.view !== view || view.webContents.isDestroyed()) return;
    const box = tab.appliedBounds.split(",").map(Number);
    if (box.length !== 4 || box.some((side) => !Number.isFinite(side))) return;
    const [x, y, width, height] = box;
    view.setBounds({ x, y, width, height: height - 1 });
    view.setBounds({ x, y, width, height });
  }

  function wire(tab: Tab, view: ViewLike) {
    const contents = view.webContents;
    const alive = () => tab.view === view && !contents.isDestroyed();
    reboxers.set(contents, () => rebox(tab, view));
    const changed = () => {
      if (alive()) publish(tab);
    };
    const refuse = (
      url: string,
      isMainFrame: boolean,
      event: { preventDefault(): void },
      byPage: boolean,
    ) => {
      // A local page (browser-local.ts) goes only to its own folder's pages, and a frame of one only in a page of that folder. A local page
      // does not go to the web itself (its session reaches no server anyway): only what the page starts, a link, a script, a form, a meta
      // refresh (`will-navigate`, `will-frame-navigate`). A redirect is of whatever load the person, the app or the page started, and an
      // address the person types for a local tab loads in a new view of the Browser's session (`loadIn`).
      const from = local && alive() ? contents.getURL() : "";
      const leaves = byPage && Boolean(local?.isPage(from)) && isMainFrame && isWebUrl(url);
      const allowed = local?.isPage(url)
        ? local.sameFolder(url, from)
        : !leaves && allowNavigation(url, isMainFrame);
      // A host whose invalid certificate the person went past is theirs alone: an agent's page is kept from it.
      if (allowed && agentPastCertificate(tab, url)) {
        event.preventDefault();
        if (isMainFrame) tab.refused = true;
        notify(
          tab,
          "blocked",
          "An agent’s page tried a site whose certificate isn’t valid. Only you can go on to it.",
          `${hostOf(url)} has a certificate that isn't valid; only the person can go on to it, so it was not opened`,
        );
        return true;
      }
      if (allowed) return false;
      event.preventDefault();
      // A link to another app (mailto:, zoommtg: …) that the page follows: asked on JAI's card, and opened by macOS on the person's yes.
      if (byPage && isMainFrame && !local?.isPage(url) && appLink(url)) {
        askAppLink(contents, url, (granted) => {
          if (granted) deps.openApp?.(url);
        });
        return true;
      }
      if (isMainFrame) tab.refused = true;
      notify(
        tab,
        "blocked",
        leaves ? localLeavesText : hasCredentials(url) ? blockedCredentialsText : blockedText,
      );
      return true;
    };
    for (const name of ["will-navigate", "will-redirect", "will-frame-navigate"]) {
      contents.on(
        name,
        (
          details: { url?: string; isMainFrame?: boolean; preventDefault(): void },
          url?: string,
          _inPlace?: boolean,
          isMainFrame?: boolean,
        ) => {
          refuse(
            details.url ?? url ?? "",
            details.isMainFrame ?? isMainFrame ?? name !== "will-frame-navigate",
            details,
            name !== "will-redirect",
          );
        },
      );
    }
    contents.setWindowOpenHandler(({ url, postBody }) => {
      // A person's web page that the person just pressed or typed in opens its pop-up as a tab of its own, after it, on show, and keeps
      // its link to it (`window.opener`, `postMessage`, `window.close()`): a sign-in pop-up reports back. Electron makes the pop-up's
      // contents (with the opener's preferences: same session, sandboxed, no preload) and the view host puts them in a view (`adopt`).
      // A POST into a new window is sent by the engine itself.
      const theirs = !tab.agent && tab.viewKind === "web" && now() - tab.personAt <= ACTIVATION_MS;
      if (isLoadable(url) && theirs && setOf(tab.chatId).length < MAX_TABS) {
        // One press, one pop-up: a page does not get to open more on the same press.
        tab.personAt = 0;
        return {
          action: "allow",
          // Closing the page that opened it leaves the pop-up open, as a tab of its own.
          outlivesOpener: true,
          createWindow: (options: { webContents?: unknown }) => openPopup(tab, options.webContents),
        };
      }
      if (postBody != null)
        notify(
          tab,
          "popup",
          "A form tried to open its result in a new window. JAI Browser can’t do that, so the page was left as it is.",
          "a form tried to open its result in a new window with POST; that is not supported (the page is unchanged)",
        );
      else if (isLoadable(url) && !tab.agent && tab.viewKind === "web" && !theirs) {
        // On its own, with no press or key of the person's: held. Open It opens it as a tab (`openHeldPopup`).
        tab.heldPopup = url;
        const opener = contents.getURL();
        notify(
          tab,
          "popup-held",
          `${hostOf(opener) || "This page"} tried to open a pop-up on its own.`,
        );
      } else if (isLoadable(url)) {
        // An agent's page, a page on this Mac, or no room for another tab: the address loads in this tab, as before.
        const opener = contents.getURL();
        notify(
          tab,
          "popup",
          setOf(tab.chatId).length >= MAX_TABS && !tab.agent
            ? `A pop-up from ${hostOf(opener) || "a page"} opened in this tab: ${MAX_TABS} tabs are open.`
            : `A pop-up from ${hostOf(opener) || "a page"} opened in this tab.`,
          `a pop-up replaced this page (from ${agentHostOf(opener) || "a page"}); earlier element numbers are gone`,
        );
        queueMicrotask(() => {
          if (alive()) void contents.loadURL(url).catch(() => {});
        });
      } else if (isWebUrl(url))
        notify(
          tab,
          "popup",
          "A pop-up with a user name or password in its address was blocked.",
          "a pop-up whose address has a user name or password was blocked (the page is unchanged)",
        );
      else
        notify(
          tab,
          "popup",
          "A page tried to open a window. JAI Browser blocked it.",
          "a page tried to open a window without a web address; it was blocked (the page is unchanged)",
        );
      return { action: "deny" };
    });
    // The person is typing the address of this tab in the pane: the field holds the keyboard.
    const typing = () => viewport.editing && isShown(tab);
    // A navigation the agent starts takes the keyboard from the app's composer when its view is shown in the pane. It is handed back as the
    // page moves on: when it is focused, commits, finishes loading, stops loading. A load that began while a call was running is the
    // agent's until it stops, whatever the call is doing by then. A person's own navigation, and a person who used the page, are not.
    // While they type the address the keyboard is theirs in the field whatever the page is doing (the agent's call, a redirect, a script),
    // and whoever used the page before: it is handed back every time.
    // The person's own tab too, while they type its address: a page that loads as they press ⌘L takes the keyboard from the field.
    const handBack = () => {
      if (!alive() || !deps.keyboard) return;
      if (!typing()) {
        const agent = tab.agent;
        if (!agent || tab.appliedPlace !== "pane") return;
        if (agent.running.length === 0 && !agent.loading) return;
        if (!agent.held || agent.input) return;
      }
      deps.keyboard.give();
    };
    for (const name of ["focus", "did-navigate", "did-finish-load"]) contents.on(name, handBack);
    // Whether the page has the keyboard, and when it lost it: a click in a corner of it moves the keyboard to a cover (`cornerFocused`).
    contents.on("focus", () => {
      tab.pageFocused = true;
    });
    contents.on("blur", () => {
      tab.pageFocused = false;
      tab.pageBlurredAt = now();
    });
    contents.on("did-start-loading", () => {
      if (tab.agent && tab.agent.running.length > 0) tab.agent.loading = true;
    });
    // A page that asked a dialog and goes away (the Ending table, docs/browser-dialogs-plan.md §3.1). A navigation of the main
    // frame that is not within the document is answered here, at its start: the page does not leave while its dialog is held, so waiting
    // for the commit would wait for the answer. `-cancel-dialogs` is Electron's own private event for a dialog that Chromium ended; a
    // renderer that crashed ends it too; a view that was destroyed has no page to answer.
    contents.on(
      "did-start-navigation",
      (
        details: { isMainFrame?: boolean; isSameDocument?: boolean },
        _url?: string,
        inPlace?: boolean,
        isMainFrame?: boolean,
      ) => {
        if (
          tab.view === view &&
          (details?.isMainFrame ?? isMainFrame) &&
          !(details?.isSameDocument ?? inPlace)
        ) {
          // The person's press was in the page that is going: a page of another site does not open pop-ups or apps on it, and what the
          // page held back goes with it.
          const going = String((details as { url?: string })?.url ?? _url ?? "");
          let same = false;
          try {
            same = new URL(going).origin === new URL(contents.getURL()).origin;
          } catch {
            /* not the same */
          }
          // (Only a page that loads: a link to another app starts as a navigation too, and is asked on its press, `askAppLink`.)
          if (isWebUrl(going) && !same) tab.personAt = 0;
          if (isWebUrl(going)) tab.heldPopup = null;
          endDialogs(tab, "navigated");
          // The page that was pointed at is going: so is pointing.
          endPointing(tab);
        }
      },
    );
    contents.on("-cancel-dialogs", () => {
      if (tab.view === view) endDialogs(tab, "cancelled");
    });
    // A view `destroyView` took away has ended its dialogs already, and may be followed by a newer view of the tab: only the tab's own
    // view that is destroyed by something else (the window closing) is ended here.
    contents.on("destroyed", () => {
      if (tab.view !== view) return;
      clearWaits(tab);
      endDialogs(tab, "destroyed");
    });
    contents.on("did-start-loading", changed);
    contents.on("did-stop-loading", () => {
      handBack();
      if (tab.agent) tab.agent.loading = false;
      // The blank page a device is told to is done loading: not the tab's page, so it ends nothing of the tab's.
      if (tab.priming) return;
      // The first load of a link from the chat is over: a dialog after this follows the ordinary rule.
      tab.chatLink = null;
      // A page that was closed to save memory is back once its load has ended without failing (it is usually back at `dom-ready`, before
      // this); a load that failed is still the reload of that page. A load that ended before anything of it committed (aborted, a download,
      // an empty answer) made no page: the tab goes back to what it was, as Stop does, and not to a view with nothing in it.
      if (tab.reviving && !tab.failure) {
        if (tab.pageUrl !== tab.reviving.url) {
          backToEvicted(tab, tab.reviving);
          return;
        }
        tab.reviving = null;
      }
      changed();
      void refreshStill(tab, true);
    });
    // The main frame's document is ready: the page that was closed to save memory is back, and the pane may show its view. Electron
    // reports no first paint for a view in a window (its `paint` event is for offscreen rendering only), and this is the earliest the
    // page has anything of its own to show. A load that failed has an error page whose document is ready too: that is not the page.
    contents.on("dom-ready", () => {
      if (!tab.reviving || tab.failure || tab.priming) return;
      tab.reviving = null;
      changed();
    });
    contents.on("page-title-updated", (_event: unknown, title: string) => {
      tab.title = titleOf(String(title ?? ""));
      changed();
      // The address list adds it to the page it was told of, as long as that is the page (an error page's title, and a page that has moved within
      // itself, are no page's).
      if (tab.toldUrl && tab.toldUrl === withoutFragment(tab.pageUrl))
        tellHistory("retitle", tab.toldUrl, tab.title);
    });
    contents.on("page-favicon-updated", (_event: unknown, named: unknown) => {
      if (!deps.icons || tab.view !== view || !isWebUrl(tab.pageUrl)) return;
      const asked = ++tab.iconAsked;
      void deps.icons
        .find(contents, named, tab.pageUrl)
        .then((pixels) => {
          if (asked === tab.iconAsked && tab.view === view && pixels) setIcon(tab, pixels);
        })
        .catch(() => {});
    });
    contents.on("did-navigate", (_event: unknown, url: string, code?: number) => {
      // The blank page a device is told to first is not a page of the tab's.
      if (tab.priming && url === "about:blank") return;
      tab.priming = null;
      // A new document brings the emulated size with it. Only where one is set: without it the short pixel can stay.
      if (tab.agent || deviceOf(tab)) rebox(tab, view);
      tab.loadedAgent = userAgentOf(deviceOf(tab));
      tab.crashed = null;
      // Another site's page has not this one's icon. The same site's keeps it until the page says otherwise.
      if (siteOf(String(url ?? "")) !== siteOf(tab.pageUrl)) {
        tab.iconAsked++;
        setIcon(tab, null);
      }
      // The page that was closed to save memory comes back at its own address: it was told when it first loaded.
      const revived = Boolean(tab.reviving && String(url ?? "") === tab.reviving.url);
      if (!code || code < 400) tab.failure = null;
      tab.blocked = null;
      tab.title = titleOf(contents.getTitle());
      tab.generation++;
      tab.dialogs.newPage(tab.generation);
      tab.pageUrl = String(url ?? "");
      freeStill(tab);
      // The page that was closed to save memory commits again at its own address: its last view stays good, for Stop and for being closed
      // again before a fresh one is taken. Any other commit is another page, whose view must never be that one.
      if (tab.reviving && String(url ?? "") === tab.reviving.url) {
        /* kept */
      } else {
        tab.reviving = null;
        tab.lastStill = null;
      }
      // The first commit after a link from the chat is that link's own page, whose scripts (and their alerts) run after it. A later one is the
      // person or the page going on, and the first-load rule is over.
      if (tab.chatLink) {
        if (tab.chatLink.committed) tab.chatLink = null;
        else tab.chatLink.committed = true;
      }
      if (tab.agent) {
        tab.agent.active = ++seen;
        for (const listener of Array.from(tab.agent.listeners.navigated))
          listener({ url: shown(String(url ?? "")), inPage: false });
      }
      changed();
      // A page that loaded (an HTTP answer under 400: Electron says -1 for anything that is not HTTP) and is not the one that was told last: a
      // reload commits the same address. Any other commit leaves nothing told.
      if (typeof code === "number" && code > 0 && code < 400) {
        const page = withoutFragment(String(url ?? ""));
        if (!revived && page !== tab.toldUrl) {
          tab.toldUrl = page;
          tellHistory("visit", page, tab.title);
        }
      } else tab.toldUrl = "";
    });
    contents.on("did-navigate-in-page", (_event: unknown, url: string, isMainFrame: boolean) => {
      if (isMainFrame) {
        tab.pageUrl = String(url ?? "");
        // The same document at another address: while it is on screen what was taken of it is still of it, and the next refresh (a second
        // on) replaces it. A page that is not on screen may have moved on without anyone looking (a route change it made itself): what
        // was taken of it is of the route before, and is not shown for the new one.
        if (tab.lastStill && onScreen(tab)) tab.lastStill = { ...tab.lastStill, url: tab.pageUrl };
        if (tab.agent)
          for (const listener of Array.from(tab.agent.listeners.navigated))
            listener({ url: shown(String(url ?? "")), inPage: true });
        changed();
        void refreshStill(tab, true);
      }
    });
    contents.on(
      "did-fail-load",
      (_event: unknown, code: number, _description: string, url: string, isMainFrame: boolean) => {
        if (!isMainFrame) return;
        tab.chatLink = null;
        const kind = classifyLoadError(code);
        if (kind === "ignore") return;
        tab.failure = { kind, url };
        // The closed page's notice has no words for a certificate error: the pane shows the ordinary certificate page then (see the design),
        // so this is no longer the closed page being loaded again, and its last view is not kept for it.
        if (kind === "certificate" && tab.reviving) {
          tab.reviving = null;
          tab.lastStill = null;
        }
        changed();
      },
    );
    contents.on("render-process-gone", () => {
      if (tab.view === view) endDialogs(tab, "crashed");
      // Its next process is told its device again.
      if (tab.view === view) forgetSent(tab);
      // Read before the view goes: a dead page has no address to ask.
      const url = contents.getURL();
      if (tab.agent) {
        notify(tab, "crashed", "The page stopped working.");
        deadAgentPage(tab, url, "crashed");
        return;
      }
      tab.crashed = { url };
      tab.failure = { kind: "failed", url };
      notify(tab, "crashed", "The page stopped working.");
      changed();
    });
    contents.on(
      "before-input-event",
      (
        event: { preventDefault(): void },
        input: {
          type: string;
          key: string;
          meta: boolean;
          control: boolean;
          alt: boolean;
          shift: boolean;
        },
      ) => {
        // A key the agent's own debugger sent is the agent's: it reaches its page, and never points.
        const agentKey =
          tab.agent !== null && isDispatched(tab.agent.dispatched, { kind: "key", event: input });
        // While pointing, the keys of pointing are the pointer's, wherever the keyboard is: never the page's.
        const pointKey =
          tab.pointer &&
          !agentKey &&
          input.type === "keyDown" &&
          !input.meta &&
          !input.control &&
          !input.alt
            ? ({ Escape: "escape", Enter: "enter", ArrowUp: "up", ArrowDown: "down" } as const)[
                input.key as "Escape" | "Enter" | "ArrowUp" | "ArrowDown"
              ]
            : undefined;
        if (pointKey) {
          event.preventDefault();
          void tab.pointer?.key(pointKey);
          return;
        }
        const shortcut = input.type === "keyDown" && input.meta && !input.control && !input.alt;
        // ⇧⌘C in the page: pointing on or off, as the pointer in the address strip does.
        if (shortcut && input.shift && input.key.toLowerCase() === "c" && !agentKey) {
          event.preventDefault();
          if (tab.pointer) endPointing(tab);
          else void startPointing(tab);
          return;
        }
        const key = shortcut ? input.key.toLowerCase() : "";
        const forwarded = forwardedKeys.has(key) && Boolean(deps.forwardKey);
        // They are typing the address in the pane and the page took the keyboard: what they type is not for the page, and not them using it.
        // (A key the agent's own debugger sent is the agent's: it reaches its page.)
        const typed =
          typing() &&
          (!tab.agent || !isDispatched(tab.agent.dispatched, { kind: "key", event: input }));
        if (forwarded || typed) event.preventDefault();
        if (forwarded) deps.forwardKey?.({ key, shift: input.shift });
        if (typed) deps.keyboard?.give();
        // The app's own shortcuts never reach the page: they are not the person using it.
        else if (!forwarded) {
          if (tab.agent) used(tab.agent, { kind: "key", event: input });
          else if (input.type === "keyDown" && !MODIFIER_KEYS.has(input.key)) tab.used = true;
          if (input.type === "keyDown" && !agentKey && !MODIFIER_KEYS.has(input.key))
            tab.personAt = now();
        }
      },
    );
    // The person clicking in an agent's page counts as using it, as typing does. A press of theirs in the page of the tab on show while
    // they type its address ends the typing, whoever's tab it is: the keyboard is the page's from here (their click gave it), and the pane
    // ends the edit, since a blur while the page has the keyboard no longer does.
    contents.on(
      "before-mouse-event",
      (event: { preventDefault(): void }, mouse: Record<string, unknown>) => {
        const input: PageInput = { kind: "mouse", event: mouse };
        const pointingPress = Boolean(tab.pointer?.paused && PRESSES.has(String(mouse.type)));
        const theirs = !tab.agent || !inputIsOurs(tab.agent, input, pointingPress);
        // They are pointing, and the inspector has let go of the mouse for the agent: a press meant as a pick would press what is under
        // it instead, so it is dropped. Their moves and the wheel still reach the page.
        if (theirs && pointingPress) {
          event.preventDefault();
          return;
        }
        // Counted first: a page that takes the keyboard on its focus is not handed it back after a press the person made in it.
        if (tab.agent) used(tab.agent, input, !theirs);
        else if (mouse.type === "mouseDown") tab.used = true;
        // A press the inspector takes as a pick is not one in the page.
        if (theirs && mouse.type === "mouseDown" && !tab.pointer) tab.personAt = now();
        if (mouse.type !== "mouseDown" || !theirs || !typing()) return;
        viewport.editing = false;
        deps.emit({ type: "pressed", chatId: tab.chatId, tabId: tab.id });
        // The focus event that came before the press may have given the keyboard to the app's page. Not while the app is not the active
        // window: focusing a page makes its window the active one, in front of whatever the person is using.
        if (deps.keyboard?.active?.() ?? true) contents.focus?.();
      },
    );
  }

  /** The view is on screen: a person's one is visible, an agent's one is in the pane. Only a page on screen can be captured. */
  const onScreen = (tab: Tab) => tab.appliedVisible || tab.appliedPlace === "pane";
  /**
   * Renews the still of a page that is on screen, so a dialog never waits for the first real capture (which can take seconds) and a page
   * that is closed to save memory has a recent view to show. `fromEvent` is a page event (a load ended, an in-page navigation): those
   * are spaced out, the timer's are not.
   */
  async function refreshStill(tab: Tab, fromEvent = false) {
    if (!tab.view || !onScreen(tab) || tab.capturing || tab.sizing > 0) return;
    // A page that is held in a dialog is frozen: what was taken of it is still what it looks like, and a capture of it may never answer:
    // each would be let go of after `STILL_CAPTURE_LIMIT_MS`, and `STILL_LET_GO_MAX` of them in a row would end the later refreshes.
    if (tab.dialogs.held() > 0) return;
    if (fromEvent && now() - tab.stillAt < STILL_EVENT_GAP_MS) return;
    if (tab.stillLetGo >= STILL_LET_GO_MAX) return;
    // One at a time, but only for as long as this one may take: a capture that never answers must not end the renewals. `done` is called by
    // the limit and by the capture's end, and only the renewal that is the tab's now ends it (not one of a view or page that has gone).
    const done = () => {
      clearTimeout(timer);
      if (tab.capturing !== timer) return;
      tab.capturing = null;
      tab.stillAt = now();
    };
    const timer = setTimeout(() => {
      tab.stillLetGo++;
      done();
    }, STILL_CAPTURE_LIMIT_MS);
    (timer as { unref?(): void }).unref?.();
    tab.capturing = timer;
    await capture(tab).catch(() => {}); // the last one stays
    done();
  }
  /**
   * While the page is on screen its still is renewed every `stillRefresh`; the timer ends when it is not, and when the view goes. A page
   * that loaded while it was hidden (a reload held behind its last view, a tab loading in the background) had no still taken: its first
   * is taken a moment after it is shown, not at the next tick, or a page read for less than that and closed again would have none.
   */
  function syncStillTimer(tab: Tab) {
    if (onScreen(tab)) {
      if (tab.stillTimer) return;
      tab.stillLetGo = 0; // shown again: a page that never commits is tried afresh
      tab.stillTimer = setInterval(() => void refreshStill(tab), stillRefresh);
      (tab.stillTimer as { unref?(): void }).unref?.();
      if (tab.lastStill === null) {
        tab.stillFirst = setTimeout(() => {
          tab.stillFirst = null;
          if (tab.lastStill === null) void refreshStill(tab);
        }, STILL_FIRST_MS);
        (tab.stillFirst as { unref?(): void }).unref?.();
      }
    } else stopStillTimer(tab);
  }
  function stopStillTimer(tab: Tab) {
    if (tab.stillTimer) clearInterval(tab.stillTimer);
    tab.stillTimer = null;
    if (tab.stillFirst) clearTimeout(tab.stillFirst);
    tab.stillFirst = null;
  }
  async function capture(tab: Tab): Promise<string | null> {
    const view = tab.view;
    if (!view || view.webContents.isDestroyed()) return null;
    const generation = tab.generation;
    const sizeGen = tab.sizeGen;
    const asked = ++tab.stillAsked;
    // A capture that settles, whatever it says, shows the view is not hung.
    const image = await view.webContents.capturePage().finally(() => {
      if (tab.view === view) tab.stillLetGo = 0;
    });
    // A page that was replaced while this was being taken is not the page on screen: it is dropped, not kept for the next dialog.
    // Nor is one taken between two layouts of an agent's page (the pane was resized while it was taken, or the page has not caught up with
    // the view): part of it would be white, and it is not how the page looks.
    if (
      image.isEmpty() ||
      generation !== tab.generation ||
      sizeGen !== tab.sizeGen ||
      tab.sizing > 0 ||
      tab.view !== view ||
      view.webContents.isDestroyed()
    )
      return null;
    const data = `data:image/jpeg;base64,${Buffer.from(image.toJPEG(80)).toString("base64")}`;
    // Kept as the page's last view only once the view has committed a page, and of that page's address (`getURL()` says the address being
    // loaded as soon as it is asked for, whatever is on screen): what is on screen before then is not a page the tab could be closed at.
    // Not the last view if a later capture was kept while this one was being taken: this one is the older.
    if (tab.pageUrl && asked > tab.stillKept) {
      tab.lastStill = { image: data, url: tab.pageUrl };
      tab.stillKept = asked;
    }
    return data;
  }

  /** Loads an address in the tab and returns the load, which rejects as Electron's loadURL does. The tab's view must be allowed (see `makeRoom`). */
  function loadIn(tab: Tab, url: string): Promise<void> {
    tab.blocked = null;
    tab.failure = null;
    // A local page and a web page never share a view: each is in its own session. A tab going from one to the other gets a new view, as
    // after a page closed to save memory (its Back and Forward start over), and an agent in it is told its view is gone.
    const kind: Tab["viewKind"] = local?.isPage(url) ? "local" : "web";
    if (hasView(tab) && tab.viewKind !== kind) {
      stopDialogs(tab);
      if (tab.agent) dropAgentView(tab, "evicted");
      else destroyView(tab);
    }
    if (tab.crashed) tab.crashed = { url };
    // The page closed to save memory, loaded again, is the same page: its still stays good until the new one commits. Any other address
    // is another page, and the still of the old one must never be shown for it.
    // (No bump of `generation` is needed for it: a capture of the old page was taken on the old view, which `capture` refuses once the tab
    // has another.)
    const was = tab.evicted ?? tab.reviving;
    if (was && was.url !== url) tab.lastStill = null;
    tab.reviving = was && was.url === url ? was : null;
    tab.evicted = null;
    const view = ensureView(tab, kind);
    const loading =
      kind === "local" && local
        ? local.ready().then(() => view.webContents.loadURL(url))
        : loadAsDevice(tab, view, url);
    publish(tab);
    return loading;
  }

  /** Why an address is not one to load, or null. */
  const refusedUrl = (url: unknown) =>
    disposed
      ? "closed"
      : typeof url !== "string" || !isWebUrl(url)
        ? "not-web"
        : hasCredentials(url)
          ? "credentials"
          : null;
  /** Starts loading a web address (no credentials in it) in a tab. */
  function begin(
    tab: Tab,
    url: unknown,
  ): { ok: true; loading: Promise<void> } | { ok: false; reason: string } {
    const reason = refusedUrl(url);
    if (reason) return { ok: false, reason };
    if (!roomFor(tab)) return { ok: false, reason: "busy" };
    return { ok: true, loading: loadIn(tab, new URL(url as string).href) };
  }

  /* ---------- The sweep ---------- */

  function armSweep() {
    if (sweepTimer || disposed) return;
    sweepTimer = setInterval(sweep, sweepMs);
    (sweepTimer as { unref?(): void }).unref?.();
  }
  function stopSweep() {
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = null;
  }
  const hasView = (tab: Tab) => Boolean(tab.view && !tab.view.webContents.isDestroyed());
  /** Which of the tab and the agent behind it was used last, for choosing what to give up: the lowest is the oldest. */
  const lastUsed = (tab: Tab) => Math.max(tab.lastShown, tab.agent?.active ?? 0);
  /**
   * What the sweep gives up: a person's view that has been hidden for `hiddenIdle`; views over the cap after a temporary overshoot; and,
   * while the web views hold more than `memoryLimitBytes`, the one used longest ago, one a sweep (what a closed view frees is not
   * counted yet). An agent's tab is not closed for being hidden: it has its own idle time. Nothing protected goes (see `isProtected`).
   */
  function sweep() {
    if (disposed) return;
    reapDestroyed();
    const at = now();
    for (const tab of Array.from(tabs.values()))
      if (
        !tab.agent?.placed &&
        hasView(tab) &&
        tab.hiddenSince !== null &&
        at - tab.hiddenSince >= hiddenIdle &&
        !isProtected(tab)
      )
        evictView(tab);
    trimToCap(0);
    if (deps.memoryBytes && deps.memoryLimitBytes !== undefined) {
      const live = Array.from(tabs.values()).filter(hasView);
      const ids = live.flatMap((tab) => {
        const id = tab.view?.webContents.getOSProcessId?.();
        return typeof id === "number" ? [id] : [];
      });
      let held = 0;
      try {
        held = ids.length > 0 ? deps.memoryBytes(ids) : 0;
      } catch (error) {
        console.error("browser: could not read the web views' memory:", error);
      }
      if (held > deps.memoryLimitBytes) {
        const victim = live
          .filter((tab) => !isProtected(tab))
          .sort((a, b) => lastUsed(a) - lastUsed(b))[0];
        if (victim) evictView(victim);
      }
    }
    if (!Array.from(tabs.values()).some(hasView)) stopSweep();
  }

  function setViewport(next: {
    chatId: string | null;
    /** The tab the pane shows, when it has one. */
    tabId?: unknown;
    rect: unknown;
    radius?: unknown;
    background?: unknown;
    /** What the container sits on and its hairline: plain #rrggbb colours, put in the corners' page, so nothing else gets through. */
    ground?: unknown;
    hairline?: unknown;
    editing?: unknown;
    visible: boolean;
    still: boolean;
    /** What covers the page area; anything but one of the four values (an older renderer sends none) is "none". */
    cover?: unknown;
  }) {
    const rect = validRect(next.rect);
    const was = viewport.visible && viewport.tabId !== null ? tabs.get(viewport.tabId) : undefined;
    viewport = {
      chatId: next.chatId,
      tabId: isTabId(next.tabId) ? next.tabId : null,
      rect,
      radius: clampRadius(next.radius),
      visible: next.visible && rect !== null,
      still: next.still,
      cover: COVERS.includes(next.cover as Cover) ? (next.cover as Cover) : "none",
      editing: next.editing === true,
      background: plainColour(next.background) ?? viewport.background,
      ground: plainColour(next.ground) ?? viewport.ground,
      hairline: plainColour(next.hairline) ?? viewport.hairline,
    };
    for (const tab of Array.from(tabs.values())) reconcile(tab);
    // An agent's tab that leaves the pane is idle from then, not from its last call: the person was reading it (view or no view).
    if (was?.agent && !isShown(was)) armIdle(was.agent);
    layout();
  }

  /**
   * These chats work no more: the agents leave the tabs they have, and a tab one of them opened that the person has not used and no other
   * agent has closes.
   */
  function releaseChats(chatIds: readonly string[]) {
    if (disposed) return;
    for (const chatId of chatIds) {
      closedByUser.delete(chatId);
      for (const tab of Array.from(tabs.values())) {
        const seated = tab.agent?.chatId === chatId;
        if (tab.openedBy === chatId && !tab.used && (seated || !tab.agent))
          closeTab(tab, "released");
        else if (seated && tab.agent) endSeat(tab.agent, "released");
      }
      own.delete(chatId);
      made.delete(chatId);
      takenFrom.delete(chatId);
      roots.delete(chatId);
    }
  }

  /** The chat whose set a chat's agent works in, found once: a lookup that fails makes no tab. */
  function rootOf(chatId: string): string {
    const known = roots.get(chatId);
    if (known !== undefined) return known;
    const root = deps.rootChatId?.(chatId) ?? chatId;
    roots.set(chatId, root);
    return root;
  }
  /** What a chat is called, quoted for a sentence an agent reads: a title can come from a page. */
  const namedChat = (chatId: string) => {
    let title: string | undefined;
    try {
      title = deps.chatTitle?.(chatId);
    } catch {}
    return title ? ` (${quoteBrowserText(title, NAME_CHARS)})` : "";
  };
  const noTab = (id: string): BrowserResult => ({
    outcome: `there is no tab ${id} (it was closed, or never opened); use tabs to list the open ones`,
    isError: true,
  });
  /**
   * The tab a call of an agent's acts on: the one it names, else its own (the one it used last). An `open` with no tab never takes over a page
   * the person opened: it goes to its own tab if an agent opened that, else to the one this agent opened, else to a new one.
   */
  function tabFor(chatId: string, action: string, named: unknown): Tab | BrowserResult {
    const root = rootOf(chatId);
    if (named !== undefined) {
      const tab = isTabId(named) ? tabs.get(named) : undefined;
      return tab && tab.chatId === root ? tab : noTab(String(named).slice(0, 12));
    }
    const last = own.get(chatId);
    const mine = last === undefined ? undefined : tabs.get(last);
    // A tab showing a file on this Mac is never the agent's page: its `open` goes to a tab of its own instead, a new one if need be.
    if (mine && (action !== "open" || (mine.openedBy !== null && !isLocalTab(mine)))) return mine;
    if (action !== "open")
      return {
        outcome: "no tab of yours is open; use open, or tabs to list the open ones",
        isError: true,
      };
    const opened = made.get(chatId);
    const before = opened === undefined ? undefined : tabs.get(opened);
    if (before && !isLocalTab(before)) return before;
    if (setOf(root).length >= MAX_TABS)
      return {
        outcome: `${MAX_TABS} tabs are open; use one of them (tabs lists them), or ask the user to close one`,
        isError: true,
      };
    const tab = makeTab(root, chatId);
    made.set(chatId, tab.id);
    return tab;
  }
  /** Gives the agent chat the tab, unless another agent's call is running in it. */
  function seat(tab: Tab, chatId: string): Agent | BrowserResult {
    const had = tab.agent;
    if (had?.chatId === chatId) return had;
    if (had) {
      if (had.calls > 0)
        return {
          outcome: `tab ${tab.id} is in use by another agent${namedChat(had.chatId)} now; use another tab, or try again later`,
          isError: true,
        };
    }
    // The agent that had it hears of it at its next call there, and so does every other whose own tab this is, though it left it.
    const others = new Set(Array.from(own.keys()).filter((chat) => own.get(chat) === tab.id));
    if (had) others.add(had.chatId);
    others.delete(chatId);
    for (const other of others) {
      let taken = takenFrom.get(other);
      if (!taken) takenFrom.set(other, (taken = new Set()));
      taken.add(tab.id);
    }
    // Handed over with its place, its view where it is: between the two it is never an ordinary view, to be moved or given up.
    const placed = had?.placed ?? false;
    if (had) endSeat(had, "released", true);
    // A page whose process is gone answers no debugger: its view goes, and its address is loaded again by the call that wants the page.
    if (tab.crashed) {
      const { url } = tab.crashed;
      destroyView(tab);
      tab.failure = null;
      tab.evicted = isPageUrl(url) ? { url, title: tab.title } : null;
    }
    const agent = makeAgent(tab, chatId);
    agent.placed = placed && hasView(tab);
    return agent;
  }
  /**
   * Room for the page of a tab to load for the person. A tab of theirs that an agent has with no page waits for no agent's place: the agent
   * leaves it.
   */
  function roomFor(tab: Tab): boolean {
    if (!tab.agent || hasView(tab) || makeRoom(tab)) return true;
    if (tab.openedBy !== null) return false;
    endSeat(tab.agent, "released");
    return true;
  }
  const isResult = (value: Tab | Agent | BrowserResult): value is BrowserResult =>
    "outcome" in value;
  /** The header's words for a tab: which it is, whether the pane shows it, and how many the set has. */
  const tabLine = (tab: Tab) =>
    `${tab.id}${isShown(tab) ? " · on show" : ""} · ${setOf(tab.chatId).length} open`;
  /** The set of the agent's chat, as `tabs` lists it. Page words and addresses are cleaned: they are the page's. */
  function listTabs(chatId: string): BrowserResult {
    const set = setOf(rootOf(chatId));
    const rows = set.map((tab) => {
      const state = snapshot(tab);
      const agent = tab.agent;
      const at = agent && agent.chatId !== chatId && agentFields(tab)?.agent?.busy;
      return [
        tab.id,
        state.url ? cleanBrowserUrl(state.url, ROW_URL_CHARS) : "empty",
        ...(state.title ? [quoteBrowserText(state.title, NAME_CHARS)] : []),
        ...(own.get(chatId) === tab.id ? ["yours"] : []),
        ...(isShown(tab) ? ["on show"] : []),
        ...(at ? [`another agent${namedChat(agent.chatId)} is working in it`] : []),
      ].join(" · ");
    });
    return {
      outcome: rows.length ? `${rows.length} open` : "no tab is open; use open",
      ...(rows.length ? { body: rows.join("\n") } : {}),
    };
  }

  /** The tools' side: the browser an agent's call acts on. Calls on one tab are counted, so the tab is not given up or closed while one is in flight. */
  function agentApi(
    chatId: string,
    signal: AbortSignal,
    sendGate?: SendGate,
    validateSendApproval?: SendApprovalCheck,
  ): BrowserApi {
    const track = (
      action: string,
      request: { tab?: string } & Record<string, unknown>,
      run: (api: DriverApi, tab: Tab) => BrowserResult | Promise<BrowserResult>,
    ): Promise<BrowserResult> => {
      if (disposed) return Promise.reject(new Error(TAB_CLOSED));
      // A call that was stopped before it began is given no tab, takes none from another agent, and is told nothing.
      if (signal.aborted)
        return Promise.reject(
          signal.reason ?? new DOMException("The call was stopped.", "AbortError"),
        );
      // The person closed this chat's own tab and nothing has told the agent: this call does, before it makes a tab (so a call that is not
      // `open` and names no other tab leaves nothing behind). `open` is the agent starting over, and a tab it names is another: those go on,
      // and the result carries the sentence as one more line, so it is told exactly once whichever call comes next.
      const owed = closedByUser.delete(chatId);
      if (owed && action !== "open" && request.tab === undefined)
        return Promise.resolve({ outcome: CLOSED_BY_USER, isError: true });
      let tab: Tab;
      let agent: Agent;
      const refuse = (result: BrowserResult) =>
        Promise.resolve(owed ? withClosedNote(result) : result);
      try {
        const found = tabFor(chatId, action, request.tab);
        if (isResult(found)) return refuse(found);
        // The person is answering what the page asked: the page is frozen until they do, and nothing sent to it would be answered.
        if (found.dialogs.held() > 0)
          return refuse({ outcome: ASKING, isError: true, tab: tabLine(found) });
        const given = seat(found, chatId);
        if (isResult(given)) return refuse({ ...given, tab: tabLine(found) });
        tab = found;
        agent = given;
      } catch (error) {
        if (owed) closedByUser.add(chatId);
        return Promise.reject(error);
      }
      own.set(chatId, tab.id);
      const taken = takenFrom.get(chatId)?.delete(tab.id) === true;
      // What can throw (the words for the strip, asking the app's keyboard) is done before the call is counted: a call that fails here
      // leaves the tab as it was, and not as one with a call in flight that never ends (which is never idle and never given up).
      let call: { action: string };
      let held = false;
      try {
        call = { action: actionText(action, request, agent.driver.nameOf) };
        if (agent.running.length === 0) held = Boolean(deps.keyboard?.held());
      } catch (error) {
        return Promise.reject(error);
      }
      agent.calls++;
      calling.set(chatId, (calling.get(chatId) ?? 0) + 1);
      if (agent.idle) clearTimeout(agent.idle);
      agent.idle = null;
      agent.active = ++seen;
      if (agent.running.length === 0) {
        agent.held = held;
        agent.input = false;
      }
      agent.running.push(call);
      // The one event that says the agent works again also says the stop is over.
      agent.stopped = false;
      // This turn uses the tab, so the chat working counts for it until the turn is over.
      agent.turnUsed = true;
      // A call that is stopped while its tab waits for a place ends the wait (the signal also fires when a call is over, with nothing waiting).
      const stopped = () => cancelStart(agent);
      signal.addEventListener("abort", stopped, { once: true });
      // Said inside the call, so that a failure to say it ends the call as any failure does, and the count below is given back.
      return Promise.resolve()
        .then(() => {
          syncAgent(tab);
          // The engine's send gate, for this tab: the driver asks it before an action that would send.
          return run(
            agent.driver.forCall(
              signal,
              (request) =>
                sendGate ? sendGate({ tab: tab.id, ...request }) : { held: NO_SEND_GATE },
              (request) => validateSendApproval?.({ tab: tab.id, ...request }) ?? false,
            ),
            tab,
          );
        })
        .then(
          (result) => {
            if (toldClosed(result)) closedByUser.delete(chatId);
            const told = taken ? withNote(result, TAKEN_NOTE) : result;
            const named =
              tabs.get(tab.id) === tab && told && typeof told === "object"
                ? { ...told, tab: tabLine(tab) }
                : told;
            return owed ? withClosedNote(named) : named;
          },
          (error: unknown) => {
            if (String((error as Error | undefined)?.message ?? error) === CLOSED_BY_USER)
              closedByUser.delete(chatId);
            // An `open` that fails with its own error did not tell: the agent's next call does.
            else if (owed) closedByUser.add(chatId);
            throw error;
          },
        )
        .finally(() => {
          signal.removeEventListener("abort", stopped);
          agent.calls--;
          // A call that acts may have set a page script off: a chooser is not the person's for as long as that click's activation lasts.
          if (action !== "read" && action !== "screenshot") agent.chooser?.agent();
          const left = (calling.get(chatId) ?? 1) - 1;
          if (left > 0) calling.set(chatId, left);
          else calling.delete(chatId);
          agent.running.splice(agent.running.indexOf(call), 1);
          agent.active = ++seen;
          armIdle(agent);
          // A tab nothing is calling may be given up for one that waits.
          wakeSlots();
          syncAgent(tab);
        });
    };
    return {
      open: (request) => track("open", request, (api) => api.open(request)),
      read: (request) => track("read", request, (api) => api.read(request)),
      click: (request) => track("click", request, (api) => api.click(request)),
      type: (request) => track("type", request, (api) => api.type(request)),
      fill: (request) => track("fill", request, (api) => api.fill(request)),
      upload: (request) => track("upload", request, (api) => api.upload(request)),
      press: (request) => track("press", request, (api) => api.press(request)),
      back: (request = {}) => track("back", request, (api) => api.back()),
      resize: (request) => track("resize", request, (api) => api.resize(request)),
      screenshot: (request = {}) =>
        track("screenshot", request, async (api, tab) => {
          // A picture of the whole page lays it out anew for a moment, which the person would see in the tab they are looking at.
          const full = request.full === true && !isShown(tab);
          const result = await api.screenshot({ full });
          return request.full === true && !full && result.isError !== true
            ? withNote(result, SHOWN_NOTE)
            : result;
        }),
      // Which tabs there are: no page is read and no tab is the agent's for it.
      tabs: () => {
        if (disposed) return Promise.reject(new Error(TAB_CLOSED));
        const owed = !signal.aborted && closedByUser.delete(chatId);
        const listed = listTabs(chatId);
        return owed ? withClosedNote(listed) : listed;
      },
    };
  }

  /** A tab of this chat's set, as the pane names it; a tab that is gone, or another chat's, is none. */
  const tabIn = (chatId: string, tabId: unknown): Tab | undefined => {
    const tab = isTabId(tabId) ? tabs.get(tabId) : undefined;
    return tab?.chatId === chatId ? tab : undefined;
  };
  const shownTab = (): Tab | undefined =>
    viewport.visible && viewport.chatId !== null
      ? tabIn(viewport.chatId, viewport.tabId)
      : undefined;
  const isEmpty = (tab: Tab) => {
    const state = snapshot(tab);
    return state.page === "empty" && !state.url;
  };
  /** The empty tab the pane shows in this chat, if it does: what a new tab, or a link, uses instead of another. */
  const emptyShown = (chatId: string) => {
    const tab = shownTab();
    return tab && tab.chatId === chatId && !tab.agent && isEmpty(tab) ? tab : undefined;
  };

  const api = {
    /**
     * A link from the chat: web addresses only, exactly as given, and none with a user name or password in it. A tab that is at the address
     * already is the one; else the empty tab on show, else a new one. A full set (`full`) uses the tab on show, else its last.
     */
    openUrl(
      chatId: string,
      url: unknown,
    ): { ok: boolean; reason?: string; tabId?: string; full?: true } {
      const reason = refusedUrl(url);
      if (reason) return { ok: false, reason };
      const href = new URL(url as string).href;
      const set = setOf(chatId);
      const there = set.find((tab) => tab.listed && snapshot(tab).url === href);
      if (there) {
        personUsed(there);
        // One whose page failed, or was given up, loads it again.
        const { page } = snapshot(there);
        if (page !== "page" && page !== "loading") this.load(there.id, href, true);
        return { ok: true, tabId: there.id };
      }
      const empty = emptyShown(chatId);
      const full = !empty && set.length >= MAX_TABS;
      const shown = shownTab();
      const tab = full
        ? shown?.chatId === chatId
          ? shown
          : (set.at(-1) as Tab)
        : (empty ?? makeTab(chatId, null));
      const started = this.load(tab.id, href, true);
      if (!started.ok) return { ok: false, reason: started.reason, tabId: tab.id };
      return { ok: true, tabId: tab.id, ...(full ? { full } : {}) };
    },

    /** Starts loading an address in a tab. `link`: the pane opens separately from this call, so a dialog of this first page may arrive before it shows the tab (see `pageDialog`). */
    load(tabId: string, url: unknown, link = false): { ok: boolean; reason?: string } {
      const tab = tabs.get(tabId);
      if (!tab) return { ok: false, reason: "closed" };
      if (link) personActs(tab, { kind: "navigated", url: String(url) });
      const started = begin(tab, url);
      if (!started.ok) return { ok: false, reason: started.reason };
      // A load that fails or is replaced reports itself through the view's events; the promise only has to not throw.
      started.loading.catch(() => {});
      if (link) tab.chatLink = { committed: false };
      return { ok: true };
    },

    /** An empty tab for the person ("+", New Tab): the empty one on show, else a new one while the set has room. */
    newTab(chatId: string): { ok: true; tabId: string } | { ok: false; reason: "full" | "closed" } {
      if (disposed) return { ok: false, reason: "closed" };
      const empty = emptyShown(chatId);
      if (!empty && setOf(chatId).length >= MAX_TABS) return { ok: false, reason: "full" };
      const tab = empty ?? makeTab(chatId, null);
      if (!empty) publish(tab);
      return { ok: true, tabId: tab.id };
    },

    /**
     * What was typed in the address field. A refused address becomes the pane's "Blocked" page and the page behind it stays for Go Back.
     * With no tab (the pane has none) one is made for it. A tab that closed as the person pressed Return is not made again.
     */
    go(
      chatId: string,
      text: unknown,
      tabId: string | null,
    ): { ok: boolean; reason?: string; scheme?: string; tabId?: string } {
      if (disposed) return { ok: false, reason: "closed" };
      const given = tabId === null ? undefined : tabIn(chatId, tabId);
      if (tabId !== null && !given) return { ok: false, reason: "closed" };
      // A file on this Mac the person typed (browser-local.ts): an HTML file is its page, any other file address is the Blocked page.
      const file =
        local && typeof text === "string" && text.length <= maxAddressLength
          ? local.open(text)
          : null;
      const typed: AddressResult = !file
        ? normalizeAddress(text)
        : "page" in file
          ? { ok: true, url: file.page }
          : { ok: false, kind: "blocked", scheme: "file:" };
      // Words that are no address are searched for (the first row of the pane's list says so). Not too long, and no control characters.
      const result: AddressResult =
        !typed.ok &&
        typed.kind === "invalid" &&
        typeof text === "string" &&
        isSearchText(text) &&
        text.length <= maxAddressLength &&
        !/\p{Cc}/u.test(text)
          ? { ok: true, url: searchUrl(text) }
          : typed;
      if (!result.ok && result.kind !== "blocked")
        return { ok: false, reason: result.kind, scheme: result.scheme };
      if (!given && setOf(chatId).length >= MAX_TABS) return { ok: false, reason: "full" };
      const tab = given ?? makeTab(chatId, null);
      if (!result.ok) {
        tab.blocked = { text: String(text).trim(), scheme: result.scheme ?? "" };
        notify(tab, "blocked", blockedText);
        publish(tab);
        return { ok: false, reason: result.kind, scheme: result.scheme, tabId: tab.id };
      }
      // An address typed is use, though there may be no room to load it.
      personUsed(tab);
      if (!roomFor(tab)) return { ok: false, reason: "busy", tabId: tab.id };
      personActs(tab, { kind: "navigated", url: result.url });
      // The pane shows a tab made for the address after this answers: a dialog of its first page waits for it, as a link's does.
      if (!given && viewport.visible && viewport.chatId === chatId && viewport.tabId === null)
        tab.chatLink = { committed: false };
      loadIn(tab, result.url).catch(() => {});
      return { ok: true, tabId: tab.id };
    },

    back(chatId: string, tabId: string) {
      const tab = tabIn(chatId, tabId);
      if (!tab) return;
      if (tab.blocked || tab.failure) {
        this.dismiss(chatId, tabId);
        return;
      }
      if (tab.view && hasEarlierPage(tab.view.webContents.navigationHistory)) {
        personActs(tab, {
          kind: "navigated",
          url: entryUrl(tab.view.webContents.navigationHistory, -1),
        });
        tab.view.webContents.navigationHistory.goBack();
      }
    },
    forward(chatId: string, tabId: string) {
      const tab = tabIn(chatId, tabId);
      if (tab?.view?.webContents.navigationHistory.canGoForward()) {
        personActs(tab, {
          kind: "navigated",
          url: entryUrl(tab.view.webContents.navigationHistory, 1),
        });
        tab.view.webContents.navigationHistory.goForward();
      }
    },
    /** "busy" when the page of a tab an agent has that gave it up cannot come back now: every place is held by a chat that works. */
    reload(chatId: string, tabId: string): "busy" | undefined {
      const tab = tabIn(chatId, tabId);
      const contents = tab?.view?.webContents;
      if (tab?.evicted && !contents) {
        personUsed(tab);
        if (!roomFor(tab)) return "busy";
        loadIn(tab, tab.evicted.url).catch(() => {});
        return;
      }
      if (!tab || !contents) return;
      personActs(tab, { kind: "reloaded" });
      if (tab.failure) {
        const url = tab.failure.url;
        tab.failure = null;
        void contents.loadURL(url).catch(() => {});
        publish(tab);
        return;
      }
      tab.blocked = null;
      contents.reload();
    },
    stop(chatId: string, tabId: string) {
      const tab = tabIn(chatId, tabId);
      const contents = tab?.view?.webContents;
      if (!tab || !contents) return;
      // Stop on the reload of a page that was closed to save memory, before its document is ready, puts it back as it was, still included,
      // not as a blank page. It does so whatever `isLoading()` says: a load that has only just been asked for may not say it yet, and one
      // that failed says it no more. Once the document is ready `reviving` is gone, and Stop stops the load and keeps what has loaded.
      if (tab.reviving) {
        backToEvicted(tab, tab.reviving);
        return;
      }
      contents.stop();
    },

    /** Go Back from a blocked or failed page: the page before it, or an empty tab when there is none. */
    dismiss(chatId: string, tabId: string) {
      const tab = tabIn(chatId, tabId);
      if (!tab) return;
      const hadFailure = Boolean(tab.failure);
      const contents = tab.view?.webContents;
      tab.blocked = null;
      tab.failure = null;
      if (contents && hadFailure) {
        if (hasEarlierPage(contents.navigationHistory)) {
          const url = entryUrl(contents.navigationHistory, -1);
          if (tab.crashed) tab.crashed = { url };
          personActs(tab, { kind: "navigated", url });
          contents.navigationHistory.goBack();
        }
        // The view of a tab an agent has goes the way its other views go (the driver is told first, so it detaches from a page that is still
        // there); the tab stays, and the agent's next `open` makes a new view.
        else if (tab.agent) dropAgentView(tab, "closed");
        else destroyView(tab);
      }
      publish(tab);
    },

    /** The person's close of a tab (the pane's ×), or of all of a chat's (the chat is deleted). The idle timer closes with "closed", which keeps its own words. */
    close(chatId: string, tabId?: string) {
      if (tabId === undefined) {
        for (const tab of setOf(chatId)) closeTab(tab, "released");
        numbers.delete(chatId);
        return;
      }
      const tab = tabIn(chatId, tabId);
      if (tab) closeTab(tab, "closed-by-user");
    },

    state(chatId: string, tabId: string): TabState | null {
      const tab = tabIn(chatId, tabId);
      return tab ? snapshot(tab) : null;
    },
    /** Every tab that is open (a window that was reloaded asks for them), as the state events describe them. */
    tabs(): TabState[] {
      return Array.from(tabs.values())
        .filter((tab) => tab.listed)
        .map(snapshot);
    },

    /**
     * A page raised an alert or a confirm (the view host's `onPageDialog`). The page is frozen until it is answered, so
     * it always is, once: quietly at once (an agent's call is running in the tab or its input is on its way, a tab the manager does not know,
     * a tab the person is not looking at, one with an app modal over its page), or when the person answers JAI's card (`answerDialog`), or when the page goes away. A link from the chat
     * that has just opened the tab, with the window on screen and no app modal open, holds the dialog for up to a second for the pane to
     * open on it; after that, or if the pane shows another tab, the dialog is answered quietly.
     */
    pageDialog(contents: unknown, dialog: RawDialog, answer: Reply) {
      const tab = tabOf(contents);
      if (!tab || disposed || (tab.agent && agentActs(tab.agent)))
        return answerQuietly(answer, dialog.type);
      askCard(tab, dialog, answer);
    },
    /** The person's answer to the card the pane shows (`jai:browser-dialog`). Once the last of a tab's dialogs is answered, the keyboard goes back to its page. */
    answerDialog(
      chatId: string,
      tabId: string,
      id: string,
      accept: boolean,
      stopMore: boolean,
      choice?: number,
    ): boolean {
      const tab = tabIn(chatId, tabId);
      if (!tab || !tab.dialogs.answer(id, accept, stopMore, choice)) return false;
      personUsed(tab);
      if (tab.dialogs.held() === 0) {
        const page = tab.view?.webContents;
        if (tab.pageHadKeys && page?.focus && page.isFocused && !page.isDestroyed())
          deps.keyboard?.giveToPage?.({
            isDestroyed: () => page.isDestroyed(),
            isFocused: () => page.isFocused?.() ?? false,
            focus: () => page.focus?.(),
          });
        tab.pageHadKeys = false;
      }
      return true;
    },
    /** Continue to the site of a page whose certificate isn't valid: that certificate is accepted for its host until JAI quits, and the page loads. */
    proceed(chatId: string, tabId: string): void {
      const tab = tabIn(chatId, tabId);
      const contents = tab?.view?.webContents;
      if (!tab || !contents || tab.failure?.kind !== "certificate" || !tab.certError) return;
      if (tab.agent && !tab.agent.stopped) return;
      acceptedCertificates.add(`${tab.certError.host}|${tab.certError.fingerprint}`);
      acceptedHosts.add(tab.certError.host);
      watchRequests();
      personActs(tab, { kind: "reloaded" });
      const url = tab.failure.url;
      tab.failure = null;
      tab.certError = null;
      void contents.loadURL(url).catch(() => {});
      publish(tab);
    },
    /** Open It on a pop-up the page tried to open on its own: it opens as a new tab, on show, with no link to the page. */
    popup(chatId: string, tabId: string): void {
      const tab = tabIn(chatId, tabId);
      const url = tab?.heldPopup;
      if (!tab || !url) return;
      tab.heldPopup = null;
      const opened = api.go(chatId, url, null);
      if (opened.tabId) deps.emit({ type: "show", chatId, tabId: opened.tabId });
    },
    /**
     * Turns pointing at an element on or off in a person's tab (the pointer in the address strip, ⇧⌘C). Off always works; on is refused
     * with the reason while there is no page or it loads. An agent working in the tab does not stop it (`sharedDebugger`).
     */
    async point(
      chatId: string,
      tabId: string,
      on: boolean,
    ): Promise<{ ok: boolean; reason?: string }> {
      const tab = tabIn(chatId, tabId);
      if (!tab) return { ok: false, reason: "closed" };
      if (!on) {
        endPointing(tab);
        return { ok: true };
      }
      if (tab.pointer) return { ok: true };
      return startPointing(tab);
    },

    /** A key the person pressed in the pane while pointing: ↑ ↓ move to the parent or child, Return picks, Escape ends. */
    pointKey(chatId: string, tabId: string, key: "up" | "down" | "enter" | "escape"): void {
      const tab = tabIn(chatId, tabId);
      if (tab?.pointer) void tab.pointer.key(key);
    },

    /**
     * The pane's own quiet answer to a card it could not draw (`jai:browser-dialog-quiet`: an app modal is open over the page): the page is
     * answered as a hidden tab's is. It is not the person's answer, so the keyboard is never moved and the dialog does not count toward
     * "Don't allow more dialogs from this page" (plan §3.3, "After a quiet answer ... the keyboard is never moved").
     */
    answerDialogQuietly(chatId: string, tabId: string, id: string): boolean {
      const tab = tabIn(chatId, tabId);
      if (!tab || !tab.dialogs.answerQuietly(id)) return false;
      if (tab.dialogs.held() === 0) tab.pageHadKeys = false;
      return true;
    },
    /** The main window was minimized, restored, hidden or shown: a person's tab in a window that is not on screen is hidden. */
    windowChanged() {
      if (disposed) return;
      for (const tab of Array.from(tabs.values())) reconcile(tab);
    },

    /** Where the pane's page rectangle is, in the window's coordinates, and whether a view may be shown there. */
    setViewport,
    /** The main window's page was reloaded or crashed: no pane is left to say where a view goes, so none stays up. */
    hideViews() {
      setViewport({ chatId: null, rect: null, visible: false, still: false });
    },
    shown(): TabState | null {
      const tab = shownTab();
      return tab ? snapshot(tab) : null;
    },
    paneVisible: () => viewport.visible,
    /**
     * A cover over a corner of the page took the keyboard (a click there, or a key that reached it). It goes back to whoever had it: the page
     * on show if it had it (as after a press in the page), unless the address is being typed (the field has it), JAI's card asks for the
     * page (the card has it) or the app is not the active window (focusing a page would bring its window in front); otherwise to the app's
     * own page.
     */
    cornerFocused() {
      const tab = shownTab();
      const contents = tab?.view?.webContents;
      // The card over the page has the keyboard (the covers are up for a moment more, until the still stands in): it is not the page's.
      const asking = tab ? tab.dialogs.held() > tab.dialogs.waiting() : false;
      const had =
        !asking &&
        tab &&
        contents &&
        !contents.isDestroyed() &&
        (tab.pageFocused || now() - tab.pageBlurredAt < CORNER_KEY_MS);
      if (had && !viewport.editing && (deps.keyboard?.active?.() ?? true)) contents.focus?.();
      else deps.keyboard?.give();
    },

    /** Sets the device a tab is drawn as, or `null` for the pane's own size. False for a tab or a device that is not one. */
    setDevice(chatId: string, tabId: string, choice: unknown): boolean {
      const tab = tabIn(chatId, tabId);
      const device = choice === null ? null : parseDevice(choice);
      if (!tab || disposed || (choice !== null && !device)) return false;
      tab.device = device;
      // The person's choice is over an agent's.
      delete tab.agentDevice;
      // A still being taken now is of the size before: it is dropped.
      tab.sizeGen++;
      say(tab);
      layout();
      return true;
    },

    /** The device a tab is drawn as now; `undefined` for a tab that is not there. */
    device(chatId: string, tabId: string): DeviceChoice | null | undefined {
      const tab = tabIn(chatId, tabId);
      return tab ? deviceOf(tab) : undefined;
    },
    /** A row of the Device Size menu (`deviceMenu`). Custom starts from the size the tab has now, for its bar's fields. */
    pickDevice(chatId: string, tabId: string, name: string): boolean {
      const tab = tabIn(chatId, tabId);
      if (!tab) return false;
      if (name === "pane") return this.setDevice(chatId, tabId, null);
      if (name !== "custom") return this.setDevice(chatId, tabId, { id: name });
      const now = deviceOf(tab);
      const size = clampViewport(
        now ? deviceShape(now) : (tab.size ?? lastPane ?? DEFAULT_VIEWPORT),
      );
      return this.setDevice(chatId, tabId, { width: size.width, height: size.height });
    },
    /** The same for the tab on show, from the menu bar. */
    pickShownDevice(name: string): boolean {
      const tab = shownTab();
      return tab ? this.pickDevice(tab.chatId, tab.id, name) : false;
    },

    /** An image of the page for the DOM to show while an overlay hides the view. Never waits longer than the timeout; falls back to the last one. */
    async still(chatId: string, tabId: string): Promise<string | null> {
      const tab = tabIn(chatId, tabId);
      if (!tab) return null;
      // A page closed to save memory has no view to capture, and one that is loading again has a view that is hidden and has nothing of the
      // page yet: the last view of the page is what the pane shows, however often and whenever it asks (it asks again each time the pane is
      // opened, or the chat comes back, while the page is closed or loading). It is given only if it was taken of the page the tab is closed
      // at: the person may have typed another address that never loaded, and the tab closed there.
      const closed = tab.evicted ?? tab.reviving;
      if (closed)
        return tab.lastStill && tab.lastStill.url === closed.url ? tab.lastStill.image : null;
      if (!tab.view || tab.view.webContents.isDestroyed()) return null;
      const fresh = capture(tab).catch(() => null);
      const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), stillTimeout));
      return (await Promise.race([fresh, timeout])) ?? tab.lastStill?.image ?? null;
    },

    /** A tab's address, for Copy Address and Open With. */
    address(chatId: string, tabId: string | null): string | null {
      const tab = tabIn(chatId, tabId);
      const url = tab ? snapshot(tab).url : "";
      return isWebUrl(url) ? url : null;
    },

    isBrowserContents(contents: unknown): boolean {
      return tabOf(contents) !== undefined;
    },

    /**
     * For app.on('select-client-certificate'): a site in a person's tab asks for one of their certificates. The card lists the ones it
     * will take; the person's choice is kept for the host until JAI quits. An agent's tab never gets one.
     */
    chooseClientCertificate(
      event: { preventDefault(): void },
      contents: unknown,
      url: string,
      list: readonly ClientCertificate[],
      callback: (certificate?: unknown) => void,
    ): boolean {
      const tab = tabOf(contents);
      if (!tab) return false;
      event.preventDefault();
      if (disposed || (tab.agent && !tab.agent.stopped) || list.length === 0) {
        callback();
        return true;
      }
      const host = hostOf(url);
      const kept = chosenCertificates.get(host);
      const again = kept ? list.find((certificate) => certificate.fingerprint === kept) : undefined;
      if (again) {
        callback(again);
        return true;
      }
      let origin = "";
      try {
        origin = new URL(url).origin;
      } catch {
        /* the card names no site */
      }
      const shown = list.slice(0, 20);
      askCard(
        tab,
        {
          type: "certificate",
          message: "",
          origin,
          embedded: false,
          certificates: shown.map(describeCertificate),
        },
        (granted, _text, choice) => {
          // Only one the card listed.
          const index = Number(choice);
          const chosen =
            granted && Number.isInteger(index) && index >= 0 && index < shown.length
              ? shown[index]
              : undefined;
          if (chosen) chosenCertificates.set(host, chosen.fingerprint);
          if (chosen) callback(chosen);
          else callback();
        },
      );
      return true;
    },
    /**
     * For app.on('certificate-error'): `url` is the request that failed, `isMainFrame` whether it is the page itself or a part of it.
     * Accepted on this Mac (`acceptsInvalidCertificate`), and for a certificate the person went on past (Continue to the site) in a tab
     * no agent works in; refused for every other. The page's own refused certificate is kept for that Continue.
     */
    answerCertificateError(
      event: { preventDefault(): void },
      contents: unknown,
      url: string,
      isMainFrame: boolean,
      callback: (accept: boolean) => void,
      certificate?: { fingerprint?: string },
    ): boolean {
      const tab = tabOf(contents);
      if (!tab) return false;
      event.preventDefault();
      const host = hostOf(url);
      const fingerprint = String(certificate?.fingerprint ?? "");
      const passed =
        fingerprint !== "" &&
        !(tab.agent && !tab.agent.stopped) &&
        acceptedCertificates.has(`${host}|${fingerprint}`);
      const accept =
        passed || acceptsInvalidCertificate(url, { isMainFrame, pageUrl: tab.pageUrl });
      if (!accept && isMainFrame && fingerprint) tab.certError = { host, fingerprint };
      callback(accept);
      return true;
    },

    /** The browser an agent's tool call acts on. Every call on it rejects once the manager is disposed. */
    agent: agentApi,
    /**
     * What the engine may tell this chat's model now (its `hostNotes` option): that the person closed the agent's tab, when no call is
     * left to say so and nothing has. A peek, as the engine asks it at every turn and step: the mark is cleared only when the engine says
     * the note was told (`told`), and a call that tells the agent first clears it too, so the agent hears it once, from whichever comes
     * first. Nothing here starts a turn, and nothing is kept past the chat's removal or the app's quit.
     */
    hostNotes(chatId: string): { text: string; told(): void }[] {
      if (disposed || !closedByUser.has(chatId) || (calling.get(chatId) ?? 0) > 0) return [];
      return [{ text: CLOSED_NOTE, told: () => void closedByUser.delete(chatId) }];
    },
    /** These chats' agent tabs close now, and a call in flight on one is rejected at once. Nothing happens after `dispose`. */
    releaseChats,
    /**
     * What the engine reports (`onChatsStopped`). A chat removed takes its agent tabs with it. A stopped agent keeps its tab: the
     * page stays for the person to use. A delete that can still be undone closes nothing: Undo brings the chat back, and the final
     * removal reports `removed`.
     */
    chatsStopped(chatIds: readonly string[], reason: "stopped" | "scheduled" | "removed") {
      if (reason === "removed") releaseChats(chatIds);
      // The agent is stopped and its page stays: the pane is told now, and nothing says it works again until its next call.
      else if (reason === "stopped" && !disposed)
        for (const tab of Array.from(tabs.values())) {
          if (!tab.agent || tab.agent.closed || !chatIds.includes(tab.agent.chatId)) continue;
          tab.agent.stopped = true;
          syncAgent(tab);
        }
    },
    /**
     * Something that decides whether an agent's chat is working changed (a turn ended): every agent tab says what it says now, if that is
     * not what it said. The engine does not announce that a turn began, so a chat that is working a turn that has used its tab with no
     * call in flight is said busy at its next call, at the next event about its tab, or here: whichever comes first. Never wrongly: only
     * late. A tab whose chat is not working any more forgets that its turn used it: the chat's next turn counts only when it calls again.
     */
    refreshAgents() {
      if (disposed) return;
      for (const tab of Array.from(tabs.values())) {
        if (tab.agent?.turnUsed && !deps.chatWorking?.(tab.agent.chatId))
          tab.agent.turnUsed = false;
        syncAgent(tab);
      }
    },

    /** Resolves when the downloads that are whole have their mark (the app waits for them a moment as it quits). */
    async sealed(): Promise<void> {
      await Promise.all(seals);
    },
    /** The icons of the tabs that have one. */
    icons(): { chatId: string; tabId: string; pixels: Uint8Array }[] {
      return Array.from(tabs.values()).flatMap((tab) =>
        tab.listed && tab.icon ? [{ chatId: tab.chatId, tabId: tab.id, pixels: tab.icon }] : [],
      );
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      stopSweep();
      placeCorners(null, 1);
      closedByUser.clear();
      for (const tab of Array.from(tabs.values())) {
        closeTab(tab, "quit");
      }
      tabs.clear();
      wakeSlots();
    },
    /** Test and diagnostics: the view of a tab, when it has one. */
    viewOf: (tabId: string): ViewLike | null => tabs.get(tabId)?.view ?? null,
    /** Test and diagnostics: the tab an agent chat used last. */
    ownTab: (chatId: string): string | null => own.get(chatId) ?? null,
    /** Test and diagnostics: the agent chat that opened a tab (null: the person did). */
    openerOf: (tabId: string): string | null => tabs.get(tabId)?.openedBy ?? null,
    /** Test and diagnostics: the port of an agent's own tab, made (with its tab) if it was not (the driver stands on it). */
    agentPort(chatId: string): BrowserPort {
      const tab = tabFor(chatId, "open", undefined);
      if (isResult(tab)) throw new Error(tab.outcome);
      const agent = seat(tab, chatId);
      if (isResult(agent)) throw new Error(agent.outcome);
      own.set(chatId, tab.id);
      return agent.port;
    },
    /** Test and diagnostics: how many views are alive. */
    liveViews: () =>
      Array.from(tabs.values()).filter((tab) => tab.view && !tab.view.webContents.isDestroyed())
        .length,
    /** Test and diagnostics: how many agent tabs have a view. */
    agentViews: () => agentLive().length,
  };
  return api;
}

export type BrowserManager = ReturnType<typeof createBrowserManager>;
