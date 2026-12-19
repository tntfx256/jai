import { isTabId } from "./browser.ts";
import { deviceMenu } from "./browser-devices.ts";
import type { BrowserManager } from "./browser.ts";
import { COVERS } from "./browser-dialogs.ts";
import type { Cover } from "./browser-dialogs.ts";
import type { BrowserHistory } from "./browser-history.ts";
import { validProfileId } from "./chrome-profiles.ts";
import type { CookieImport, ImportProgress } from "./cookie-import.ts";

/**
 * The Browser's IPC surface. Unlike the app's older handlers, every call here checks who is asking: only the main window's own
 * page (its top frame) may drive a web view. A web view has no preload and so no channel at all, but a frame inside the app's
 * page, or a second window, must not be able to move a view or open a page either. Arguments are checked before they reach the manager.
 */

type Sender = { sender: unknown; senderFrame?: { url?: string } | null };
type MainContents = { mainFrame?: unknown; isDestroyed(): boolean } | null | undefined;

/** True only for the main window's top frame, which is loaded from the app's own file. */
export function isTrustedSender(event: Sender, main: MainContents): boolean {
  if (!main || main.isDestroyed()) return false;
  if (event.sender !== main) return false;
  const frame = event.senderFrame;
  if (!frame || frame !== main.mainFrame) return false;
  try {
    return new URL(String(frame.url)).protocol === "file:";
  } catch {
    return false;
  }
}

const validChat = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;
const validCover = (value: unknown): value is Cover => COVERS.includes(value as Cover);
/** A page dialog's id is the main process's own short string; the pane only gives it back. */
const validDialogId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 64;
/** What the pane asks of a tab. `proceed` is Continue to a site whose certificate isn't valid; `popup` is Open It on a held pop-up. */
export const navActions = [
  "back",
  "forward",
  "reload",
  "stop",
  "dismiss",
  "proceed",
  "popup",
] as const;
export type NavAction = (typeof navActions)[number];
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 100_000;

const STATUSES = ["ok", "partial", "none", "failed"] as const;
// What an answer's `code` may be: lower-case words and hyphens, as the import's codes are. Anything else is `failed`.
const CODE = /^[a-z][a-z-]{0,23}$/;
const code = (value: unknown): string =>
  typeof value === "string" && CODE.test(value) ? value : "failed";
const count = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const text = (value: unknown): string => (typeof value === "string" ? value.slice(0, 256) : "");
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const codeOf = (answer: unknown): string => code(isRecord(answer) ? answer.code : undefined);

/**
 * What the window is told about a cookie import, rebuilt from named fields: a site, a count or a code, and for Chrome's profiles an id
 * and a name. Whatever else an answer carries is dropped here, so a cookie's name or value cannot reach the window through it.
 */
export function cookieSourcesForWindow(answer: unknown): unknown {
  if (!isRecord(answer) || answer.ok !== true) return { ok: false, code: codeOf(answer) };
  const chrome =
    isRecord(answer.chrome) && Array.isArray(answer.chrome.profiles) ? answer.chrome : null;
  return {
    ok: true,
    chrome: chrome
      ? {
          profiles: (chrome.profiles as unknown[]).filter(isRecord).map((profile) => ({
            id: text(profile.id),
            name: text(profile.name),
            hasCookies: profile.hasCookies === true,
          })),
        }
      : null,
    safari: null,
    encrypted: answer.encrypted === true,
  };
}
export function cookieScanForWindow(answer: unknown): unknown {
  if (
    !isRecord(answer) ||
    answer.ok !== true ||
    !Array.isArray(answer.sites) ||
    !isRecord(answer.totals)
  )
    return { ok: false, code: codeOf(answer) };
  const totals = answer.totals;
  return {
    ok: true,
    sites: (answer.sites as unknown[]).filter(isRecord).map((site) => ({
      site: text(site.site),
      importable: count(site.importable),
      total: count(site.total),
      session: count(site.session),
      unreadable: count(site.unreadable),
    })),
    totals: {
      sites: count(totals.sites),
      total: count(totals.total),
      importable: count(totals.importable),
      session: count(totals.session),
      unreadable: count(totals.unreadable),
    },
    needsKey: answer.needsKey === true,
  };
}
export function cookieImportForWindow(answer: unknown): unknown {
  if (
    !isRecord(answer) ||
    answer.ok !== true ||
    !Array.isArray(answer.results) ||
    !Array.isArray(answer.cancelled)
  )
    return { ok: false, code: codeOf(answer) };
  return {
    ok: true,
    results: (answer.results as unknown[]).filter(isRecord).map((result) => ({
      site: text(result.site),
      imported: count(result.imported),
      unreadable: count(result.unreadable),
      rejected: count(result.rejected),
      expired: count(result.expired),
      staleLeft: count(result.staleLeft),
      session: count(result.session),
      status: (STATUSES as readonly unknown[]).includes(result.status) ? result.status : "failed",
      // Whether what JAI had for a site that was not imported may have changed (see cookie-import.ts): a flag, never a name.
      changed: result.changed === true,
    })),
    cancelled: (answer.cancelled as unknown[]).filter((site) => typeof site === "string").map(text),
  };
}
/** An import's progress, for the main window: a phase, and for a site its name and place. Null for anything else. */
export function cookieProgressForWindow(progress: ImportProgress | unknown): unknown {
  if (!isRecord(progress)) return null;
  if (progress.phase === "keychain") return { phase: "keychain" };
  if (progress.phase === "site")
    return {
      phase: "site",
      site: text(progress.site),
      index: count(progress.index),
      total: count(progress.total),
    };
  return null;
}

/** The longest query the window may ask the address list, and the longest address it may name (what the Browser takes, `maxAddressLength`). */
const MAX_QUERY = 256;
const MAX_ADDRESS = 2048;

export type MenuChoice = {
  id: string;
  label: string;
  enabled: boolean;
  separatorBefore?: boolean;
  checked?: boolean;
  submenu?: MenuChoice[];
};
type Deps = {
  manager: BrowserManager;
  /** The addresses visited (browser-history.ts), for the address field's list. Without it the two channels answer nothing. */
  history?: Pick<BrowserHistory, "search" | "remove">;
  /** The Chrome cookie import (cookie-import.ts). Without it the cookie channels answer `unavailable`. */
  cookies?: Pick<CookieImport, "sources" | "scan" | "import" | "cancel">;
  mainContents: () => MainContents;
  browsers(): Promise<{ id: string; name: string }[]>;
  openLinkWith(href: string, browser: string): Promise<boolean>;
  writeClipboard(text: string): void;
  /** Shows a native menu at window coordinates and resolves with the id of the item chosen, or null. */
  popupMenu(items: MenuChoice[], at: { x: number; y: number }): Promise<string | null>;
};

export function createBrowserIpc(deps: Deps) {
  const { manager } = deps;
  const trusted = (event: Sender) => isTrustedSender(event, deps.mainContents());
  const guard = (event: Sender) => {
    if (!trusted(event)) throw new Error("Not allowed");
  };
  const chat = (value: unknown) => {
    if (!validChat(value)) throw new Error("Invalid chat");
    return value;
  };
  /** A tab's id as main gave it. Naming one makes nothing: a tab that is gone, or another chat's, is answered as closed. */
  const tab = (value: unknown): string => {
    if (!isTabId(value)) throw new Error("Invalid tab");
    return value;
  };

  const handle = {
    "jai:browser-open": (event: Sender, chatId: unknown, url: unknown) => {
      guard(event);
      if (typeof url === "string" && url.length > 4096) throw new Error("Invalid address");
      return manager.openUrl(chat(chatId), url);
    },
    /** An empty tab for the person. */
    "jai:browser-new": (event: Sender, chatId: unknown) => {
      guard(event);
      return manager.newTab(chat(chatId));
    },
    "jai:browser-go": (event: Sender, chatId: unknown, text: unknown, tabId: unknown) => {
      guard(event);
      if (typeof text !== "string" || text.length > 4096) throw new Error("Invalid address");
      return manager.go(chat(chatId), text, tabId === null ? null : tab(tabId));
    },
    "jai:browser-nav": (event: Sender, chatId: unknown, action: unknown, tabId: unknown) => {
      guard(event);
      const id = chat(chatId);
      if (typeof action !== "string" || !(navActions as readonly string[]).includes(action))
        throw new Error("Invalid action");
      // Reload says "busy" when the page cannot come back now; the other actions say nothing.
      return manager[action as NavAction](id, tab(tabId));
    },
    /** A tab, or every tab of a chat that is deleted (no tab named). */
    "jai:browser-close": (event: Sender, chatId: unknown, tabId?: unknown) => {
      guard(event);
      manager.close(chat(chatId), tabId === undefined ? undefined : tab(tabId));
    },
    /** Every tab now open, whichever chat's pane lists it: how a window that was reloaded finds them. */
    "jai:browser-tabs": (event: Sender) => {
      guard(event);
      return manager.tabs();
    },
    /** The tabs' site icons, as pixels. */
    "jai:browser-icons": (event: Sender) => {
      guard(event);
      return manager.icons();
    },
    /** Draws a tab as a device, or (`null`) at the pane's size. The manager takes only a device it knows, and answers whether it did. */
    "jai:browser-device": (event: Sender, chatId: unknown, tabId: unknown, choice: unknown) => {
      guard(event);
      return manager.setDevice(chat(chatId), tab(tabId), choice);
    },
    /** Point at an Element: on or off in a person's tab. Answers whether it is on, or why not. */
    "jai:browser-point": (event: Sender, chatId: unknown, tabId: unknown, on: unknown) => {
      guard(event);
      if (typeof on !== "boolean") throw new Error("Invalid pointing");
      return manager.point(chat(chatId), tab(tabId), on);
    },
    /** A key of pointing pressed in the pane: ↑ ↓ to the parent or child, Return to pick, Escape to stop. */
    "jai:browser-point-key": (event: Sender, chatId: unknown, tabId: unknown, key: unknown) => {
      guard(event);
      if (key !== "up" && key !== "down" && key !== "enter" && key !== "escape")
        throw new Error("Invalid key");
      manager.pointKey(chat(chatId), tab(tabId), key);
    },
    "jai:browser-still": (event: Sender, chatId: unknown, tabId: unknown) => {
      guard(event);
      return manager.still(chat(chatId), tab(tabId));
    },
    /**
     * The person's answer to JAI's card for a page's alert or confirm: which dialog of which tab, whether they
     * accepted, and whether they ticked "Don't allow more dialogs from this page". Whether the answer was taken (the dialog may be over).
     */
    "jai:browser-dialog": (
      event: Sender,
      chatId: unknown,
      tabId: unknown,
      id: unknown,
      accept: unknown,
      stopMore: unknown,
      choice?: unknown,
    ) => {
      guard(event);
      const chatOf = chat(chatId);
      const tabOf = tab(tabId);
      if (!validDialogId(id)) throw new Error("Invalid dialog");
      if (typeof accept !== "boolean" || typeof stopMore !== "boolean")
        throw new Error("Invalid answer");
      // The certificate chosen on a certificate card: an index into the list it was sent.
      if (
        choice !== undefined &&
        (!Number.isInteger(choice) || (choice as number) < 0 || (choice as number) > 99)
      )
        throw new Error("Invalid choice");
      return choice === undefined
        ? manager.answerDialog(chatOf, tabOf, id, accept, stopMore)
        : manager.answerDialog(chatOf, tabOf, id, accept, stopMore, choice as number);
    },
    /**
     * The pane's own quiet answer to a page's dialog it was sent but could not draw (an app modal is open over the page): not the person's
     * answer, so it has no `accept` or `stopMore`, never moves the keyboard and does not count toward the page's dialogs the person was asked.
     * Whether the answer was taken (the dialog may be over).
     */
    "jai:browser-dialog-quiet": (event: Sender, chatId: unknown, tabId: unknown, id: unknown) => {
      guard(event);
      const chatOf = chat(chatId);
      const tabOf = tab(tabId);
      if (!validDialogId(id)) throw new Error("Invalid dialog");
      return manager.answerDialogQuietly(chatOf, tabOf, id);
    },
    /**
     * The address list: the pages visited that match what is typed, and the forgetting of one. Text only, bounded, and answered with the
     * list's own rows (eight at most). The list belongs to the person's window: no tool an agent calls reaches it, and nothing here is sent
     * on its own. A list that fails is an empty answer, and what it threw stays here.
     */
    "jai:history-search": async (event: Sender, query: unknown) => {
      guard(event);
      if (typeof query !== "string" || query.length > MAX_QUERY) throw new Error("Invalid query");
      if (!deps.history) return [];
      try {
        // The list's own rows (an address, a title, the address as a row draws it and the ranges that matched, eight at most): nothing else.
        const rows = await deps.history.search(query);
        return Array.isArray(rows) ? rows : [];
      } catch {
        return [];
      }
    },
    "jai:history-remove": async (event: Sender, url: unknown) => {
      guard(event);
      if (typeof url !== "string" || url.length === 0 || url.length > MAX_ADDRESS)
        throw new Error("Invalid address");
      if (!deps.history) return false;
      try {
        return (await deps.history.remove(url)) === true;
      } catch {
        return false;
      }
    },
    /**
     * The cookie import (cookie-import.ts): what there is to import from, a scan of one Chrome profile, the import of all its sites, and
     * Cancel. Each answers an object with `ok`, never a rejection that carries a message (a handler's rejection reaches the window with
     * its text): bad arguments and anything the import throws are a code. An untrusted sender is refused as every channel here does.
     * What goes back is rebuilt from named fields. Progress goes to the window as `jai:cookies-progress` (see `cookieProgressForWindow`).
     */
    "jai:cookies-sources": async (event: Sender) => {
      guard(event);
      if (!deps.cookies) return { ok: false, code: "unavailable" };
      try {
        return cookieSourcesForWindow(await deps.cookies.sources());
      } catch {
        return { ok: false, code: "failed" };
      }
    },
    "jai:cookies-scan": async (event: Sender, source: unknown, profile: unknown) => {
      guard(event);
      if (!deps.cookies) return { ok: false, code: "unavailable" };
      if (source !== "chrome" || !validProfileId(profile))
        return { ok: false, code: "bad-request" };
      try {
        return cookieScanForWindow(await deps.cookies.scan({ source, profile }));
      } catch {
        return { ok: false, code: "failed" };
      }
    },
    // `guided` is the window saying that it showed the Keychain guidance (choose Allow, never Always Allow) before this import. It is
    // required, and a boolean: an import that needs the key without it is answered `needs-guidance` before the Keychain is asked.
    "jai:cookies-import": async (
      event: Sender,
      source: unknown,
      profile: unknown,
      guided: unknown,
    ) => {
      guard(event);
      if (!deps.cookies) return { ok: false, code: "unavailable" };
      if (source !== "chrome" || !validProfileId(profile) || typeof guided !== "boolean")
        return { ok: false, code: "bad-request" };
      try {
        return cookieImportForWindow(await deps.cookies.import({ source, profile, guided }));
      } catch {
        return { ok: false, code: "failed" };
      }
    },
    "jai:cookies-cancel": (event: Sender) => {
      guard(event);
      if (!deps.cookies) return { ok: false, code: "unavailable" };
      try {
        deps.cookies.cancel();
        return { ok: true };
      } catch {
        return { ok: false, code: "failed" };
      }
    },
    /**
     * The ⋯ menu, native so it can drop over the page. Copy Address and Open With act here; Import Cookies… is the
     * pane's, so it is returned. Import Cookies… is offered only where there is an import to open (`deps.cookies`).
     */
    "jai:browser-menu": async (
      event: Sender,
      chatId: unknown,
      options: unknown,
      tabId: unknown,
    ) => {
      guard(event);
      const id = chat(chatId);
      const of = tabId === null ? null : tab(tabId);
      const { x, y } = (options && typeof options === "object" ? options : {}) as Record<
        string,
        unknown
      >;
      if (!finite(x) || !finite(y)) throw new Error("Invalid position");
      const address = manager.address(id, of);
      const others = await deps.browsers().catch(() => []);
      const items: MenuChoice[] = [
        { id: "copy", label: "Copy Address", enabled: address !== null },
        ...others.map((browser) => ({
          id: `with:${browser.id}`,
          label: `Open With ${browser.name}`,
          enabled: address !== null,
        })),
        ...(of === null
          ? []
          : [
              {
                id: "device",
                label: "Device Size",
                enabled: manager.device(id, of) !== undefined,
                separatorBefore: true,
                submenu: deviceMenu(manager.device(id, of)).map((row) => ({
                  id: `device:${row.name}`,
                  label: row.label,
                  checked: row.checked,
                  enabled: true,
                })),
              },
            ]),
        ...(deps.cookies
          ? [
              {
                id: "import",
                label: "Import Cookies…",
                enabled: true,
                separatorBefore: of === null,
              },
            ]
          : []),
      ];
      const chosen = await deps.popupMenu(items, { x, y });
      if (chosen === "copy" && address) {
        deps.writeClipboard(address);
        return null;
      }
      if (chosen?.startsWith("with:") && address) {
        await deps.openLinkWith(address, chosen.slice(5)).catch(() => false);
        return null;
      }
      if (chosen?.startsWith("device:") && of !== null) {
        manager.pickDevice(id, of, chosen.slice(7));
        return null;
      }
      return chosen === "import" && deps.cookies ? chosen : null;
    },
  };

  /** One-way: the rectangle of the pane's page, sent on every frame it moves. */
  const on = {
    "jai:browser-viewport": (event: Sender, payload: unknown) => {
      if (!trusted(event) || !payload || typeof payload !== "object") return;
      const {
        chatId,
        tabId,
        rect,
        radius,
        visible,
        still,
        background,
        ground,
        hairline,
        editing,
        cover,
      } = payload as Record<string, unknown>;
      if (chatId !== null && !validChat(chatId)) return;
      if (tabId !== undefined && tabId !== null && !isTabId(tabId)) return;
      // What covers the page: missing is "none" (a renderer that does not say), and anything else is not a message to act on.
      if (cover !== undefined && !validCover(cover)) return;
      if (typeof visible !== "boolean" || typeof still !== "boolean") return;
      if (editing !== undefined && typeof editing !== "boolean") return;
      manager.setViewport({
        chatId: chatId as string | null,
        tabId,
        rect,
        radius,
        background,
        ground,
        hairline,
        editing,
        visible,
        still,
        cover,
      });
    },
  };
  return { handle, on };
}

/** What of Electron's `ipcMain` the registration needs. */
type IpcMainLike = {
  handle(channel: string, listener: (event: any, ...args: any[]) => unknown): unknown;
  on(channel: string, listener: (event: any, ...args: any[]) => void): unknown;
};
/**
 * Registers the Browser's channels on `ipcMain`: main.ts does it with the app's, and the Electron test does it with the same call.
 * `afterMessage` runs after each one-way message (the menu bar follows the viewport).
 */
export function registerBrowserIpc(
  ipcMain: IpcMainLike,
  ipc: ReturnType<typeof createBrowserIpc>,
  afterMessage?: () => void,
) {
  for (const [channel, handler] of Object.entries(ipc.handle))
    ipcMain.handle(channel, (event, ...args) =>
      (handler as (...a: unknown[]) => unknown)(event, ...args),
    );
  for (const [channel, handler] of Object.entries(ipc.on))
    ipcMain.on(channel, (event, ...args) => {
      (handler as (...a: unknown[]) => void)(event, ...args);
      afterMessage?.();
    });
}
