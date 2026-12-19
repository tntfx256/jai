import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  type ClosableSession,
  closeToNetwork,
  localLimit,
  localMissing,
  serveLocal,
} from "./local-files.ts";

/**
 * An HTML file shown as a page in the Files pane. It runs its scripts, so it is kept apart from everything: a `<webview>` with a session of its
 * own, held in memory, whose network goes to a proxy that does not exist, with no preload, no permissions, no downloads, no new windows and no
 * way to another address. It is served from a private scheme that gives it its own file and the web assets beside it, and nothing else: no other
 * HTML page, and nothing at all beside a page that lies loose in a folder that holds everything (home, Downloads, Documents, Desktop).
 *
 * Not closed: a `<link rel=dns-prefetch>` still makes the system look a name up, which the proxy does not carry and no switch turns off
 * (measured 2026-12-07). So a page can send out a little in a host name. What it can read is kept to its own code and assets for that reason.
 */
export const previewScheme = "jai-preview";
export const previewPartition = "jai-html-preview";
/** Given to `protocol.registerSchemesAsPrivileged` before the app is ready. */
export const previewPrivileges = {
  scheme: previewScheme,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
};
export const previewLimit = localLimit;
const maxPages = 50;

const ours = (url: string) => url.startsWith(`${previewScheme}://`);

type Guest = {
  setWebRTCIPHandlingPolicy(policy: "disable_non_proxied_udp"): void;
  setWindowOpenHandler(handler: () => { action: "deny" }): void;
  on(event: string, listener: (details: { url: string; preventDefault(): void }) => void): void;
};
type Host = {
  on(event: string, listener: (...args: any[]) => void): void;
};
type PreviewSession = ClosableSession & {
  protocol: {
    handle(scheme: string, handler: (request: { url: string }) => Promise<Response>): void;
  };
};

export function createHtmlPreviews(session: () => PreviewSession, home: string = homedir()) {
  /** One page by its token: the file, and the folder its assets are read from. */
  const pages = new Map<string, { file: string; folder: string }>();
  let ready: Promise<void> | undefined;

  async function serve(request: { url: string }): Promise<Response> {
    try {
      const url = new URL(request.url);
      const page = pages.get(url.hostname);
      if (!page) return localMissing();
      return await serveLocal(
        { folder: page.folder, opened: new Set([page.file]), pages: false, home },
        url.pathname,
      );
    } catch {
      return localMissing();
    }
  }

  /** The session is closed to the network before it serves its first page; if that fails, none is served. */
  function prepare(): Promise<void> {
    return (ready ??= (async () => {
      const own = session();
      await closeToNetwork(own, previewScheme);
      own.protocol.handle(previewScheme, serve);
    })());
  }

  return {
    serve,
    /** The address of a page for an HTML file given by its real path, or null for anything else. */
    async address(file: string): Promise<string | null> {
      if (!/\.html?$/i.test(file)) return null;
      const info = await stat(file).catch(() => null);
      if (!info?.isFile() || info.size > previewLimit) return null;
      await prepare();
      const token = randomBytes(16).toString("hex");
      pages.set(token, { file, folder: path.dirname(file) });
      while (pages.size > maxPages) pages.delete(pages.keys().next().value!);
      return `${previewScheme}://${token}/${encodeURIComponent(path.basename(file))}`;
    },
    /** The main window's own webviews: only ours, with nothing of the app's, and held where they are. */
    guard(host: Host) {
      host.on(
        "will-attach-webview",
        (
          event: { preventDefault(): void },
          preferences: Record<string, unknown>,
          params: Record<string, string>,
        ) => {
          if (!ready || !ours(params.src ?? "") || params.partition !== previewPartition)
            return event.preventDefault();
          // Only what is listed here: nothing the page that made the webview asked for is kept.
          for (const key of Object.keys(preferences)) delete preferences[key];
          Object.assign(preferences, {
            partition: previewPartition,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            webSecurity: true,
            webviewTag: false,
            disableDialogs: true,
            disablePopups: true,
            navigateOnDragDrop: false,
          });
          for (const key of Object.keys(params))
            if (!["src", "partition", "instanceId", "elementInstanceId"].includes(key))
              delete params[key];
        },
      );
      host.on("did-attach-webview", (_event: unknown, guest: Guest) => {
        guest.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
        guest.setWindowOpenHandler(() => ({ action: "deny" }));
        for (const name of ["will-navigate", "will-redirect", "will-frame-navigate"])
          guest.on(name, (details) => {
            if (!ours(details.url) && !details.url.startsWith("about:")) details.preventDefault();
          });
      });
    },
  };
}
