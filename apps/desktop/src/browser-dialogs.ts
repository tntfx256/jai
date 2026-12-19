/**
 * What the app does with a page's own `alert()` and `confirm()` in a tab (docs/browser-dialogs-plan.md §3). Pure: it imports no
 * Electron and no other module, so every rule here runs under plain node (browser-dialogs.test.mjs). The manager (browser.ts) wires it, one
 * state machine per tab; the view host (browser-host.ts) gives it the page's callback.
 *
 * A page that raises a dialog is frozen until its callback is answered. So a dialog is never left without an owner: it is answered quietly
 * (an alert returns, a confirm is false, as `disableDialogs` answers) or held for the person, and every way a held one ends answers it once.
 */

/**
 * `alert` and `confirm` are the page's own. JAI asks two more through the same card: `app`, a link of the page that opens another app
 * (`message` is the link, `app` the app), and `certificate`, a site asking for one of the person's certificates (`certificates`).
 */
export type DialogType = "alert" | "confirm" | "app" | "certificate";
/** A certificate of the person's as the card lists it. */
export type CardCertificate = { subject: string; issuer: string; expires: string };
/** What covers the Browser pane's page area: nothing, JAI's own page dialog, a menu or toast over part of it, or an app modal. */
export type Cover = "none" | "page-dialog" | "floating" | "modal";
export const COVERS: readonly Cover[] = ["none", "page-dialog", "floating", "modal"];
/** Electron's `callback(success, userInput)`. */
/** How a dialog is answered: `choice` is the certificate chosen, for a `certificate` card accepted. */
export type Reply = (success: boolean, text: string, choice?: number) => void;

/** A dialog as the view host reports it, once its arguments are checked. `prompt` never reaches Electron's listener, but is answered if it does. */
export type RawDialog = {
  type: DialogType | "prompt";
  message: string;
  /** The calling frame's origin as the engine gives it: "null" for an opaque one. Never its URL, and never page text. */
  origin: string;
  /** The call came from a frame inside the page that is not the page's own site (see the host). */
  embedded: boolean;
  /** Plain http that is not a page on this Mac: the card says Not Secure. The manager decides it with the address strip's test. */
  insecure?: boolean;
  /** `app`: the app that opens the link, by its name. */
  app?: string;
  /** `certificate`: the certificates the site will take. */
  certificates?: CardCertificate[];
};

/** What the card draws, and what the pane is sent (the `dialog` event). */
export type PageDialogData = {
  id: string;
  type: DialogType;
  source: { host?: string; insecure?: boolean; embedded?: boolean };
  /** Cleaned and cut by `cleanMessage`: plain text, never markup. */
  message: string;
  /** Not the first dialog the person was asked by this page: the card offers "Don’t allow more dialogs from this page". */
  repeat: boolean;
  app?: string;
  certificates?: CardCertificate[];
};

/** JAI's own questions (`app`, `certificate`): never counted as the page's dialogs, so they never offer the checkbox and are never stopped by it. */
const ownQuestion = (type: RawDialog["type"]) => type === "app" || type === "certificate";

/** How many dialogs of one tab may be held at once (frames in different processes can each hold one). Any more are answered quietly. */
export const MAX_HELD = 3;
/** The longest message the card is sent, in characters. */
export const MESSAGE_CHARS = 1000;

/** The answer of a page nobody asked: an alert returns, a confirm is false, and a prompt is never accepted. */
export const quietAnswer = (type: RawDialog["type"]): readonly [boolean, string] => [
  type === "alert",
  "",
];

/**
 * A page's message as the card shows it: plain text with its line breaks, and no control or direction-changing characters (a message
 * could otherwise reorder the words around it). Cut at 1,000 characters, the last of them an ellipsis. Nothing in it is ever markup.
 * A message of nothing but blanks is empty, and the card says "No message".
 */
export function cleanMessage(text: unknown): string {
  const clean = String(text ?? "")
    // Every kind of line end is one: CR, CRLF, NEL, the line and paragraph separators.
    .replace(/\r\n?|\u0085|\u2028|\u2029/g, "\n")
    // The rest of the control characters (tabs among them) are blanks; the format characters (zero-width ones, the ones that change the
    // direction text runs in) are nothing.
    .replace(/[^\P{Cc}\n]/gu, " ")
    .replace(/\p{Cf}/gu, "");
  if (!clean.trim()) return "";
  const chars = [...clean];
  return chars.length > MESSAGE_CHARS ? chars.slice(0, MESSAGE_CHARS - 1).join("") + "…" : clean;
}

/**
 * Who is speaking, for the card's first line: the frame's origin (never its URL or the page's own words), so a page cannot title its own
 * dialog. Only a web origin has a name; `"null"` (a sandboxed frame, a `data:` page, `about:blank`) has none. The host keeps its port, and
 * stays as the engine gives it (a punycode name is not decoded). `insecure` is the caller's, from the address strip's own test.
 */
export function label(
  origin: string,
  embedded: boolean,
  insecure = false,
): PageDialogData["source"] {
  let host: string | undefined;
  try {
    const url = new URL(origin);
    if (url.protocol === "http:" || url.protocol === "https:") host = url.host;
  } catch {
    /* an opaque origin has no name */
  }
  return {
    ...(host ? { host } : {}),
    ...(host && insecure ? { insecure: true } : {}),
    ...(embedded ? { embedded: true } : {}),
  };
}

/* ---------- Shown and hidden ---------- */

/** What of the pane's last viewport message decides whether a tab is shown. */
export type ViewportLike = {
  chatId: string | null;
  tabId: string | null;
  rect: { width: number; height: number } | null;
  visible: boolean;
  cover: Cover;
};

/**
 * Whether the person is looking at this tab: the pane has a viewport with room in it on this tab, and the window is on screen.
 * `cover` is not read: JAI's own card sets it, and whatever else is over the page does not change who is looking at it (a dialog that is
 * already open stays until one of these changes). The app in the background, covered by other windows or on another Space counts as
 * looking unless `windowShown` says otherwise: the main process has no event of its own for any of those (plan §5, decision 8), and what
 * the window reads then was never measured (plan §2, Step 0 (i)).
 */
export function tabShown(
  chatId: string,
  tabId: string,
  viewport: ViewportLike,
  windowShown: boolean,
): boolean {
  return (
    windowShown &&
    viewport.visible &&
    viewport.rect !== null &&
    viewport.rect.width > 0 &&
    viewport.rect.height > 0 &&
    viewport.chatId === chatId &&
    viewport.tabId === tabId
  );
}

/**
 * What a dialog that has just been raised gets. Only an app modal over the page makes the person busy elsewhere: a toast or a menu over the
 * page does not (a toast must not turn a `confirm` silently false), and neither does JAI's own card left from the dialog just answered
 * (`alert(); confirm()`: the second arrives while the cover still says "page-dialog").
 * `wait` is a chat link's first load, whose pane may still be opening: the dialog is held and not shown (plan §3.3, decision 10).
 */
export function decide(input: {
  tabShown: boolean;
  windowShown: boolean;
  cover: Cover;
  firstLoad: boolean;
}): "shown" | "wait" | "hidden" {
  if (input.cover === "modal") return "hidden";
  if (input.tabShown) return "shown";
  return input.firstLoad && input.windowShown ? "wait" : "hidden";
}

/* ---------- One tab's dialogs ---------- */

type Entry = {
  id: string;
  type: RawDialog["type"];
  data: PageDialogData | null;
  /** Held for the person's pane, not yet shown: nothing was sent to the pane. */
  waiting: boolean;
  /** How many dialogs this page had been asked when this one was sent to the pane: its `repeat` mark is that being more than none. */
  before: number;
  reply: Reply;
  settled: boolean;
};

/** Unique in the process, so an answer meant for a dialog of a page that is gone cannot reach another tab's later dialog. */
let counter = 0;

export type TabDialogsOptions = {
  /** A dialog is shown to the person: send it to the pane. */
  show(dialog: PageDialogData): void;
  /** A dialog the pane was sent is over without the person's answer (it was answered quietly, or its page went away): remove it. */
  close(id: string): void;
  /** A dialog the pane was sent is now, or no longer, one the person has been asked about before: the pane changes whether its card offers the checkbox. */
  update(id: string, repeat: boolean): void;
};

/**
 * The dialogs of one tab: the held ones in order of arrival, the cap and the answer-once rule. Every dialog is answered at most
 * once, through its own `reply`, whichever way it ends; an answer for one that is over is ignored.
 */
export function createTabDialogs(options: TabDialogsOptions) {
  let entries: Entry[] = [];
  let generation = -1;
  /** How many dialogs the person was asked since this page was committed. */
  let asked = 0;
  /** The person asked not to be asked again by this page. */
  let stopped = false;

  const settle = (entry: Entry, success: boolean, text = "", choice?: number) => {
    if (entry.settled) return;
    entry.settled = true;
    try {
      // A page's own dialog is answered with two arguments, as Electron's callback takes them.
      if (choice === undefined) entry.reply(success, text);
      else entry.reply(success, text, choice);
    } catch {
      /* the page is gone: nothing is waiting */
    }
  };
  const settleQuietly = (entry: Entry) => {
    const [success, text] = quietAnswer(entry.type);
    settle(entry, success, text);
  };
  /** Takes the entry out and answers it quietly; the pane is told only if it was ever sent the dialog. */
  const dismiss = (entry: Entry, answer: boolean) => {
    entries = entries.filter((other) => other !== entry);
    if (answer) settleQuietly(entry);
    else entry.settled = true;
    if (entry.data && !entry.waiting) options.close(entry.id);
  };
  const newPage = (next: number) => {
    if (next === generation) return;
    generation = next;
    asked = 0;
    stopped = false;
  };
  const present = (entry: Entry) => {
    const data = entry.data as PageDialogData;
    entry.before = asked;
    data.repeat = !ownQuestion(entry.type) && asked > 0;
    if (!ownQuestion(entry.type)) asked++;
    entry.waiting = false;
    options.show({ ...data });
  };

  return {
    /** The dialogs held now, shown and waiting. */
    held: () => entries.length,
    waiting: () => entries.filter((entry) => entry.waiting).length,
    /** A new page was committed: its dialogs are counted afresh, and a page the person stopped may ask again. */
    newPage,
    /**
     * A page raised a dialog. `mode` is what `decide` said: `hidden` answers at once, `shown` sends it to the pane, `wait` holds it
     * for the pane (the caller then ends the wait with `expire` or `show`). A prompt, a page the person stopped and a tab that already
     * holds `MAX_HELD` are answered at once whatever the mode. `generation` is the tab's: a dialog of a newer page starts the count again.
     */
    raise(
      raw: RawDialog,
      context: { mode: "shown" | "wait" | "hidden"; generation: number },
      reply: Reply,
    ): { kind: "answered" } | { kind: "shown" | "waiting"; id: string } {
      newPage(context.generation);
      const entry: Entry = {
        id: `d${++counter}`,
        type: raw.type,
        data: null,
        waiting: false,
        before: 0,
        reply,
        settled: false,
      };
      if (
        raw.type === "prompt" ||
        context.mode === "hidden" ||
        (stopped && !ownQuestion(raw.type)) ||
        entries.length >= MAX_HELD
      ) {
        settleQuietly(entry);
        return { kind: "answered" };
      }
      entry.data = {
        id: entry.id,
        type: raw.type,
        source: label(raw.origin, raw.embedded, raw.insecure),
        message: cleanMessage(raw.message),
        repeat: false,
        ...(raw.app ? { app: cleanMessage(raw.app).slice(0, 80) } : {}),
        ...(raw.certificates ? { certificates: raw.certificates } : {}),
      };
      entries.push(entry);
      if (context.mode === "wait") {
        entry.waiting = true;
        return { kind: "waiting", id: entry.id };
      }
      present(entry);
      return { kind: "shown", id: entry.id };
    },
    /** The pane showing this tab arrived: every dialog that was held for it is shown, in order. */
    show() {
      for (const entry of entries.filter((entry) => entry.waiting)) present(entry);
    },
    /** One dialog's wait for the pane is over (the time is up, or the pane shows something else): answered quietly, and the pane never heard of it. */
    expire(id: string) {
      const entry = entries.find((other) => other.id === id && other.waiting);
      if (entry) dismiss(entry, true);
    },
    /** Every dialog that was held for the pane is answered quietly. */
    expireAll() {
      for (const entry of entries.filter((entry) => entry.waiting)) dismiss(entry, true);
    },
    /**
     * The person's answer to a dialog the pane shows. An alert is answered OK whatever `accept` says. `stopMore` counts only for a dialog
     * that offered the checkbox: it stops the page's later dialogs, and the ones already held, until the page's next commit. Returns false
     * for a dialog that is not held (over, or never shown): nothing is answered twice.
     */
    answer(id: string, accept: boolean, stopMore: boolean, choice?: number): boolean {
      const entry = entries.find((other) => other.id === id && !other.waiting);
      if (!entry || entry.settled) return false;
      entries = entries.filter((other) => other !== entry);
      settle(
        entry,
        entry.type === "alert" ? true : accept === true,
        "",
        entry.type === "certificate" ? choice : undefined,
      );
      if (stopMore && entry.data?.repeat) {
        stopped = true;
        for (const other of entries) dismiss(other, true);
      }
      return true;
    },
    /**
     * The pane's own quiet answer to a dialog it was sent but could not put in front of the person (an app modal is open over the page, so
     * the card is not drawn): the page is answered as a hidden tab's is, and the person was never asked, so it does not count toward the
     * checkbox. Like `answer`, it sends the pane no close (the pane has dropped the dialog itself), and for a dialog that is not held (over,
     * or never shown) it does nothing and returns false. It never settles a dialog twice, and `stopMore` has no part in it.
     *
     * The dialogs the pane was sent after this one counted it when they were marked, so they are marked again as if it had never been sent:
     * the one that was "repeat" only because of it is now the page's first, and the pane is told (`update`) so its card stops offering the
     * checkbox. A dialog the pane was not yet sent is marked when it is.
     */
    answerQuietly(id: string): boolean {
      const entry = entries.find((other) => other.id === id && !other.waiting);
      if (!entry || entry.settled) return false;
      entries = entries.filter((other) => other !== entry);
      settleQuietly(entry);
      if (ownQuestion(entry.type)) return true;
      asked = Math.max(0, asked - 1);
      for (const other of entries) {
        if (other.waiting || !other.data || other.before <= entry.before) continue;
        other.before--;
        const repeat = other.before > 0;
        if (other.data.repeat === repeat) continue;
        other.data.repeat = repeat;
        options.update(other.id, repeat);
      }
      return true;
    },
    /** The tab is hidden: the person is not looking at it any more. Every held dialog is answered quietly and goes from the pane. */
    hidden() {
      for (const entry of entries) dismiss(entry, true);
    },
    /**
     * The page went away (the Ending table, plan §3.1). A navigation, `-cancel-dialogs` and a crash answer every held dialog quietly, once.
     * `destroyed` (the tab was closed, Go Back left a failed page, the app is quitting, or the view was destroyed from outside) answers
     * nothing: the page goes with its view. A view given up by the cap, a sweep or Stop on a reload is `hidden()` first, so its page is
     * answered. Each dialog the pane was sent is closed.
     */
    ended(kind: "navigated" | "cancelled" | "crashed" | "destroyed") {
      for (const entry of entries) dismiss(entry, kind !== "destroyed");
    },
  };
}

export type TabDialogs = ReturnType<typeof createTabDialogs>;
