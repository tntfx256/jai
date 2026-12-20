import type { ToolRole } from "./tools.ts";

/**
 * How much page text one result should carry (the C0 spike's default; 4,000 loses nothing it measured and 16,000 costs 1.6x). A
 * driver cuts its pages to this and pages on with a cursor. The tool does not cut: a cut result would lose its cursor. The
 * turn's result limit, 16,000 characters or the context choice's (and the spill the engine writes), is the backstop, not the budget.
 */
export const BROWSER_PAGE_CHARS = 8_000;

/** The keys `press` accepts. Enter, Escape and Tab act on the page; the others scroll or move within it (PageDown reaches lazy lists). */
export const BROWSER_KEYS = [
  "Enter",
  "Escape",
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
] as const;

/** The keys that take an element number: they scroll the box around that element (a list, a panel), not the page. */
export const BROWSER_SCROLL_KEYS = ["PageUp", "PageDown", "Home", "End"] as const;

/** The devices `resize` takes: the desktop's presets (apps/desktop/src/browser-devices.ts, which a test keeps in step), and the pane. */
export const BROWSER_DEVICES = [
  "pane",
  "iphone-18-pro",
  "iphone-18-pro-max",
  "pixel-10",
  "ipad",
  "laptop",
  "desktop",
] as const;
/** The ones that can be turned. */
const TURNABLE = new Set(["iphone-18-pro", "iphone-18-pro-max", "pixel-10", "ipad"]);
/** What a `size` asks for: a device by name (turned with `-landscape`), or `WIDTHxHEIGHT`; null for anything else. */
export function browserSize(
  size: unknown,
): { device: string; landscape?: true } | { width: number; height: number } | null {
  if (typeof size !== "string") return null;
  if ((BROWSER_DEVICES as readonly string[]).includes(size)) return { device: size };
  const device = size.replace(/-landscape$/, "");
  if (device !== size) return TURNABLE.has(device) ? { device, landscape: true } : null;
  const sides = /^(\d{3,4})x(\d{3,4})$/.exec(size);
  if (!sides) return null;
  const [width, height] = [Number(sides[1]), Number(sides[2])];
  return [width, height].every((side) => side >= 100 && side <= 8192) ? { width, height } : null;
}

/** What one browser action returns. The driver fills it from the tab; the tool renders it, so the trusted lines stay the engine's. */
export interface BrowserResult {
  /**
   * The one-line outcome of an action, such as `clicked [29 button "Code"] · same page · loaded`. Host-written: any page text in
   * it (a name, a value) must already be escaped with quoteBrowserText. Left out when there is nothing to say.
   */
  outcome?: string;
  /** The address of the page the action ended on. Raw page data: the tool cleans it. Recorded in tool history. */
  url?: string;
  /** The page title. Raw page data: the tool quotes and escapes it. */
  title?: string;
  /** The rest of the header after the address and title, such as `loaded · 331 elements · page 1 of 4 (read cursor=2)`. Host-written. */
  status?: string;
  /**
   * The page text: the numbered element list, a delta, or a page of a long page, up to BROWSER_PAGE_CHARS. Built by the driver
   * from page strings it has passed through escapeBrowserText (text) and quoteBrowserText (names and values).
   */
  body?: string;
  /** The pictures of a `screenshot`, as base64 PNG, in the order `body` describes them. */
  pictures?: readonly string[];
  /** Which tab the result is of, in the host's words, such as `t2 · on show · 3 open`. Host-written. */
  tab?: string;
  /** True when the action failed in a way the model can act on ("ref 12 is gone; the page changed"). Such a result may carry a page too. */
  isError?: boolean;
}

/**
 * The narrow set of actions the `browser` tool needs from a host. Each acts on the tab it names (`tab`, an id that `tabs` and every result
 * give), or on the calling chat's own: the one it used last.
 */
export interface BrowserApi {
  open(request: { url: string; tab?: string }): BrowserResult | Promise<BrowserResult>;
  read(request: {
    cursor?: string;
    query?: string;
    tab?: string;
  }): BrowserResult | Promise<BrowserResult>;
  click(request: { n: number; tab?: string }): BrowserResult | Promise<BrowserResult>;
  type(request: {
    tab?: string;
    n: number;
    text: string;
    submit?: boolean;
  }): BrowserResult | Promise<BrowserResult>;
  fill(request: {
    tab?: string;
    fields: { n: number; text: string }[];
    submit?: boolean;
  }): BrowserResult | Promise<BrowserResult>;
  press(request: { key: string; n?: number; tab?: string }): BrowserResult | Promise<BrowserResult>;
  /** Puts files (absolute paths) in a file field, or in the one the element opens a chooser for: no panel opens. */
  upload(request: {
    n: number;
    files: string[];
    tab?: string;
  }): BrowserResult | Promise<BrowserResult>;
  back(request?: { tab?: string }): BrowserResult | Promise<BrowserResult>;
  /** Draws the tab as a device (`pane`: none), or lays it out at a size, for as long as the agent has the tab. */
  resize(request: {
    device?: string;
    landscape?: boolean;
    width?: number;
    height?: number;
    tab?: string;
  }): BrowserResult | Promise<BrowserResult>;
  /** Pictures of the page: the part on screen, or with `full` the page from its top, in pieces. `body` says what each one shows. */
  screenshot(request: { full?: boolean; tab?: string }): BrowserResult | Promise<BrowserResult>;
  /** The tabs of the chat, as rows in `body`: every page string in them escaped. */
  tabs(): BrowserResult | Promise<BrowserResult>;
}

/** A browser as the tool has it: the host's, and what the engine adds for an upload. */
export type BrowserCapability = BrowserApi & {
  /** The path of a file attached to the chat (or the ones that started it), by its name or id; or why there is none. */
  attachmentFile?(
    ref: string,
  ): { file: string } | { refused: string } | Promise<{ file: string } | { refused: string }>;
};

/**
 * The send gate's answer for an action that would send a message or email: go on (the user said yes to this send), or held, with
 * what the model is told besides "held" (the user is being asked; end the turn). The approval ID is private to the native host.
 */
export type SendVerdict = { allowed: true; approvalId: string } | { held: string };

/**
 * Asked by the host before an action that would send (a click on a control named for sending, Enter in a message box or a send form).
 * `tab` is the tab's id, `url` the page's address (only its host is used), `control` the page's own name for what sends: page data,
 * never shown to the user.
 */
export type SendGate = (request: {
  tab: string;
  url: string;
  control: string;
}) => SendVerdict | Promise<SendVerdict>;

/** Recheck a spent approval immediately before sending, without opening a question or spending another approval. Host-private. */
export type SendApprovalCheck = (request: {
  approvalId: string;
  tab: string;
  url: string;
  control: string;
}) => boolean;

/**
 * What the host gives the engine: a browser for one chat's turn. `signal` aborts when the call ends, whether it finished, failed or was
 * stopped. `sendGate` is the engine's: the host asks it before every action that would send, and holds the action unless it allows.
 * `validateSendApproval` checks the spent approval before dispatch and during any continuation of that same action.
 */
export type BrowserFactory = (context: {
  chatId: string;
  role: ToolRole;
  signal: AbortSignal;
  sendGate: SendGate;
  validateSendApproval: SendApprovalCheck;
}) => BrowserApi | Promise<BrowserApi>;
