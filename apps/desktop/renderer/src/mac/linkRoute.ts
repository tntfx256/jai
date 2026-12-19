import type { LinkRoute } from "./LinkMenu";

type Deps = {
  /** The Browser's calls, or nothing when the app has none. */
  browser?: {
    open(chatId: string, url: string): Promise<{ ok: boolean; tabId?: string; full?: true }>;
    /** What a person types in the address field: also an HTML file on this Mac, which opens as a page. */
    go?(chatId: string, text: string, tabId: null): Promise<{ ok: boolean; tabId?: string }>;
  };
  /** The chat whose Browser pane a link opens in. */
  activeChat: () => string;
  /** The link opened in that tab of that chat: the tab to show, even if the page does not load. `full`: it took the tab on show, as the set is full. */
  opened: (chat: string, tabId: string | undefined, full: boolean) => void;
  /** Opens the inspector on the Browser. */
  show: () => void;
  /** The system's default handler. */
  system: (href: string) => void;
};

/**
 * Where a click on a link in the chat goes. A web link goes to the Browser pane when there is one and it takes the address (and opens a closed
 * inspector on it); otherwise it goes where it went before the Browser existed, the system browser. Mail links and everything else always do.
 */
export function createLinkRoute({ browser, activeChat, opened, show, system }: Deps): LinkRoute {
  const inPane = (href: string) => {
    const chat = activeChat();
    if (!browser || !chat || !/^https?:/i.test(href)) return system(href);
    browser
      .open(chat, href)
      .then((result) => {
        if (result.ok) {
          opened(chat, result.tabId, result.full === true);
          show();
        } else system(href);
      })
      .catch(() => system(href));
  };
  return {
    open: (href) => (browser && /^https?:/i.test(href) ? inPane(href) : system(href)),
    openInBrowser: browser ? inPane : undefined,
    openFile: browser?.go
      ? (path) => {
          const chat = activeChat();
          if (!chat) return;
          // A page it cannot show is the pane's Blocked page, so the tab is shown either way.
          browser.go!(chat, path, null)
            .then((result) => {
              if (!result.tabId) return;
              opened(chat, result.tabId, false);
              show();
            })
            .catch(() => {});
        }
      : undefined,
  };
}
