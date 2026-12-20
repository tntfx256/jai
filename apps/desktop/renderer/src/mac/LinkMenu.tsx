import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@jai/ui/components/ui/context-menu";
import type { LinkBrowser } from "./filePaths";
import { appLabel, openWith, useFileApps } from "./fileApps";
import { addPathToContext, openChatId } from "./refStore";

/** The chat whose text is being shown: a relative path in it means a path in that chat's working folder. */
export const ChatIdContext = createContext<string | null>(null);
/** Opens a chat by its id, for a jai:chat/<id> link in a reply (a schedule's chat names its runs so). Without a provider it does nothing. */
export const OpenChatContext = createContext<(chatId: string) => void>(() => {});

/**
 * What a click on a web link does. Without a provider it is the system browser. The app provides JAI Browser: `open` goes to the pane when it can
 * show the address and falls back to the system browser, and `openInBrowser` is there only while the pane can open links, so the menu lists JAI Browser.
 */
export type LinkRoute = {
  open: (href: string) => void;
  openInBrowser?: (href: string) => void;
  /** Opens an HTML file on this Mac (its absolute path) in JAI Browser; there only while the pane can. */
  openFile?: (path: string) => void;
};
export const LinkRouteContext = createContext<LinkRoute>({
  open: (href) => {
    void window.jai?.openLink(href);
  },
});

/**
 * What a click on a file or folder link does. Without a provider it opens in its own app. The app shows it in the Files pane (a folder outside
 * the chat's folder goes to Finder).
 */
export const PathRouteContext = createContext<(chatId: string | null, path: string) => void>(
  (chatId, path) => {
    void window.jai?.openPath?.(chatId, path);
  },
);

/** Opens an HTML file in JAI Browser, for an Open With menu; nothing for any other file, or when there is no pane. */
export function useOpenInBrowser(path: string | undefined): (() => void) | undefined {
  const { openFile } = useContext(LinkRouteContext);
  return openFile && path && /\.html?$/i.test(path) ? () => openFile(path) : undefined;
}

/** What the menu is for: a web or mail link, or a file or folder that exists. */
export type MenuTarget =
  | { kind: "link"; href: string }
  | {
      kind: "path";
      path: string;
      /** Where it really is, with `~` and the like worked out. */
      resolved?: string;
      folder: boolean;
      chatId: string | null;
    };

// The browsers are looked up when a menu first opens and again each time it does, so one installed later shows up.
let known: LinkBrowser[] = [];
const refreshBrowsers = async () => {
  try {
    known = (await window.jai?.linkBrowsers?.()) ?? known;
  } catch {
    /* the menu simply has no browsers */
  }
  return known;
};
const copy = (text: string) => {
  void navigator.clipboard?.writeText(text).catch(() => {});
};

/** Right-click for a link or a path: Open does what a click does; the rest names where else it can go. */
export function LinkMenu({
  target,
  children,
  onOpen,
  copyFullLink = false,
  open: forcedOpen,
}: {
  target: MenuTarget;
  children: ReactNode;
  onOpen: () => void;
  copyFullLink?: boolean;
  /** Design preview only: draws the menu open. */ open?: boolean;
}) {
  const [browsers, setBrowsers] = useState(known);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (shown || forcedOpen) void refreshBrowsers().then(setBrowsers);
  }, [shown, forcedOpen]);
  const web = target.kind === "link" && /^https?:/i.test(target.href);
  const route = useContext(LinkRouteContext);
  const inPane = web && target.kind === "link" ? route.openInBrowser : undefined;
  const asked = target.kind === "path" && (shown || forcedOpen) ? target.path : null;
  const apps = useFileApps(target.kind === "path" ? target.chatId : null, asked);
  const inBrowser = useOpenInBrowser(
    target.kind === "path" && !target.folder && target.resolved?.startsWith("/")
      ? target.resolved
      : undefined,
  );
  return (
    <ContextMenu open={forcedOpen} onOpenChange={setShown}>
      <ContextMenuTrigger render={<span />} className="select-text">
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent
        className="cl-menu w-max"
        aria-label={target.kind === "link" ? "Link" : "File"}
      >
        {target.kind === "path" && target.chatId && (
          <>
            <ContextMenuItem
              onClick={() => {
                void addPathToContext(
                  openChatId() ?? target.chatId!,
                  target.resolved ?? target.path,
                  target.folder ? "folder" : "file",
                );
              }}
            >
              Add to Context
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}
        <ContextMenuItem onClick={onOpen}>Open</ContextMenuItem>
        {web && target.kind === "link" && (inPane || browsers.length > 0) && (
          <ContextMenuSub>
            <ContextMenuSubTrigger>Open With</ContextMenuSubTrigger>
            <ContextMenuSubContent className="cl-menu w-max">
              {inPane && (
                <ContextMenuItem onClick={() => inPane(target.href)}>JAI Browser</ContextMenuItem>
              )}
              {browsers.map((browser) => (
                <ContextMenuItem
                  key={browser.id}
                  onClick={() => {
                    void window.jai?.openLinkWith?.(target.href, browser.id);
                  }}
                >
                  {browser.name}
                </ContextMenuItem>
              ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
        )}
        {target.kind === "path" && (apps.length > 0 || inBrowser) && (
          <ContextMenuSub>
            <ContextMenuSubTrigger>Open With</ContextMenuSubTrigger>
            <ContextMenuSubContent className="cl-menu w-max">
              {inBrowser && <ContextMenuItem onClick={inBrowser}>JAI Browser</ContextMenuItem>}
              {apps.map((app) => (
                <ContextMenuItem
                  key={app.path}
                  onClick={() => openWith(target.chatId, target.path, app)}
                >
                  {appLabel(app)}
                </ContextMenuItem>
              ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
        )}
        {target.kind === "path" && (
          <ContextMenuItem
            onClick={() => {
              void window.jai?.revealPath?.(target.chatId, target.path);
            }}
          >
            Show in Finder
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem
          onClick={() =>
            copy(target.kind === "link" ? target.href.replace(/^mailto:/i, "") : target.path)
          }
        >
          {target.kind === "link"
            ? target.href.startsWith("mailto:")
              ? "Copy Address"
              : copyFullLink
                ? "Copy full link"
                : "Copy Link"
            : "Copy Path"}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
