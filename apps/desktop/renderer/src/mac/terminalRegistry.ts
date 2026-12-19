import type { TermAPI, TermExit } from "./terminalApi";
import type { TerminalTheme } from "./terminalTheme";
import { baseName } from "@jai/plugin-api/refs";

/** What the registry needs of a terminal screen (xterm in the app; a fake in tests). */
export type TerminalView = {
  /** Draws the screen in the element, once. The element is in the page when this is called. */
  open(): void;
  write(data: string, done: () => void): void;
  onInput(listener: (data: string) => void): void;
  onTitle(listener: (title: string) => void): void;
  /** Fits the screen to its element and says the size, or null when the element has none. */
  fit(): { cols: number; rows: number } | null;
  setTheme(theme: TerminalTheme): void;
  focus(): void;
  refresh(): void;
  dispose(): void;
};
export type ViewFactory = (element: HTMLElement) => TerminalView | Promise<TerminalView>;

export const MAX_SHELLS = 8;
/** What one write carries at most: a larger paste goes in pieces (the main process refuses a piece over this). */
export const WRITE_PIECE = 64 * 1024;
export const NAME_MAX = 40;

export type TabInfo = {
  id: string;
  /** What the tab shows: the name the person gave, else the shell's title, else the folder's name. */
  title: string;
  /** Set once the shell has ended. */
  ended: { code: number | null; signal: string | null } | null;
};
export type ChatTabs = {
  tabs: TabInfo[];
  active: string | null;
  /** A shell that could not start, or the cap, said in words. */
  notice: string | null;
  /** The last tab was closed on purpose: no shell opens by itself until the person asks. */
  idle: boolean;
};

type Tab = {
  id: string;
  chatId: string;
  folderName: string;
  name: string | null;
  title: string;
  ended: TabInfo["ended"];
  element: HTMLElement;
  view: TerminalView;
  opened: boolean;
  size: { cols: number; rows: number } | null;
};

const none: ChatTabs = { tabs: [], active: null, notice: null, idle: false };

/**
 * The window's shells, held outside React like the Browser's tabs: leaving the pane or the chat keeps each shell and its screen. A tab's screen
 * keeps its own element, which the pane moves in and out (a screen is opened once). The registry, not the pane, owns the data from the main
 * process: it keeps writing, and acknowledging, while a tab is not on show, so a job in a hidden tab does not stall.
 */
export function createTerminalRegistry(
  api: TermAPI,
  makeView: ViewFactory,
  theme: () => TerminalTheme,
) {
  const tabs = new Map<string, Tab>();
  const chats = new Map<string, ChatTabs>();
  const opening = new Set<string>();
  /** How many times a chat was forgotten: an open that started before a forget is over when it answers. */
  const forgotten = new Map<string, number>();
  const listeners = new Set<() => void>();
  let disposed = false;
  let linkOpener: (href: string) => void = () => {};
  let current = theme();

  const notify = () => listeners.forEach((listener) => listener());
  const chat = (chatId: string) => chats.get(chatId) ?? none;
  const info = (tab: Tab): TabInfo => ({
    id: tab.id,
    title: tab.name ?? (tab.title || tab.folderName),
    ended: tab.ended,
  });
  /** Rebuilds a chat's snapshot (a new object, so that a subscriber sees a change). */
  function publish(chatId: string, patch: Partial<ChatTabs> = {}) {
    const before = chat(chatId);
    const own = [...tabs.values()].filter((tab) => tab.chatId === chatId);
    const order = before.tabs.map((t) => t.id).filter((id) => own.some((tab) => tab.id === id));
    for (const tab of own) if (!order.includes(tab.id)) order.push(tab.id);
    const list = order.map((id) => info(tabs.get(id)!));
    const active = patch.active !== undefined ? patch.active : before.active;
    chats.set(chatId, {
      tabs: list,
      active: active && list.some((t) => t.id === active) ? active : (list.at(-1)?.id ?? null),
      notice: patch.notice !== undefined ? patch.notice : before.notice,
      idle: patch.idle !== undefined ? patch.idle : before.idle,
    });
    notify();
  }

  const offData = api.onTermData(({ id, data }) => {
    const tab = tabs.get(id);
    if (!tab) return;
    tab.view.write(data, () => void api.termAck(id, data.length));
  });
  const offExit = api.onTermExit((event: TermExit) => {
    const tab = tabs.get(event.id);
    if (!tab) return;
    tab.ended = { code: event.code, signal: event.signal };
    publish(tab.chatId);
  });

  function wire(tab: Tab) {
    tab.view.onInput((data) => {
      for (let at = 0; at < data.length;) {
        let end = Math.min(data.length, at + WRITE_PIECE);
        // Never between the two halves of a character outside the basic plane.
        const last = data.charCodeAt(end - 1);
        if (end < data.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
        void api.termWrite(tab.id, data.slice(at, end));
        at = end;
      }
    });
    tab.view.onTitle((title) => {
      tab.title = title.slice(0, 200);
      publish(tab.chatId);
    });
  }

  async function open(chatId: string): Promise<void> {
    if (disposed || opening.has(chatId)) return;
    if (chat(chatId).tabs.length >= MAX_SHELLS) {
      publish(chatId, { notice: `${MAX_SHELLS} shells is the most. Close one to open another.` });
      return;
    }
    opening.add(chatId);
    const era = forgotten.get(chatId) ?? 0;
    const cancelled = () => disposed || (forgotten.get(chatId) ?? 0) !== era;
    let view: TerminalView | undefined;
    let openedId: string | undefined;
    try {
      // Load the screen before starting the PTY so the startup prompt and exit can reach it.
      const element = document.createElement("div");
      element.className = "tm-screen-host";
      view = await makeView(element);
      if (cancelled()) return;
      const answer = await api.termOpen(chatId, tabsSize(chatId));
      if (answer.ok) openedId = answer.id;
      if (cancelled()) return;
      if (!answer.ok) {
        publish(chatId, { notice: answer.message });
        return;
      }
      const tab: Tab = {
        id: answer.id,
        chatId,
        folderName: baseName(answer.folder),
        name: null,
        title: "",
        ended: null,
        element,
        view,
        opened: false,
        size: null,
      };
      tab.view.setTheme(current);
      wire(tab);
      tabs.set(tab.id, tab);
      if (answer.fellBack)
        tab.view.write(
          "\x1b[2mOpened in the home folder: the chat's folder is not there.\x1b[0m\r\n",
          () => {},
        );
      publish(chatId, { active: tab.id, notice: null, idle: false });
      view = undefined;
      openedId = undefined;
    } catch {
      if (!cancelled()) publish(chatId, { notice: "The terminal could not open. Try again." });
    } finally {
      if (openedId) {
        tabs.delete(openedId);
        void api.termClose(openedId);
      }
      view?.dispose();
      opening.delete(chatId);
    }
  }

  /** A size to start a shell at: the one the pane last had, else 80 by 24. */
  function tabsSize(chatId: string) {
    const last = [...tabs.values()].filter((t) => t.chatId === chatId && t.size).at(-1);
    return last?.size ?? { cols: 80, rows: 24 };
  }

  function fit(tab: Tab) {
    // Never while the screen is out of the page or has no size: a fit then would reflow it to two columns and lose what it shows.
    if (!tab.element.isConnected || tab.element.clientWidth < 20 || tab.element.clientHeight < 20)
      return;
    const size = tab.view.fit();
    if (!size) return;
    if (!tab.size || tab.size.cols !== size.cols || tab.size.rows !== size.rows) {
      tab.size = size;
      void api.termResize(tab.id, size.cols, size.rows);
    }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: chat,
    open,
    select(chatId: string, id: string) {
      publish(chatId, { active: id });
    },
    async close(chatId: string, id: string) {
      const tab = tabs.get(id);
      if (!tab) return;
      tabs.delete(id);
      tab.view.dispose();
      tab.element.remove();
      void api.termClose(id);
      publish(chatId, { notice: null, idle: chat(chatId).tabs.length <= 1 });
    },
    /** `name` null gives the shell's own title back; a name is cut to 40 characters. */
    rename(id: string, name: string | null) {
      const tab = tabs.get(id);
      if (!tab) return;
      tab.name = name ? name.slice(0, NAME_MAX) : null;
      publish(tab.chatId);
    },
    async restart(id: string) {
      const tab = tabs.get(id);
      if (!tab || !tab.ended) return;
      const answer = await api.termRestart(id);
      if (!answer.ok) {
        publish(tab.chatId, { notice: answer.message });
        return;
      }
      tab.ended = null;
      tab.view.write("\r\n", () => {});
      publish(tab.chatId, { notice: null });
    },
    /** Puts a tab's screen in the pane: opened once, then moved in and out; it is fitted and shown when it is there. */
    attach(id: string, container: HTMLElement, takeFocus = true) {
      const tab = tabs.get(id);
      if (!tab) return;
      if (tab.element.parentElement !== container) container.replaceChildren(tab.element);
      if (!tab.opened) {
        tab.view.open();
        tab.opened = true;
      }
      fit(tab);
      tab.view.refresh();
      if (takeFocus) tab.view.focus();
    },
    detach(container: HTMLElement) {
      container.replaceChildren();
    },
    /** The pane's size changed. */
    refit(id: string) {
      const tab = tabs.get(id);
      if (tab) fit(tab);
    },
    focus(id: string) {
      tabs.get(id)?.view.focus();
    },
    setTheme(next: TerminalTheme) {
      current = next;
      for (const tab of tabs.values()) tab.view.setTheme(next);
    },
    setLinkOpener(open: (href: string) => void) {
      linkOpener = open;
    },
    openLink(href: string) {
      linkOpener(href);
    },
    /** A chat that is gone for good: its tabs and screens go (the main process ends the shells itself, on the same event). */
    forgetChat(chatId: string) {
      for (const [id, tab] of tabs) {
        if (tab.chatId !== chatId) continue;
        tabs.delete(id);
        tab.view.dispose();
        tab.element.remove();
      }
      forgotten.set(chatId, (forgotten.get(chatId) ?? 0) + 1);
      if (chats.delete(chatId)) notify();
    },
    /** Every screen ends with the window (the main process ends the shells itself). */
    dispose() {
      disposed = true;
      offData();
      offExit();
      for (const tab of tabs.values()) tab.view.dispose();
      tabs.clear();
      chats.clear();
    },
  };
}
export type TerminalRegistry = ReturnType<typeof createTerminalRegistry>;
