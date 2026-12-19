/**
 * The Browser's tabs as the renderer knows them: the main process says what every tab is, and this holds it for the whole window, so a pane
 * that is left and opened again, or a chat that is switched away from and back, finds the tabs, and the one on show, as they are. A chat has
 * one set of tabs; nobody owns one, and an agent is in a tab only while it has the tab's seat (`agent`).
 * Plain data and pure functions (no React, no Electron), so every rule here is tested with fixture events.
 */

import type { DeviceChoice } from "../../../src/browser-devices.ts";

export type BrowserTabState = {
  /** The chat whose set the tab is in: the one whose pane lists it. */
  chatId: string;
  /** The tab's own id, `t1`, never reused while the app runs. */
  tabId: string;
  /** When the main process made the tab: a number that rises with each tab it makes. The strip is in this order. */
  opened: number;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /**
   * The page was closed to save memory: there is no view, the address and title stay, and Reload brings the page back. The main process
   * says it as long as that is so, and clears it the moment a load starts (see `closedStatus`).
   */
  evicted?: boolean;
  /**
   * The closed page is loading again (Reload) and its document is not ready yet, or that load failed: the pane keeps the page's last
   * view up and its own view hidden. The main process says it, not the pane, so that a pane opened again, or a chat switched back to,
   * finds the page still closed (see `closedStatus`).
   */
  reviving?: boolean;
  security: "secure" | "insecure" | "certificate";
  page: "page" | "loading" | "empty" | "offline" | "failed" | "certificate" | "blocked";
  scheme?: string;
  /** The agent that has the tab's seat now, if one has. */
  agent?: TabAgent;
  /** The device the tab is drawn as; none, its page follows the pane's size. */
  device?: DeviceChoice;
  /** With a device: where the page's view is in the pane's rectangle (CSS px), and the scale of the page in it. */
  box?: { x: number; y: number; width: number; height: number; scale: number };
  /** The device's user agent is not the one the page was loaded with. */
  reload?: boolean;
};
/** An agent in a tab: whose chat it is (the tab's own chat, for the chat's own agent), whether it works now, whether it was stopped, and what it does. */
export type TabAgent = { chatId: string; busy: boolean; stopped: boolean; action?: string };
/**
 * A page's own alert or confirm, asked by JAI (BrowserPageDialog.tsx draws it): what the main process says of a dialog of a tab.
 * The message is cleaned and cut there; the source is the frame's origin, never page text.
 */
export type PageDialogState = {
  id: string;
  /** `app` and `certificate` are JAI's own questions: a link to another app, and a site asking for a certificate. */
  type: "alert" | "confirm" | "app" | "certificate";
  /** `app`: the app that opens the link. */
  app?: string;
  /** `certificate`: the certificates the site will take. */
  certificates?: { subject: string; issuer: string; expires: string }[];
  source: { host?: string; insecure?: boolean; embedded?: boolean };
  message: string;
  /** Not the page's first dialog: the card offers "Don’t allow more dialogs from this page". */
  repeat: boolean;
  /** The page had the keyboard as it asked, and no other card was up: nothing of the app was being typed in, so the card takes the keyboard. */
  pageKeys?: true;
};
export type BrowserEvent =
  | { type: "state"; tab: BrowserTabState }
  /** The tab is gone. */
  | { type: "closed"; chatId: string; tabId: string }
  | { type: "notice"; chatId: string; tabId: string; kind: string; text: string; file?: string }
  /** The site's icon: 32 by 32 pixels, RGBA; null when the page has none. */
  | { type: "icon"; chatId: string; tabId: string; pixels: Uint8Array | null }
  /** Point at an Element: on or off, and what is under the pointer (`hover`) or why it can't be added (`refused`). */
  | { type: "point"; chatId: string; tabId: string; on: boolean; hover?: string; refused?: string }
  /** A pop-up of the person's page opened as this tab, or closed itself and this is its page: the tab to show. */
  | { type: "show"; chatId: string; tabId: string }
  /** An element was picked: a reference for the chat that pointed. */
  | {
      type: "pointed";
      chatId: string;
      tabId: string;
      element: {
        url: string;
        role: string;
        label: string;
        path: string;
        text: string;
        field?: boolean;
      };
    }
  /** A page asks something and waits. */
  | { type: "dialog"; chatId: string; tabId: string; dialog: PageDialogState; pageKeys?: true }
  /** A dialog the pane was sent is over without the person's answer: answered quietly, or its page went away. */
  | { type: "dialog-closed"; chatId: string; tabId: string; id: string }
  /** A dialog the pane was sent is now, or no longer, "not the page's first" (another was answered quietly): its card offers, or stops offering, the checkbox. */
  | { type: "dialog-repeat"; chatId: string; tabId: string; id: string; repeat: boolean }
  /** The person pressed in the page of this tab: the keyboard is the page's from then on. */
  | { type: "pressed"; chatId: string; tabId: string };

/** The most tabs a chat's set holds (the main process keeps it; "+" says so). */
export const MAX_TABS = 10;

/**
 * What the pane keeps of a page the main process closed to save memory, for as long as it is closed or loading again, and a moment after: its
 * last view (undefined while it is being asked for, null when there is none) and the address it had. Whether the page is closed is the main
 * process's to say (`evicted`, `reviving`), and its last view is the main process's to give (`still`), so a pane that is mounted again asks
 * for both and loses nothing; this is only what is drawn meanwhile, and what stays under the page when it comes back.
 */
export type ClosedPage = { image: string | null | undefined; url: string };
/**
 * `closed`: no view. `reloading`: its page is loading again. `failed`, `offline`: that load did not work. `back`: the document is ready
 * and the page is on show; the last view is dropped a moment later, so the page is never seen blank in between.
 */
export type ClosedStatus = "closed" | "reloading" | "failed" | "offline" | "back";
/**
 * Where a page that was closed to save memory is, or null when it is not one (it never was, or the person went to another address, or
 * the load ended in something the notice has no words for: a certificate, a blocked address). The main process says when the page is
 * closed (`evicted`) and when it is loading again (`reviving`, until the document is ready: its stand-in for "painted", since a view in
 * a window reports no first paint). `kept` is only what this pane has drawn of it, and tells "back" from another page.
 */
export function closedStatus(
  tab: Pick<BrowserTabState, "evicted" | "reviving" | "page" | "url">,
  kept: ClosedPage | undefined,
  online: boolean,
): ClosedStatus | null {
  if (tab.evicted) return "closed";
  if (tab.reviving) {
    if (tab.page === "offline") return "offline";
    if (tab.page === "failed") return online ? "failed" : "offline";
    return tab.page === "page" || tab.page === "loading" ? "reloading" : null;
  }
  if (!kept) return null;
  // The address the pane saw the closed page at (empty when the pane came after it was closed, and did not see one): another address is
  // another page.
  if (kept.url && tab.url !== kept.url) return null;
  return tab.url && (tab.page === "page" || tab.page === "loading") ? "back" : null;
}

// Control characters, line separators and the characters that change the direction text runs in: what a page's words must not carry.
// The zero-width non-joiner and joiner (U+200C, U+200D) stay: Persian and Indic words need them (the half-space of "می‌خواهم").
const unseen =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
/**
 * Text a page chose (a title, the label of an element the agent clicked) as the pane draws it: one line, with no control or
 * direction-changing characters (a label could otherwise reorder the words around it), cut short.
 */
export function cleanText(text: unknown, max = 200): string {
  const clean = String(text ?? "")
    .replace(unseen, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

/** What the main process says of a tab, as the pane keeps it, or null when it is not a tab it can list. */
function tabFrom(tab: BrowserTabState | null | undefined): BrowserTabState | null {
  if (!tab || typeof tab.chatId !== "string" || !tab.chatId) return null;
  if (typeof tab.tabId !== "string" || !tab.tabId || typeof tab.opened !== "number") return null;
  const { agent, ...rest } = tab;
  if (!agent || typeof agent.chatId !== "string" || !agent.chatId) return rest;
  const action = agent.action === undefined ? "" : cleanText(agent.action);
  return {
    ...rest,
    agent: {
      chatId: agent.chatId,
      busy: agent.busy === true,
      stopped: agent.stopped === true,
      ...(action ? { action } : {}),
    },
  };
}

/* ---------- The store ---------- */

export type BrowserTabsState = {
  /** Every tab the main process has described, by its id. A closed tab is not here. */
  tabs: Record<string, BrowserTabState>;
  /** The sites' icons, by tab: 32 by 32 pixels, RGBA. */
  icons: Record<string, Uint8Array>;
  /** The tab each chat's pane was last put on by the person, by chat: kept here, so a chat switched away from and back to shows it still. */
  picked: Record<string, string>;
  /**
   * Tabs that were picked before the main process described them (the call that made one has answered with its id): the pick holds until
   * they are described, or the main process says they are gone.
   */
  awaited: Record<string, true>;
  /** Tabs that are gone: their ids are never used again, so what is still said of one (an event that was on its way) is not heard. */
  gone: Record<string, true>;
  /** The tab a link was opened in because the set was full, until its pane has said so. */
  full: string | null;
  /**
   * The dialogs a tab's page holds, by tab, first to arrive first: the pane draws the first as a card. A dialog is
   * here from the main process's `dialog` event until its `dialog-closed` or the person's answer.
   */
  dialogs: Record<string, PageDialogState[]>;
  /** Tabs whose "stopped" strip the person dismissed. It comes back only after the agent has worked again and been stopped again. */
  dismissed: Record<string, true>;
  /** Tabs whose agent the person stopped from the pane: the strip says so as soon as the stop has landed, before the main process says it. */
  stopped: Record<string, true>;
  /** Tabs whose Stop was pressed and has not returned: the strip stays, and so does the mark, until the agent has stopped. */
  stopping: Record<string, true>;
};
export type BrowserTabsAction =
  | { type: "event"; event: BrowserEvent }
  /** The main process's list of tabs: what is not known yet is added (what is known was said later, by an event). */
  | { type: "list"; tabs: readonly BrowserTabState[] }
  | { type: "icons"; icons: readonly { tabId: string; pixels: Uint8Array | null }[] }
  /** The person put the pane of a chat on a tab. */
  | { type: "pick"; chatId: string; tabId: string }
  /** A tab that was picked and never described is not there. */
  | { type: "unpick"; chatId: string; tabId: string }
  /** The person closed a tab: it is gone from the pane at once; `next` is the tab they are on now, when it was the one on show. */
  | { type: "close"; chatId: string; tabId: string; next?: string | null }
  /** A chat is gone: its tabs go with it. */
  | { type: "chat-gone"; chatId: string }
  | { type: "full"; tabId: string | null }
  /** The agent of a chat was stopped in a tab (nothing, if another has the seat by now). */
  | { type: "stopped"; tabId: string; agent: string }
  | { type: "stopping"; tabId: string; on: boolean }
  | { type: "dismiss"; tabId: string }
  /** The person answered a page's dialog: the card goes. */
  | { type: "answered"; tabId: string; id: string };

export const emptyTabs: BrowserTabsState = {
  tabs: {},
  icons: {},
  picked: {},
  awaited: {},
  gone: {},
  full: null,
  dialogs: {},
  dismissed: {},
  stopped: {},
  stopping: {},
};

/** The most dialogs one tab's card queue holds: the main process holds three and answers any more quietly. */
const MAX_DIALOGS = 3;
// A page's message never reaches the card with control or direction-changing characters, though the main process has cleaned it already: the
// card is JAI's own voice, and this is the last place a page's words pass. Line breaks stay (the message is a block), the rest of the control
// characters are blanks and the format characters (zero-width ones, the ones that reorder text) are nothing.
const dialogUnseen = /[^\P{Cc}\n]/gu;
const dialogFormat = /\p{Cf}/gu;
const MESSAGE_CHARS = 1000;
/** A page's message as the card shows it: plain text with its line breaks, cut at 1,000 characters. Never markup. */
export function cleanDialogMessage(text: unknown): string {
  const clean = String(text ?? "")
    .replace(/\r\n?|\u0085|\u2028|\u2029/g, "\n")
    .replace(dialogUnseen, " ")
    .replace(dialogFormat, "");
  if (!clean.trim()) return "";
  const chars = [...clean];
  return chars.length > MESSAGE_CHARS ? chars.slice(0, MESSAGE_CHARS - 1).join("") + "…" : clean;
}
/** A `dialog` event's dialog, or null when it is not one the card can draw. The source names an origin; it has no place for page text. */
function dialogFrom(value: unknown): PageDialogState | null {
  if (!value || typeof value !== "object") return null;
  const { id, type, source, message, repeat } = value as Record<string, unknown>;
  if (typeof id !== "string" || !id || id.length > 64) return null;
  if (type !== "alert" && type !== "confirm") return null;
  const from = (source && typeof source === "object" ? source : {}) as Record<string, unknown>;
  const host = typeof from.host === "string" && from.host ? from.host : undefined;
  return {
    id,
    type,
    source: {
      ...(host ? { host } : {}),
      ...(host && from.insecure === true ? { insecure: true } : {}),
      ...(from.embedded === true ? { embedded: true } : {}),
    },
    message: cleanDialogMessage(message),
    repeat: repeat === true,
  };
}

const same = (a: object, b: object): boolean => {
  const left = a as Record<string, unknown>,
    right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    const [one, two] = [left[key], right[key]];
    if (one === two) continue;
    if (one && two && typeof one === "object" && typeof two === "object" && same(one, two))
      continue;
    return false;
  }
  return true;
};
const without = <T>(record: Record<string, T>, key: string): Record<string, T> => {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
};
type Marks = "stopped" | "dismissed" | "stopping";
const clear = (state: BrowserTabsState, field: Marks, key: string): BrowserTabsState =>
  key in state[field] ? { ...state, [field]: without(state[field], key) } : state;
const mark = (state: BrowserTabsState, field: Marks, key: string): BrowserTabsState =>
  state[field][key] ? state : { ...state, [field]: { ...state[field], [key]: true } };

/** Everything of a tab goes, and its id with it. */
function drop(state: BrowserTabsState, tabId: string): BrowserTabsState {
  if (state.gone[tabId]) return state;
  const picked = Object.entries(state.picked).filter(([, id]) => id !== tabId);
  return {
    ...state,
    tabs: without(state.tabs, tabId),
    icons: without(state.icons, tabId),
    awaited: without(state.awaited, tabId),
    picked:
      picked.length === Object.keys(state.picked).length
        ? state.picked
        : Object.fromEntries(picked),
    gone: state.gone[tabId] ? state.gone : { ...state.gone, [tabId]: true },
    full: state.full === tabId ? null : state.full,
    dialogs: without(state.dialogs, tabId),
    stopped: without(state.stopped, tabId),
    stopping: without(state.stopping, tabId),
    dismissed: without(state.dismissed, tabId),
  };
}

const ICON_BYTES = 32 * 32 * 4;
function withIcon(state: BrowserTabsState, tabId: string, pixels: unknown): BrowserTabsState {
  if (state.gone[tabId]) return state;
  // What is not exactly one icon's pixels is no icon.
  if (!(pixels instanceof Uint8Array) || pixels.length !== ICON_BYTES)
    return tabId in state.icons ? { ...state, icons: without(state.icons, tabId) } : state;
  return { ...state, icons: { ...state.icons, [tabId]: pixels } };
}

function withTab(state: BrowserTabsState, said: BrowserTabState): BrowserTabsState {
  const tab = tabFrom(said);
  if (!tab || state.gone[tab.tabId]) return state;
  const key = tab.tabId;
  const previous = state.tabs[key];
  let next = state;
  if (!previous || !same(previous, tab)) next = { ...next, tabs: { ...next.tabs, [key]: tab } };
  if (next.awaited[key]) next = { ...next, awaited: without(next.awaited, key) };
  const agent = tab.agent;
  // Another agent has the seat, or none: what was said of the one before is not about it.
  if (previous?.agent && previous.agent.chatId !== agent?.chatId)
    for (const field of ["stopped", "dismissed", "stopping"] as const)
      next = clear(next, field, key);
  // The agent has gone back to work, so the stop is over and a dismissed "stopped" strip may come back with the next stop.
  if (agent?.busy && !agent.stopped) next = clear(clear(next, "stopped", key), "dismissed", key);
  else if (previous?.agent?.stopped && !agent?.stopped) next = clear(next, "dismissed", key);
  return next;
}

export function reduceTabs(state: BrowserTabsState, action: BrowserTabsAction): BrowserTabsState {
  switch (action.type) {
    case "list":
      return action.tabs.reduce(
        (next, tab) => (tab && next.tabs[tab.tabId] ? next : withTab(next, tab)),
        state,
      );
    case "icons":
      return action.icons.reduce(
        (next, icon) =>
          icon && typeof icon.tabId === "string" && !(icon.tabId in next.icons)
            ? withIcon(next, icon.tabId, icon.pixels)
            : next,
        state,
      );
    case "pick": {
      const { chatId, tabId } = action;
      if (!tabId || state.gone[tabId]) return state;
      const awaited = !state.tabs[tabId] && !state.awaited[tabId];
      if (state.picked[chatId] === tabId && !awaited) return state;
      return {
        ...state,
        picked: { ...state.picked, [chatId]: tabId },
        awaited: awaited ? { ...state.awaited, [tabId]: true } : state.awaited,
      };
    }
    case "unpick":
      return {
        ...state,
        awaited: without(state.awaited, action.tabId),
        picked:
          state.picked[action.chatId] === action.tabId && !state.tabs[action.tabId]
            ? without(state.picked, action.chatId)
            : state.picked,
      };
    case "close": {
      const gone = drop(state, action.tabId);
      return action.next
        ? { ...gone, picked: { ...gone.picked, [action.chatId]: action.next } }
        : gone;
    }
    case "chat-gone": {
      let next = state;
      for (const tab of Object.values(state.tabs))
        if (tab.chatId === action.chatId) next = drop(next, tab.tabId);
      return action.chatId in next.picked
        ? { ...next, picked: without(next.picked, action.chatId) }
        : next;
    }
    case "full":
      return state.full === action.tabId ? state : { ...state, full: action.tabId };
    case "stopped":
      return state.tabs[action.tabId]?.agent?.chatId === action.agent
        ? mark(state, "stopped", action.tabId)
        : state;
    case "stopping":
      return action.on && state.tabs[action.tabId]
        ? mark(state, "stopping", action.tabId)
        : clear(state, "stopping", action.tabId);
    case "dismiss":
      return state.tabs[action.tabId] ? mark(state, "dismissed", action.tabId) : state;
    case "answered":
      return withoutDialog(state, action.tabId, action.id);
  }
  const event = action.event;
  if (event.type === "state") return withTab(state, event.tab);
  if (typeof event.tabId !== "string" || !event.tabId) return state;
  if (typeof event.chatId !== "string" || !event.chatId) return state;
  const key = event.tabId;
  if (event.type === "closed") return drop(state, key);
  if (event.type === "icon") return withIcon(state, key, event.pixels);
  if (event.type === "dialog-closed") return withoutDialog(state, key, String(event.id));
  if (event.type === "dialog-repeat") return withRepeat(state, key, String(event.id), event.repeat);
  if (event.type !== "dialog" || state.gone[key]) return state;
  const known = state.tabs[key];
  if (known && known.chatId !== event.chatId) return state;
  const dialog = dialogFrom(event.dialog);
  const held = state.dialogs[key] ?? [];
  if (!dialog || held.length >= MAX_DIALOGS || held.some((other) => other.id === dialog.id))
    return state;
  // Where the keyboard was says nothing of a dialog that waits behind a card: by the time it comes forward the person may be typing.
  const asked: PageDialogState =
    event.pageKeys === true && held.length === 0 ? { ...dialog, pageKeys: true } : dialog;
  return { ...state, dialogs: { ...state.dialogs, [key]: [...held, asked] } };
}
/** Changes whether one held dialog offers the checkbox. A dialog that is not held, or already says so, leaves the state as it is. */
function withRepeat(
  state: BrowserTabsState,
  key: string,
  id: string,
  repeat: unknown,
): BrowserTabsState {
  const held = state.dialogs[key];
  const wanted = repeat === true;
  if (!held?.some((dialog) => dialog.id === id && dialog.repeat !== wanted)) return state;
  return {
    ...state,
    dialogs: {
      ...state.dialogs,
      [key]: held.map((dialog) => (dialog.id === id ? { ...dialog, repeat: wanted } : dialog)),
    },
  };
}
/** Takes one dialog out of a tab's queue; the tab has none left, it has no entry. */
function withoutDialog(state: BrowserTabsState, key: string, id: string): BrowserTabsState {
  const held = state.dialogs[key];
  if (!held?.some((dialog) => dialog.id === id)) return state;
  const rest = held.filter((dialog) => dialog.id !== id);
  return {
    ...state,
    dialogs: rest.length ? { ...state.dialogs, [key]: rest } : without(state.dialogs, key),
  };
}

/** The tabs of a chat's set, in the order they were opened. None is left out (the strip scrolls). */
export const paneTabs = (state: Pick<BrowserTabsState, "tabs">, chatId: string) =>
  Object.values(state.tabs)
    .filter((tab) => tab.chatId === chatId)
    .sort((a, b) => a.opened - b.opened);

/**
 * The tab the pane of a chat shows, or "" for none (the empty page): the one the person was put on (a click, a link, "+", ⌘T, an address
 * typed in the empty pane, the neighbour of one they closed), else the first. An agent's new tab takes the view only as the first.
 */
export function selectTab(
  state: Pick<BrowserTabsState, "tabs" | "picked" | "awaited">,
  chatId: string,
): string {
  const picked = state.picked[chatId];
  if (picked && (state.awaited[picked] || state.tabs[picked]?.chatId === chatId)) return picked;
  return paneTabs(state, chatId)[0]?.tabId ?? "";
}

/** The tab to show once the person closes the one on show: its right neighbour, else its left; null for any other tab, and when none is left. */
export function nextAfterClose(ids: string[], closedId: string, shownId: string): string | null {
  const index = ids.indexOf(closedId);
  if (index < 0 || closedId !== shownId) return null;
  return ids[index + 1] ?? ids[index - 1] ?? null;
}

/** Whether an agent works in the tab now and has not been stopped. */
export const isDriving = (tab: BrowserTabState, state: Pick<BrowserTabsState, "stopped">) =>
  Boolean(tab.agent?.busy && !tab.agent.stopped && !state.stopped[tab.tabId]);
/**
 * Whether the tab shows the working mark: an agent works in it, or Stop was pressed and the agent has not stopped yet (the run can end
 * before the stop lands, and the strip stays until it has).
 */
export const isMarked = (
  tab: BrowserTabState,
  state: Pick<BrowserTabsState, "stopped" | "stopping">,
) =>
  isDriving(tab, state) ||
  Boolean(
    tab.agent && state.stopping[tab.tabId] && !tab.agent.stopped && !state.stopped[tab.tabId],
  );
/** Whether an agent works in any tab the pane of this chat lists: the titlebar's Browser icon says so, as the tabs' marks do. */
export const workingIn = (state: BrowserTabsState, chatId: string) =>
  paneTabs(state, chatId).some((tab) => isMarked(tab, state));

/** What the agent strip says about a tab, or null when it says nothing (no agent, one that is idle, or the person dismissed "stopped"). */
export type DriveSpec = { mode: "working"; action?: string } | { mode: "stopped" };
export function driveOf(
  tab: BrowserTabState,
  state: Pick<BrowserTabsState, "stopped" | "dismissed">,
): DriveSpec | null {
  const agent = tab.agent;
  if (!agent) return null;
  if (agent.stopped || state.stopped[tab.tabId])
    return state.dismissed[tab.tabId] ? null : { mode: "stopped" };
  return agent.busy ? { mode: "working", ...(agent.action ? { action: agent.action } : {}) } : null;
}

/**
 * Stops what drives a tab, from its strip. This is the engine's own Stop of the agent's chat (`stopTurn`): an agent's, which also stops the
 * agents below it, or a main chat's reply, which stops only that reply. It is given the chat id of the agent in the tab, not the id of the
 * chat whose pane shows the tab (the same, for the chat's own agent). The tab stays; the strip says "stopped" at once.
 * A chat that is already being stopped (by its own Stop, say) is stopped as far as the person is concerned: no warning; an agent below
 * it being stopped is not the same, and is a refusal. An answer of `false` means nothing was running (the reply ended before the click):
 * nothing was stopped, so the strip is left to say what the main process says, with no mark of a stop and no warning.
 */
export async function stopAgentTab(
  store: Pick<BrowserTabs, "dispatch">,
  stopAgent: (agentChatId: string) => Promise<unknown>,
  tab: { tabId: string; agent: { chatId: string } },
): Promise<{ ok: true } | { ok: false; error: unknown }> {
  try {
    if ((await stopAgent(tab.agent.chatId)) === false) return { ok: true };
  } catch (error) {
    // Only this one means the agent asked about is being stopped. ("An agent below this chat is already stopping" means this one was
    // refused: it is not stopped.) The IPC wrapper before the engine's words does not matter.
    const said = String((error as Error | undefined)?.message || error);
    if (!/(^|: )This chat is already stopping\.$/.test(said)) return { ok: false, error };
  }
  store.dispatch({ type: "stopped", tabId: tab.tabId, agent: tab.agent.chatId });
  return { ok: true };
}

/** What a store needs from the main process's browser API. */
export type BrowserTabsSource = {
  onEvent(callback: (event: BrowserEvent) => void): () => void;
  /** Every tab now open, whichever chat's. */
  tabs?(): Promise<BrowserTabState[]>;
  /** The icons the tabs have now. */
  icons?(): Promise<{ chatId: string; tabId: string; pixels: Uint8Array | null }[]>;
};
export type BrowserTabs = ReturnType<typeof createBrowserTabs>;
/** The window's one holder of tab state. Listeners hear only real changes, so a pane re-renders when something it shows moved. */
export function createBrowserTabs() {
  let state = emptyTabs;
  let source: BrowserTabsSource | null = null;
  const listeners = new Set<() => void>();
  const dispatch = (action: BrowserTabsAction) => {
    const next = reduceTabs(state, action);
    if (next === state) return;
    state = next;
    for (const listener of Array.from(listeners)) listener();
  };
  const listed = async () => {
    const list = (await source?.tabs?.()) ?? [];
    const tabs = Array.isArray(list) ? list : [];
    dispatch({ type: "list", tabs });
    return tabs;
  };
  return {
    getState: () => state,
    dispatch,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Feeds the store from the main process: what it says from now on, and the tabs already open. Returns the way to stop. */
    connect(from: BrowserTabsSource) {
      source = from;
      const off = from.onEvent((event) => dispatch({ type: "event", event }));
      listed().catch(() => {});
      void from
        .icons?.()
        .then((icons) => Array.isArray(icons) && dispatch({ type: "icons", icons }))
        .catch(() => {});
      return off;
    },
    /**
     * Puts a chat's pane on the tab a call made or opened in. The tab may not have been described yet: the pick holds, the main process is
     * asked once, and a tab it does not list (it closed meanwhile) is not waited for.
     */
    show(chatId: string, tabId: string) {
      dispatch({ type: "pick", chatId, tabId });
      if (!state.awaited[tabId]) return;
      void listed()
        .catch(() => [])
        .then(() => {
          if (state.awaited[tabId]) dispatch({ type: "unpick", chatId, tabId });
        });
    },
  };
}

/**
 * Which chats' browser tabs to close when the engine says a chat was deleted. The first "deleted" event is the scheduled delete: the chat
 * is gone from the list but Undo can bring it back, with its page, so nothing is closed. The second is the removal itself, and names every
 * chat that went with it.
 */
export function tabsToClose(event: {
  chatId: string;
  pending?: boolean;
  removed?: string[];
}): string[] {
  if (event.pending) return [];
  return [...new Set([event.chatId, ...(event.removed ?? [])])];
}

/** What the removal of chats takes with it: their tabs, here and in the main process. (A scheduled delete that Undo can reverse closes nothing: `tabsToClose`.) */
export function closeChatTabs(
  store: Pick<BrowserTabs, "dispatch">,
  browser: { close(chatId: string): Promise<unknown> } | undefined,
  event: Parameters<typeof tabsToClose>[0],
) {
  for (const id of tabsToClose(event)) {
    browser?.close(id).catch(() => {});
    store.dispatch({ type: "chat-gone", chatId: id });
  }
}
