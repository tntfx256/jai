// Navigation is the browser's history: a push for a page over the tab (a chat, a new chat) or a sheet, a replace for a tab switch, `history.back()` for
// back. The native layer sends Android's back button to the web view's history (packages/mobile-native), so back needs nothing else.
import * as React from "react";
import type { Tab } from "@jai/phone-ui/parts";

/** A sheet held over a page: a step in the history while it is open, so the system's Back closes it before it leaves the page. */
export type SheetName =
  | "menu"
  | "model"
  | "rename"
  | "key"
  | "confirm"
  | "choice"
  | "erase"
  | "add"
  | "account";
const SHEETS: readonly string[] = [
  "menu",
  "model",
  "rename",
  "key",
  "confirm",
  "choice",
  "erase",
  "add",
  "account",
];
/** The pages over a tab: a chat and a new chat over Chats, Providers and Model over Settings. */
export type PageName = "new-chat" | "chat" | "providers" | "model" | "accounts";
const PAGES: readonly string[] = ["new-chat", "chat", "providers", "model", "accounts"];

/** `depth` is the entry's place in this app's history: 0 is the Chats tab, the app's home; a page, a sheet or another tab is above it. */
export type Page = {
  tab: Tab;
  page?: PageName;
  /** The chat a `chat` page shows. */
  chatId?: string;
  sheet?: SheetName;
  /** What the open sheet is about: a key sheet's provider, a confirmation's action, a choice's setting. */
  arg?: string;
  depth: number;
};

const initial: Page = { tab: "chats", depth: 0 };
let current: Page = initial;
const listeners = new Set<() => void>();
const fire = () => {
  for (const listener of listeners) listener();
};
/** Callers waiting for the system to finish a step back (a closed sheet) before they go on. */
const popWaiters: (() => void)[] = [];
/** The step back a closing sheet has asked for and the system has not finished: a second close joins it instead of going back again. */
let closing: Promise<void> | undefined;

const isPage = (value: unknown): value is Page => {
  const page = value as Page;
  return (
    typeof value === "object" &&
    value !== null &&
    ["chats", "planner", "settings"].includes(page.tab) &&
    (page.page === undefined || PAGES.includes(page.page)) &&
    (page.page !== "chat" || (typeof page.chatId === "string" && page.chatId !== "")) &&
    (page.sheet === undefined || SHEETS.includes(page.sheet)) &&
    (page.arg === undefined || typeof page.arg === "string") &&
    Number.isInteger(page.depth)
  );
};

/** Starts at the Chats tab, and follows the history from then on. Call once. A reload that left a sheet open comes back without it. */
export function startNavigation(): () => void {
  closing = undefined;
  popWaiters.length = 0;
  const saved = isPage(history.state) ? history.state : initial;
  current = saved.sheet
    ? { ...saved, sheet: undefined, arg: undefined, depth: Math.max(0, saved.depth - 1) }
    : saved;
  history.replaceState(current, "");
  const onPop = (event: PopStateEvent) => {
    current = isPage(event.state) ? event.state : initial;
    fire();
    for (const done of popWaiters.splice(0)) done();
  };
  window.addEventListener("popstate", onPop);
  return () => window.removeEventListener("popstate", onPop);
}

export const navigation = {
  get: (): Page => current,
  /** A page over the current tab: back returns to it. */
  openPage(page: "new-chat" | "providers" | "model" | "accounts") {
    current = { tab: current.tab, page, depth: current.depth + 1 };
    history.pushState(current, "");
    fire();
  },
  /** A Settings page from anywhere ("Add a model" on Chats): Settings is under it, so back goes there, and one more back goes home. */
  openSettingsPage(page: "providers" | "model" | "accounts") {
    if (current.tab !== "settings" || current.page) this.openTab("settings");
    this.openPage(page);
  },
  /** A chat over the current tab. */
  openChat(chatId: string) {
    current = { tab: current.tab, page: "chat", chatId, depth: current.depth + 1 };
    history.pushState(current, "");
    fire();
  },
  /**
   * The page in place of New chat (a new chat becoming its chat): back still goes where New chat's back went. False when the person
   * has left New chat meanwhile: nothing is replaced, so the page they went back to is not overwritten.
   */
  replaceWithChat(chatId: string): boolean {
    if (current.page !== "new-chat") return false;
    current = { tab: current.tab, page: "chat", chatId, depth: current.depth };
    history.replaceState(current, "");
    fire();
    return true;
  },
  /** A sheet over the page. */
  openSheet(sheet: SheetName, arg?: string) {
    if (current.sheet) return;
    current = {
      ...current,
      sheet,
      ...(arg !== undefined ? { arg } : {}),
      depth: current.depth + 1,
    };
    history.pushState(current, "");
    fire();
  },
  /** Closes the open sheet, and resolves when the history has stepped back, so what comes next starts from the page. */
  closeSheet(): Promise<void> {
    if (!current.sheet) return Promise.resolve();
    // Two taps before the system has stepped back are one close: a second step back would leave the page too.
    if (closing) return closing;
    closing = new Promise((resolve) => {
      popWaiters.push(() => {
        closing = undefined;
        resolve();
      });
      history.back();
    });
    return closing;
  },
  /**
   * A tab. Chats is home: reaching it goes back to the bottom of the history, so back from any tab or page ends at Chats and one more
   * back leaves the app. Another tab is one step above home, and a switch between tabs or from a page replaces that step.
   */
  openTab(tab: Tab) {
    if (tab === "chats") {
      if (current.depth > 0) history.go(-current.depth);
      else {
        current = { tab, depth: 0 };
        history.replaceState(current, "");
        fire();
      }
      return;
    }
    current = { tab, depth: 1 };
    if (history.state?.depth === 0 || current.depth === 0) history.pushState(current, "");
    else history.replaceState(current, "");
    fire();
  },
  back: () => history.back(),
  subscribe(callback: () => void) {
    listeners.add(callback);
    return () => void listeners.delete(callback);
  },
};

export const useNavigation = (): Page =>
  React.useSyncExternalStore(navigation.subscribe, navigation.get);
