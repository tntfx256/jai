import * as React from "react";
import { deviceShape, rotateDevice, type DeviceChoice } from "../../../src/browser-devices.ts";
import type { BarDevice, DeviceBarProps } from "./BrowserDevice";
import { Ban, Globe, TriangleAlert, X } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { OVERLAY, anyOf } from "./overlays";
import {
  BrowserPane,
  EvictedNotice,
  LINK_HERE,
  NoticeStrip,
  TABS_FULL,
  type PageAction,
  type PageKind,
} from "./BrowserPane";
import { PAGE_DIALOG_GUARD_MS, PageDialog } from "./BrowserPageDialog";
import type { CookiesAPI } from "./BrowserImportSheet";
import { useBrowserSheets } from "./BrowserSheets";
import { SEARCH_ENGINE, useAddressRows, type HistoryAPI } from "./addressList";
import { cornerColours, innerRadius, reachesBottom } from "./browserCorners";
import { benchEnd, benchStart } from "./bench";
import { cleanIpcErrorMessage } from "./attachmentHelpers";
import { addRef, newRefId } from "./refStore";
import type { PickState } from "./BrowserPane";
import {
  MAX_TABS,
  cleanText,
  closedStatus,
  driveOf,
  isMarked,
  nextAfterClose,
  paneTabs,
  selectTab,
  stopAgentTab,
  type BrowserEvent,
  type BrowserTabState,
  type BrowserTabs,
  type ClosedPage,
  type DriveSpec,
  type PageDialogState,
} from "./browserTabs";
import { visible } from "./visible";

/**
 * The Browser pane in the app: BrowserPane (the design's component, drawn as the boards draw it) with real state. The page is a native view
 * the main process lays over the rectangle this component measures. Nothing is drawn inside that rectangle; while a dialog, menu or the
 * Spotlight is open the view is hidden and an image of the page takes its place.
 */

export type { BrowserEvent, BrowserTabState } from "./browserTabs";
export type BrowserCommand =
  | "back"
  | "forward"
  | "reload"
  | "stop"
  | "location"
  | "new-tab"
  | "toggle-browser"
  | "toggle-files"
  | "toggle-terminal"
  | "notifications";
/**
 * What covers the pane's page area, as the main process reads it when a page's dialog arrives: nothing; JAI's own card for that dialog; a menu or
 * a toast over part of the page; or an app modal (a dialog) over the whole window. Only a modal makes a dialog quiet.
 */
export type PageCover = "none" | "page-dialog" | "floating" | "modal";
/** What the pane asks of the main process. Every call names the chat whose set of tabs it is about and, where it is about a tab, the tab's id. */
export type BrowserAPI = {
  /** A link from the chat. `full`: the set holds its ten tabs, so it opened in the tab on show. */
  open(
    chatId: string,
    url: string,
  ): Promise<{ ok: boolean; reason?: string; tabId?: string; full?: true }>;
  /** An empty tab (or the empty one on show). "full": the set holds its ten tabs. */
  newTab(chatId: string): Promise<{ ok: boolean; tabId?: string; reason?: string }>;
  /** An address typed: in a tab, or (`null`) in a tab it makes. */
  go(
    chatId: string,
    text: string,
    tabId: string | null,
  ): Promise<{ ok: boolean; reason?: string; scheme?: string; tabId?: string }>;
  /** Reload answers "busy" for a page that gave itself up and cannot come back now: every place is held by a chat that works. */
  nav(
    chatId: string,
    action: "back" | "forward" | "reload" | "stop" | "dismiss" | "proceed" | "popup",
    tabId: string,
  ): Promise<void | "busy">;
  /** Without a tab: every tab of a chat that is gone. */
  close(chatId: string, tabId?: string): Promise<void>;
  /** Every tab now open, whichever chat's. */
  tabs?(): Promise<BrowserTabState[]>;
  /** The icons the tabs have now. */
  icons?(): Promise<{ chatId: string; tabId: string; pixels: Uint8Array | null }[]>;
  /** The person's answer to the card of a page's alert or confirm: OK or Cancel, and whether they stopped the page's dialogs. */
  answerDialog?(
    chatId: string,
    tabId: string,
    id: string,
    accept: boolean,
    stopMore: boolean,
    choice?: number,
  ): Promise<boolean>;
  /**
   * The pane's own quiet answer to a card it could not draw (an app modal is open over the page): not the person's answer. The main process
   * answers the page as it does a hidden tab's, never moves the keyboard and does not count the dialog as one the person was asked.
   */
  answerDialogQuietly?(chatId: string, tabId: string, id: string): Promise<boolean>;
  still(chatId: string, tabId: string): Promise<string | null>;
  /** Draws a tab as a device, or (`null`) at the pane's size. */
  device?(chatId: string, tabId: string, choice: DeviceChoice | null): Promise<boolean>;
  /** Point at an Element in a person's tab: on, or off. On is refused with the reason while there is no page or it loads; an agent working in the tab does not stop it. */
  point?(chatId: string, tabId: string, on: boolean): Promise<{ ok: boolean; reason?: string }>;
  /** A key of pointing pressed in the pane: ↑ ↓ to the parent or child, Return to pick, Escape to stop. */
  pointKey?(chatId: string, tabId: string, key: "up" | "down" | "enter" | "escape"): Promise<void>;
  menu(
    chatId: string,
    options: { x: number; y: number },
    tabId: string | null,
  ): Promise<"import" | null>;
  /** Importing a Chrome profile's cookies: what there is to import from, a scan, the import, Cancel and its progress. */
  cookies?: CookiesAPI;
  /** The pages visited, for the list under the address field: one list for every chat and tab. Without it the field has no list. */
  history?: HistoryAPI;
  viewport(payload: {
    chatId: string | null;
    /** The tab to show at `rect`; none while the pane shows no tab. */
    tabId: string | null;
    rect: { x: number; y: number; width: number; height: number } | null;
    /** The radius of the container's bottom corners (0 where the page's bottom is square), and the two colours they are drawn in. */
    radius?: number;
    background?: string;
    ground?: string;
    hairline?: string;
    /** The address of the tab on show is being typed: a page that takes the keyboard from it is made to give it back. */
    editing?: boolean;
    visible: boolean;
    still: boolean;
    /** What covers the page area. A pane that does not say is read as "none". */
    cover?: PageCover;
  }): void;
  onEvent(callback: (event: BrowserEvent) => void): () => void;
  onCommand(callback: (command: BrowserCommand) => void): () => void;
  onKey(callback: (key: { key: string; shift: boolean }) => void): () => void;
};

/** JAI's own card for a page's dialog: a plain element in the page area (BrowserPageDialog), told from an app modal by this attribute. */
const pageDialogCard = OVERLAY.pageDialog;
/**
 * Dialogs cover the whole window, so the page is hidden for as long as they are open. The page's own card is a
 * `[role="alertdialog"]` too, and is not one of these: it covers the page area only, and the page it asks for is not "someone else's business"
 * (it would make the tab count as busy elsewhere, and the next dialog of the same page would be answered quietly).
 */
const modal = anyOf(
  ...[OVERLAY.dialogContent, OVERLAY.dialogShade, OVERLAY.alert, OVERLAY.alertShade].map(
    (selector) => `${selector}:not(${pageDialogCard})`,
  ),
);
/** Menus, popovers and toasts cover the page only where they overlap it. */
const floating = anyOf(
  OVERLAY.dropdownMenu,
  OVERLAY.dropdownSubMenu,
  OVERLAY.contextMenu,
  OVERLAY.contextSubMenu,
  OVERLAY.popover,
  OVERLAY.menu,
  ".undo-toast",
  ".nt-stack",
  ".br-suggest",
);

/** Whether a dialog is open now: one of the sheets and questions that cover the whole window, which the page must not show through. */
const dialogOpen = () => typeof document !== "undefined" && visible(modal) !== null;

/** What covers the page area now. Anything but `none` swaps the native view for a still; the main process reads `modal` when a dialog arrives. */
function coverOf(page: HTMLElement | null): PageCover {
  if (visible(modal)) return "modal";
  if (visible(pageDialogCard)) return "page-dialog";
  if (!page) return "none";
  const area = page.getBoundingClientRect();
  for (const element of document.querySelectorAll(floating)) {
    const box = element.getBoundingClientRect();
    if (
      box.width > 0 &&
      box.height > 0 &&
      box.left < area.right &&
      box.right > area.left &&
      box.top < area.bottom &&
      box.bottom > area.top
    )
      return "floating";
  }
  return "none";
}

const frames = (count: number) =>
  new Promise<void>((resolve) => {
    const step = (left: number) =>
      left <= 0 ? resolve() : requestAnimationFrame(() => step(left - 1));
    step(count);
  });
/** How long the image stays after the view is shown again, so the page is never seen blank in between. */
const holdMs = 200;

function toHex(color: string): string | undefined {
  const match = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(color);
  return match
    ? "#" +
        [match[1], match[2], match[3]]
          .map((part) => Number(part).toString(16).padStart(2, "0"))
          .join("")
    : undefined;
}
function themeBackground(): string | undefined {
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;width:0;height:0;background:var(--inset)";
  document.body.appendChild(probe);
  const color = toHex(getComputedStyle(probe).backgroundColor);
  probe.remove();
  return color;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
};
const titleOf = (tab: BrowserTabState | null, empty: string) =>
  tab ? cleanText(tab.title || hostOf(tab.url), 80) || empty : empty;
/** Said when a page cannot be loaded because every place is held by a chat that works (an address typed, or Reload). */
const BUSY = "Every browser tab is in use. Try again in a moment.";
/** What the pointing strip says of every element: its text is page content, and it goes to the model with the message. */
const PAGE_TEXT_GOES = "Its text goes to the chat’s model as page content.";
/**
 * Whether a key belongs to what has the keyboard, not to pointing: a field (typing), and for Return also a button or a link (pressing it),
 * and anything inside a dialog, a menu, a list or a sheet that is open (they have their own Esc).
 */
export const keyIsTheirs = (key: "escape" | "enter" | "up" | "down") => {
  const at = document.activeElement as HTMLElement | null;
  // The pointer button keeps the keyboard after it is clicked (hovering the page does not take it): Return there picks, it does not turn
  // pointing off.
  if (!at || at === document.body || at.closest(".br-point")) return false;
  if (at.isContentEditable || /^(input|textarea|select)$/i.test(at.tagName)) return true;
  if (
    at.closest(
      anyOf(OVERLAY.dialog, OVERLAY.alert, OVERLAY.menu, OVERLAY.listbox, OVERLAY.pageDialog),
    )
  )
    return true;
  return key === "enter" && /^(button|a)$/i.test(at.tagName);
};
const isNavCommand = (command: string): command is "back" | "forward" | "reload" | "stop" =>
  command === "back" || command === "forward" || command === "reload" || command === "stop";

type Notice = { kind: string; text: string };
type Props = {
  chatId: string;
  /** The window's tabs. */
  tabs: BrowserTabs;
  /** Stops what drives a tab: the engine's own Stop of that chat (an agent's, or a main chat's reply), given the chat id of the agent in it. The strip's Stop calls it. */
  stopAgent: (agentChatId: string) => Promise<unknown>;
  /** What the app calls an agent (its title), for the mark and the strip of the tab it works in; none when it knows none. */
  agentName?: (chatId: string) => string | undefined;
  /** Rises each time Open Location is chosen: the address field takes the keyboard. */
  locationRequest: number;
  /** Rises each time New Tab is chosen (⌘T): what "+" does. */
  newTabRequest?: number;
};

export function BrowserHost({
  chatId,
  tabs: store,
  stopAgent,
  agentName,
  locationRequest,
  newTabRequest = 0,
}: Props) {
  // Read once: the preload's bridge hands out a new object on every access, and an effect that depended on it would restart on every render.
  const api = React.useMemo(() => window.jai.browser as BrowserAPI, []);
  // The Import Cookies sheet is held above the pane (BrowserSheets): the pane is made again when a chat is switched and across
  // the dock threshold, and a sheet that it held would go with it. Where none is mounted above, there is none to offer.
  const sheets = useBrowserSheets();
  const historyApi = React.useMemo(() => api.history, [api]);
  const listId = React.useId();
  const tabsState = React.useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const strip = React.useMemo(() => paneTabs(tabsState, chatId), [tabsState, chatId]);
  const [notices, setNotices] = React.useState<Record<string, Notice>>({});
  const stoppingRef = React.useRef(new Set<string>());
  // The address being typed, and which tab's it is ("" in the empty pane): it shows only while that tab is on show.
  // `typed`: the person has changed the text since the edit began (the address it began with is not something to search for).
  const [editing, setEditing] = React.useState<{
    id: string;
    value: string;
    typed?: boolean;
  } | null>(null);
  // An address typed in the empty pane is on its way: no tab takes the view before the one it makes.
  const [sending, setSending] = React.useState(false);
  const [online, setOnline] = React.useState(() => navigator.onLine);
  const [progress, setProgress] = React.useState(0);
  const [still, setStill] = React.useState<string | null>(null);
  // A pane that is made while a dialog is open (a sheet held above it, a chat switched under it) starts with its view stood down for the
  // still: the first frame tells the main process so, and the page's view is never shown over the dialog for the moment it takes to see it.
  const [hidden, setHidden] = React.useState(dialogOpen);
  const [overlay, setOverlay] = React.useState(dialogOpen);
  // What is drawn of the pages the main process closed to save memory, by tab (see `closedStatus`). Which page is closed is the main
  // process's to say, and its last view is the main process's to give, so this is only a copy: a pane that is mounted again asks for both.
  const [closed, setClosed] = React.useState<Record<string, ClosedPage>>({});
  const slot = React.useRef<HTMLDivElement | null>(null);
  const hiddenRef = React.useRef(false);
  hiddenRef.current = hidden;
  // The page being loaded again, behind the last view of it: its view stays hidden until its document is ready (`reviving` goes).
  const holdRef = React.useRef(false);

  // The tab on show ("" for none: the empty page), as the window's store says. While an address is typed in the empty pane, and until it has
  // been sent, that is what stays on show: an agent's new tab does not take the view from under it.
  // (A tab they pick meanwhile, or a link's, does.)
  const inEmpty = (editing?.id === "" || sending) && !tabsState.picked[chatId];
  const selectedId = inEmpty ? "" : selectTab(tabsState, chatId);
  const tab: BrowserTabState | null = tabsState.tabs[selectedId] ?? null;
  const agent = tab?.agent ?? null;
  // A page that asked a dialog and waits: the first of the tab on show is drawn as a card over it, one at a time. The main process
  // sends a dialog only while this pane shows the tab, and answers it quietly when the pane goes, so the card is never for a tab not on show.
  const cardDialog: PageDialogState | undefined = tabsState.dialogs[selectedId]?.[0];
  const field = editing && editing.id === selectedId ? editing.value : null;
  // Not while a page's dialog is up: the list drops over the card. What is typed is listed again once the card is gone.
  const addresses = useAddressRows(
    cardDialog ? undefined : historyApi,
    field,
    editing?.typed === true,
  );
  // The main process is told while the address is being typed: a page that takes the keyboard (an agent's) is made to give it back.
  const typingRef = React.useRef(false);
  typingRef.current = field !== null;
  const selectedRef = React.useRef(selectedId);
  selectedRef.current = selectedId;
  // Point at an Element: what the strip says in each tab that is pointing (the main process says when it starts and ends).
  const [picks, setPicks] = React.useState<Record<string, PickState>>({});
  /** How many elements each tab's pointing has added: pointing goes on after a pick, and the strip counts them. */
  const [added, setAdded] = React.useState<Record<string, number>>({});
  // Hiding the pane ends pointing, and what says so arrives while nothing listens: it starts again from off.
  React.useEffect(
    () => () => {
      setPicks({});
      setAdded({});
    },
    [],
  );
  const pointing = picks[selectedId];
  const togglePoint = React.useCallback(() => {
    if (!api.point || !selectedId) return;
    const on = !picks[selectedId];
    void api.point(chatId, selectedId, on).then(
      (answer) => {
        if (!answer.ok && answer.reason && answer.reason !== "closed")
          setNotices((current) => ({
            ...current,
            [selectedId]: { kind: "blocked", text: answer.reason! },
          }));
      },
      () => {},
    );
  }, [api, chatId, selectedId, picks]);
  const stopPointing = React.useCallback(() => {
    if (api.point && selectedId) void api.point(chatId, selectedId, false).catch(() => {});
  }, [api, chatId, selectedId]);
  // While the tab on show is pointing: Esc, Return and ↑ ↓ are pointing's, unless what has the keyboard takes them (`keyIsTheirs`).
  // ⇧⌘C turns pointing on and off while the pane is shown.
  React.useEffect(() => {
    if (!api.point) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.metaKey &&
        event.shiftKey &&
        !event.altKey &&
        !event.ctrlKey &&
        event.key.toLowerCase() === "c"
      ) {
        event.preventDefault();
        togglePoint();
        return;
      }
      if (!pointing || event.metaKey || event.ctrlKey || event.altKey) return;
      const key = ({ Escape: "escape", Enter: "enter", ArrowUp: "up", ArrowDown: "down" } as const)[
        event.key as "Escape" | "Enter" | "ArrowUp" | "ArrowDown"
      ];
      // After every other handler (the bubble phase): one that took the key (an open list, a sheet, a dialog) keeps it.
      if (!key || event.defaultPrevented || keyIsTheirs(key)) return;
      event.preventDefault();
      if (key === "escape") stopPointing();
      else void api.pointKey?.(chatId, selectedId, key).catch(() => {});
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [api, chatId, selectedId, pointing, togglePoint, stopPointing]);
  // A tab that is no longer on show, or a pane that goes (another chat), stops pointing.
  React.useEffect(() => {
    if (!api.point || !selectedId) return;
    const tab = selectedId;
    return () => {
      void api.point?.(chatId, tab, false).catch(() => {});
    };
  }, [api, chatId, selectedId]);
  // The person's answer to a card: it goes at once, and the main process answers the page. Taken once: the dialog is not here to answer twice.
  const answerPage = (
    dialog: PageDialogState,
    accept: boolean,
    stopMore: boolean,
    choice?: number,
  ) => {
    store.dispatch({ type: "answered", tabId: selectedId, id: dialog.id });
    // A certificate card's answer carries the certificate chosen; a page's dialog, only its answer.
    const sent =
      choice === undefined
        ? api.answerDialog?.(chatId, selectedId, dialog.id, accept, stopMore)
        : api.answerDialog?.(chatId, selectedId, dialog.id, accept, stopMore, choice);
    void sent?.catch(() => {});
  };
  // A dialog that comes while an app modal is open (one that opened in the same frame, which the main process had not heard of yet, or a
  // queued one that reaches the front under a modal) is not for the person to answer from behind it: the page is answered quietly, as it
  // would be if the main process had known. That is the pane's own answer, not the person's: it goes through its own call, so the main
  // process neither gives the keyboard to the page behind the modal nor counts the dialog as one the person was asked. A modal that opens
  // after the card is up changes nothing: the card stays held, and this runs only for a card that has just come to the front.
  const quietPage = (dialog: PageDialogState) => {
    store.dispatch({ type: "answered", tabId: selectedId, id: dialog.id });
    void api.answerDialogQuietly?.(chatId, selectedId, dialog.id)?.catch(() => {});
  };
  const cardId = cardDialog?.id;
  React.useEffect(() => {
    if (cardDialog && visible(modal)) quietPage(cardDialog);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardId]);
  // What a tab says to the person (a refusal, a pop-up) is told only while the pane is open, and kept with the tab it is about.
  React.useEffect(() => {
    return api.onEvent((event: BrowserEvent) => {
      // They pressed in the page that is on show: the keyboard is the page's, and an address they were typing is given up (as it was when
      // the page took the keyboard from the field).
      if (
        event.type === "pressed" &&
        event.chatId === chatId &&
        event.tabId === selectedRef.current
      )
        setEditing(null);
      // A pop-up of the person's page opened as a tab, or closed itself: that tab, or its page again, is the one on show.
      if (event.type === "show" && event.chatId === chatId && store.getState().tabs[event.tabId])
        store.show(chatId, event.tabId);
      if (event.type === "point") {
        const { tabId } = event;
        setPicks((current) => {
          if (!event.on) {
            setAdded((count) => {
              if (!(tabId in count)) return count;
              const { [tabId]: _done, ...left } = count;
              return left;
            });
            if (!(tabId in current)) return current;
            const { [tabId]: _gone, ...rest } = current;
            return rest;
          }
          const next: PickState = event.refused
            ? { kind: "refused", reason: event.refused }
            : event.hover
              ? { kind: "hover", label: event.hover, signedIn: PAGE_TEXT_GOES }
              : { kind: "ready" };
          return { ...current, [tabId]: next };
        });
      }
      // The element goes to the chat this pane belongs to, as one more reference above the composer's text.
      if (event.type === "pointed" && store.getState().tabs[event.tabId]) {
        // Pointing goes on: the strip asks for the next one and counts what was added.
        const { tabId } = event;
        setAdded((count) => ({ ...count, [tabId]: (count[tabId] ?? 0) + 1 }));
        setPicks((current) =>
          tabId in current ? { ...current, [tabId]: { kind: "ready" } } : current,
        );
      }
      if (event.type === "pointed" && store.getState().tabs[event.tabId])
        addRef(chatId, { id: newRefId(), kind: "element", ...event.element } as Parameters<
          typeof addRef
        >[1]);
      if (event.type !== "notice" || event.chatId !== chatId) return;
      const { tabId, kind, text } = event;
      if (store.getState().tabs[tabId])
        setNotices((current) => ({ ...current, [tabId]: { kind, text } }));
    });
  }, [api, chatId, store]);
  const setNotice = React.useCallback((id: string, next: Notice | null) => {
    setNotices((current) => {
      if (next) return { ...current, [id]: next };
      if (!(id in current)) return current;
      const rest = { ...current };
      delete rest[id];
      return rest;
    });
  }, []);
  const notice = notices[selectedId] ?? null;
  React.useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(selectedId, null), 10000);
    return () => clearTimeout(timer);
  }, [notice, selectedId, setNotice]);
  React.useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    // It may have changed while the pane was hidden and nothing listened.
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  // A link that had to open in the tab on show, as the set is full: said there, once.
  const full = tabsState.full;
  React.useEffect(() => {
    if (!full || full !== selectedId) return;
    setNotice(full, { kind: "full", text: LINK_HERE });
    store.dispatch({ type: "full", tabId: null });
  }, [full, selectedId, setNotice, store]);
  // Another tab is another page: an address typed for the tab that went is dropped.
  React.useEffect(
    () => setEditing((current) => (current && current.id !== selectedId ? null : current)),
    [selectedId],
  );

  // A refusal said about an address goes when the Blocked page does. (A page's own refused link is said while the page stays.)
  const wasBlocked = React.useRef({ id: selectedId, blocked: false });
  React.useEffect(() => {
    const was = wasBlocked.current;
    if (was.id === selectedId && was.blocked && tab?.page !== "blocked")
      setNotices((current) => {
        if (current[selectedId]?.kind !== "blocked") return current;
        const rest = { ...current };
        delete rest[selectedId];
        return rest;
      });
    wasBlocked.current = { id: selectedId, blocked: tab?.page === "blocked" };
  }, [selectedId, tab?.page]);
  const page: PageKind = !tab ? "empty" : tab.page === "failed" && !online ? "offline" : tab.page;

  // A page closed to save memory: the notice stays as long as the page is gone (it is not one of `notices`, which end after ten seconds and
  // can be dismissed), and the last view of the page stays until its document is ready again. The main process says both (`evicted`, then
  // `reviving`), so a pane that is mounted again in the middle of it (the chat was switched away from and back, or the pane was closed and
  // opened) finds the page still closed, and still holds the page's own view back.
  const keptHere = closed[selectedId];
  const status = tab ? closedStatus(tab, keptHere, online) : null;
  const holding = status !== null && status !== "back";
  holdRef.current = holding;
  const attached = (page === "page" || page === "loading") && !holding;
  // Whether the page's last view is wanted: the page is closed, or loading again (a certificate page is a page of its own, not that).
  const closedNow = status !== null && status !== "back";
  const forget = React.useCallback(
    (key: string) =>
      setClosed((current) => {
        if (!(key in current)) return current;
        const rest = { ...current };
        delete rest[key];
        return rest;
      }),
    [],
  );
  // The page is closed, or this pane came while it was: ask for its last view. Closed again at the same address while a copy is still
  // here (the reload was stopped, or the page was given up again within the hold), the copy stays: what the main process answers may
  // be less, and never more than what was seen.
  React.useEffect(() => {
    if (!closedNow) return;
    let live = true;
    const key = selectedId;
    const url = tab?.url ?? "";
    setClosed((current) =>
      current[key] && current[key].url === url
        ? current
        : { ...current, [key]: { image: undefined, url } },
    );
    void api
      .still(chatId, key)
      .catch(() => null)
      .then((image) => {
        if (!live) return;
        setClosed((current) =>
          current[key]
            ? { ...current, [key]: { ...current[key], image: image || current[key].image || null } }
            : current,
        );
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closedNow, selectedId, api]);
  // What is kept for a page that went another way (an address typed, a certificate page) is dropped.
  React.useEffect(() => {
    if (keptHere && status === null) forget(selectedId);
  }, [keptHere, status, selectedId, forget]);
  // The page is back (its document is ready): the last view stays a moment under it, so the page is never seen blank in between.
  React.useEffect(() => {
    if (status !== "back") return;
    // The notice, and the button that had the keyboard, are gone: it goes to the tab on show, unless the person put it somewhere else.
    if (!document.activeElement || document.activeElement === document.body) focusSelectedTab();
    let cancelled = false;
    const timer = setTimeout(() => {
      void frames(2).then(() => {
        if (!cancelled) forget(selectedId);
      });
    }, holdMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, selectedId, forget]);

  // The loading bar: it eases toward the end and completes when the page does. The main process does not report how far a load has got.
  React.useEffect(() => {
    if (!tab?.loading) {
      setProgress(0);
      return;
    }
    setProgress(12);
    const timer = setInterval(() => setProgress((value) => value + (88 - value) * 0.12), 200);
    return () => clearInterval(timer);
  }, [tab?.loading, tab?.url]);

  // Where the page is, every frame it moves (a ResizeObserver does not see a box that moves without resizing), and whether something covers it.
  React.useEffect(() => {
    let frame = 0,
      last = "",
      background = themeBackground(),
      colours = cornerColours(),
      radius = 0;
    // The container's corner radius and the page and corner colours come from the theme: read at the start and when it changes, not on every frame.
    const readTheme = () => {
      background = themeBackground();
      colours = cornerColours();
      radius = innerRadius(slot.current?.closest(".ws-inspector-body") ?? null);
    };
    readTheme();
    const observer = new MutationObserver(readTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-theme-revision", "class"],
    });
    const tick = () => {
      if (typeof __JAI_BENCH__ !== "undefined" && __JAI_BENCH__) benchStart("BrowserHost.tick");
      const element = slot.current;
      if (element) {
        const box = element.getBoundingClientRect();
        const cover = coverOf(element);
        // Inset by the container's hairline, which is drawn in the DOM and must not be covered. The view is square; the main process puts two
        // small views over its bottom corners, drawn as the container's (radius, in `ground` and `hairline`), where nothing is under the page.
        const payload = {
          chatId,
          tabId: selectedRef.current || null,
          rect: {
            x: box.left + 1,
            y: box.top,
            width: Math.max(0, box.width - 2),
            height: Math.max(0, box.height - 1),
          },
          radius: reachesBottom(element) ? radius : 0,
          background,
          ...colours,
          editing: typingRef.current,
          visible: true,
          still: hiddenRef.current || holdRef.current,
          cover,
        };
        const key = JSON.stringify(payload);
        if (key !== last) {
          last = key;
          api.viewport(payload);
        }
        const covered = cover !== "none";
        setOverlay((current) => (current === covered ? current : covered));
      }
      if (typeof __JAI_BENCH__ !== "undefined" && __JAI_BENCH__) benchEnd("BrowserHost.tick");
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      api.viewport({ chatId: null, tabId: null, rect: null, visible: false, still: false });
    };
  }, [api, chatId]);

  // Swapping the view for a still: capture, show the image, wait two frames, then hide the view. Back: show the view, keep the image a moment, then drop it.
  React.useEffect(() => {
    if (!attached && !hiddenRef.current) {
      setStill(null);
      // A closed page loading again is held behind its last view, which is drawn. A dialog that is open while it is held is open when the
      // hold ends too, and the page's view must not be shown over it for the moment it takes to ask for an image: the pane stands down for
      // the dialog now, as it would for a page that was on show, and the last view is what shows through.
      if (overlay && holdRef.current) setHidden(true);
      return;
    }
    let cancelled = false,
      timer: ReturnType<typeof setTimeout> | undefined;
    if (overlay) {
      void (async () => {
        const image = await api.still(chatId, selectedRef.current).catch(() => null);
        if (cancelled) return;
        setStill(image);
        await frames(2);
        if (!cancelled) setHidden(true);
      })();
    } else if (hiddenRef.current || still) {
      setHidden(false);
      timer = setTimeout(() => {
        void frames(2).then(() => {
          if (!cancelled) setStill(null);
        });
      }, holdMs);
    }
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overlay, attached, selectedId, api]);

  const first = React.useRef(locationRequest);
  const firstNew = React.useRef(newTabRequest);
  // Asked while this pane was hidden means asked of another chat's: a pane shown again starts from what has been asked so far.
  React.useEffect(() => {
    first.current = locationRequest;
    firstNew.current = newTabRequest;
  }, []);

  // Open Location: the field of the tab on show takes the keyboard with its address selected (the empty page's, with no tab on show).
  React.useEffect(() => {
    if (locationRequest === first.current) return;
    first.current = locationRequest;
    startEditing();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locationRequest]);

  // New Tab (⌘T) does what "+" does.
  React.useEffect(() => {
    if (newTabRequest === firstNew.current) return;
    firstNew.current = newTabRequest;
    void openNewTab();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newTabRequest]);

  // Back, Forward, Reload and Stop Loading from the menu bar act on the tab on show, as its own buttons do.
  React.useEffect(
    () =>
      api.onCommand((command) => {
        if (isNavCommand(command)) navigate(selectedRef.current, command);
      }),
    [api],
  );

  // Typing in a tab picks it, so nothing takes the view from under the text, nor when the typing ends (Return, Escape).
  function startEditing() {
    if (selectedId) store.dispatch({ type: "pick", chatId, tabId: selectedId });
    setEditing({ id: selectedId, value: tab?.url ?? "" });
  }
  const say = (text: string, kind = "address") => setNotice(selectedRef.current, { kind, text });
  const sayBusy = () => say(BUSY, "busy");
  // A nav action is sent to the tab it was asked of; Reload may say that the page cannot come back now.
  const navigate = (
    tabId: string,
    action: "back" | "forward" | "reload" | "stop" | "dismiss" | "proceed" | "popup",
  ): void => {
    if (!tabId) return;
    void api
      .nav(chatId, action, tabId)
      .then((result) => result === "busy" && sayBusy())
      .catch(() => {});
  };
  // `chosen`: the address of a row of the list; without it, the text as it was typed.
  const submit = async (chosen?: string) => {
    const text = chosen ?? field ?? "";
    setEditing(null);
    if (!text.trim()) return;
    const sent = selectedId || null;
    if (!sent) setSending(true);
    try {
      const result = await api.go(chatId, text, sent);
      // An address typed in the empty pane made a tab: it is the one on show, whether or not its page loads.
      if (!sent && result.tabId) store.show(chatId, result.tabId);
      setSending(false);
      if (result.ok) return;
      // The tab it was for may be gone from the pane by now: what is said goes to the tab on show.
      await frames(1);
      if (result.reason === "invalid") say("That can’t be opened or searched for.");
      // Every place for a page is held by a chat that works: there is no room to load it now.
      else if (result.reason === "busy") sayBusy();
      else if (result.reason === "full") say(TABS_FULL, "full");
      // The tab closed (it was idle, or its chat went) as the person pressed Return.
      else if (result.reason === "closed") say("That tab has closed.");
    } catch {
      setSending(false);
      say("That address could not be opened.");
    }
  };
  // A row of the address list: the search row (first, when the text reads as a search) searches for what was typed; a visited row opens.
  const choose = (index: number) => {
    if (addresses.search !== null && index === 0) return void submit();
    const row = addresses.rows[index - (addresses.search !== null ? 1 : 0)];
    if (row) void submit(row.url);
  };
  // Everything that changes the tab on show goes through here: any tab is the person's to steer, whoever works in it.
  const nav = (action: "back" | "forward" | "reload" | "stop" | "dismiss" | "proceed" | "popup") =>
    navigate(selectedId, action);
  const onPageAction = (action: PageAction) => {
    if (action === "again") nav("reload");
    else if (action === "back") nav("dismiss");
    else if (action === "safari" && tab?.url) void window.jai.openLinkWith?.(tab.url, "safari");
    else if (action === "import") sheets?.openImport();
    else if (action === "proceed") nav("proceed");
  };
  /** The bar of a tab drawn as a device: what it is, and the ways to change it, each asked of the main process. */
  const deviceBar = ((): DeviceBarProps | undefined => {
    const choice = tab?.device;
    if (!choice || !api.device) return undefined;
    const { width, height } = deviceShape(choice);
    const ask = (next: DeviceChoice | null) =>
      void api.device?.(chatId, selectedId, next).catch(() => {});
    return {
      device: "id" in choice ? choice.id : "custom",
      width,
      height,
      scale: tab.box?.scale ?? 1,
      reload: tab.reload,
      onDevice: (name: BarDevice | "") =>
        ask(name === "" ? null : name === "custom" ? { width, height } : { id: name }),
      onSize: (w, h) => ask({ width: w, height: h }),
      onRotate: () => ask(rotateDevice(choice)),
      onReload: () => nav("reload"),
    };
  })();
  const onNative = (anchor: HTMLElement) => {
    const box = anchor.getBoundingClientRect();
    void api
      .menu(chatId, { x: box.right, y: box.bottom + 2 }, selectedId || null)
      .then((choice) => {
        if (choice === "import") sheets?.openImport(anchor);
      })
      .catch(() => {});
  };
  // Stop is the agent's own Stop. The tab stays, and the person can use the page at once.
  const stop = (tabId: string, stopped: { chatId: string }) => {
    if (stoppingRef.current.has(tabId)) return;
    stoppingRef.current.add(tabId);
    store.dispatch({ type: "stopping", tabId, on: true });
    void stopAgentTab(store, stopAgent, { tabId, agent: stopped }).then((result) => {
      stoppingRef.current.delete(tabId);
      store.dispatch({ type: "stopping", tabId, on: false });
      // A stop that landed takes the earlier "could not be stopped" with it.
      if (result.ok)
        setNotices((current) => {
          if (current[tabId]?.kind !== "stop") return current;
          const rest = { ...current };
          delete rest[tabId];
          return rest;
        });
      else
        setNotice(tabId, {
          kind: "stop",
          text: `The agent could not be stopped: ${cleanIpcErrorMessage(result.error)}`,
        });
    });
  };
  // Who works in a tab: the chat's own agent (no name), or another, named by what the app calls it.
  const workerOf = (a: { chatId: string }) => {
    if (a.chatId === chatId) return { own: true };
    const name = cleanText(agentName?.(a.chatId), 80);
    return name ? { name } : {};
  };
  // "+" and ⌘T: an empty tab on show with its address field ready. The main process makes it, or says the set is full.
  const openingRef = React.useRef(false);
  const openNewTab = async () => {
    if (openingRef.current) return;
    openingRef.current = true;
    try {
      const { ok, tabId } = await api.newTab(chatId);
      if (ok && tabId) {
        setEditing({ id: tabId, value: "" });
        store.show(chatId, tabId);
      } else say(TABS_FULL, "full");
    } catch {
      /* the tab is not there, and nothing is shown for it */
    } finally {
      openingRef.current = false;
    }
  };
  /**
   * The person closes a tab from the strip (×, or Delete on it), whoever works in it: the main process closes it, which never stops an agent
   * (its turn goes on, and what it says next is the agent's to say), and it goes from the pane at once with what was kept for it. If it was on
   * show its right neighbour is, else its left, else the empty page.
   */
  const closeTab = (id: string) => {
    if (!tabsState.tabs[id]) return;
    const next = nextAfterClose(
      strip.map((entry) => entry.tabId),
      id,
      selectedId,
    );
    void api.close(chatId, id).catch(() => {});
    store.dispatch({ type: "close", chatId, tabId: id, next });
    setNotice(id, null);
    forget(id);
    setEditing((current) => (current && current.id === id ? null : current));
    stoppingRef.current.delete(id);
    focusSelectedTab();
  };
  // The strip is gone and so is the button that had the keyboard: it goes to the tab on show.
  const focusSelectedTab = () =>
    requestAnimationFrame(() =>
      slot.current
        ?.closest(".br-pane")
        ?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], .br-newtab')
        ?.focus(),
    );

  const tone =
    notice &&
    /^(download|blocked|permission|address|crashed|stop|busy|popup-held|app)$/.test(notice.kind)
      ? "warn"
      : "info";
  const noticeIcon =
    tone === "warn" ? (
      notice?.kind === "blocked" ? (
        <Ban size={14} aria-hidden="true" />
      ) : (
        <TriangleAlert size={14} aria-hidden="true" />
      )
    ) : (
      <Globe size={14} aria-hidden="true" />
    );
  const noticeStrip = notice && (
    <NoticeStrip
      tone={tone}
      icon={noticeIcon}
      action={
        <>
          {notice.kind === "popup-held" && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => {
                setNotice(selectedId, null);
                nav("popup");
              }}
            >
              Open It
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Dismiss"
            onClick={() => setNotice(selectedId, null)}
          >
            <X size={12} aria-hidden="true" />
          </Button>
        </>
      }
    >
      {notice.text}
    </NoticeStrip>
  );
  // From Stop until the agent has stopped the strip stays, saying so: the run ends (the main process says the agent is not working) a moment
  // before the report that it was stopped, and the strip would otherwise vanish and come back as "Agent stopped".
  const driveSpec: DriveSpec | null = !tab?.agent
    ? null
    : (driveOf(tab, tabsState) ?? (tabsState.stopping[selectedId] ? { mode: "working" } : null));
  const card = cardDialog ? (
    <PageDialog
      key={cardDialog.id}
      type={cardDialog.type}
      app={cardDialog.app}
      certificates={cardDialog.certificates}
      source={cardDialog.source}
      message={cardDialog.message}
      repeat={cardDialog.repeat}
      autoFocus={field === null}
      pageKeys={cardDialog.pageKeys}
      guardMs={PAGE_DIALOG_GUARD_MS}
      onAnswer={(accept, stopMore, choice) => answerPage(cardDialog, accept, stopMore, choice)}
    />
  ) : undefined;
  return (
    <>
      <BrowserPane
        tabs={strip.map((entry) => ({
          // One kind of tab, in the order they opened: each closes, and the mark is the only sign of an agent, while it works in the tab.
          id: entry.tabId,
          title: titleOf(entry, "New tab"),
          icon: tabsState.icons[entry.tabId],
          ...(entry.agent && isMarked(entry, tabsState) ? { working: workerOf(entry.agent) } : {}),
        }))}
        active={selectedId}
        newTab={{
          onNew: () => void openNewTab(),
          off: strip.length >= MAX_TABS ? TABS_FULL : undefined,
        }}
        page={holding ? "evicted" : card ? "still" : page}
        deviceBar={deviceBar}
        pageDialog={card}
        pick={pointing}
        pickAdded={added[selectedId] ?? 0}
        onPickDone={stopPointing}
        address={{
          url: tab?.url ?? "",
          security: tab?.security ?? "secure",
          loading: tab?.loading === true,
          progress,
          canBack: tab?.canGoBack ?? false,
          canForward: tab?.canGoForward ?? false,
          onBack: () => nav("back"),
          onForward: () => nav("forward"),
          onReload: () => nav("reload"),
          onStop: () => nav("stop"),
          onEdit: startEditing,
          onPoint: api.point ? togglePoint : undefined,
          input:
            field === null
              ? undefined
              : {
                  value: field,
                  onChange: (value) => setEditing({ id: selectedId, value, typed: true }),
                  onSubmit: () => void submit(),
                  onCancel: () => setEditing(null),
                  list: historyApi
                    ? {
                        id: listId,
                        open: addresses.open,
                        canOpen: addresses.rows.length > 0 || addresses.search !== null,
                        active: addresses.active,
                        onMove: addresses.move,
                        onClose: addresses.close,
                        onChoose: () => choose(addresses.active),
                        onRemove: () => addresses.remove(addresses.active),
                      }
                    : undefined,
                },
        }}
        drive={
          agent && driveSpec
            ? {
                ...driveSpec,
                ...workerOf(agent),
                id: selectedId,
                onStop: () => stop(selectedId, agent),
                onDismiss: () => {
                  store.dispatch({ type: "dismiss", tabId: selectedId });
                  focusSelectedTab();
                },
                stopping: Boolean(tabsState.stopping[selectedId]),
              }
            : undefined
        }
        notice={
          holding ? (
            <>
              <EvictedNotice
                still={Boolean(keptHere?.image)}
                status={status}
                onReload={() => nav("reload")}
              />
              {/* A page that is closed says why it is gone; that the page cannot come back now is said under it. */}
              {notice?.kind === "busy" && noticeStrip}
            </>
          ) : (
            noticeStrip
          )
        }
        suggest={
          addresses.open
            ? {
                id: listId,
                rows: addresses.rows,
                search:
                  addresses.search !== null
                    ? { text: addresses.search, engine: SEARCH_ENGINE }
                    : undefined,
                active: addresses.active,
                // Laid out at once and shown once the page's view has been swapped for its still: a page with no view has nothing to swap.
                ready: !attached || hidden,
                onChoose: choose,
                onRemove: addresses.remove,
              }
            : undefined
        }
        menu={{ onNative }}
        native={{
          slotRef: slot,
          still: status !== null ? (keptHere?.image ?? null) : hidden || still ? still : null,
          onSelectTab: (id: string) => store.dispatch({ type: "pick", chatId, tabId: id }),
          onCloseTab: closeTab,
          onPageAction,
          scheme: tab?.scheme,
          device: tab?.device,
          box: tab?.box,
          stageA: true,
          cookies: Boolean(sheets?.import),
        }}
      />
    </>
  );
}
