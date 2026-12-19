import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

/**
 * Serving an HTML file on this Mac as a page, and the files beside it it may load, from a private scheme: shared by the Files pane's HTML
 * preview (html-preview.ts) and the Browser's local pages (browser-local.ts), so both read files by the same rules.
 *
 * A page gets its own file and the web assets beside it (code, styles, pictures, fonts, media), never data, text, key or hidden files, and
 * nothing at all beside a page that lies loose in a folder that holds everything (home, Downloads, Documents, Desktop, the disk's root).
 * The answers carry a policy that keeps the page off the network: it can show what it reads, but not send it anywhere.
 */
export const localLimit = 25 * 1024 * 1024;

/** Folders that hold everything: a page lying loose in one has no neighbours of its own. A folder inside one does. */
const looseFolders = (home: string) => [
  home,
  path.join(home, "Downloads"),
  path.join(home, "Documents"),
  path.join(home, "Desktop"),
];
/** Whether a page in this folder lies loose: the folder holds everything, or is the disk's root. */
export const isLooseFolder = (folder: string, home: string) =>
  looseFolders(home).includes(folder) || path.dirname(folder) === folder;

/** What a page may load from beside it: code, styles, pictures, fonts and media. No data, text or key files. */
export const assetTypes: Record<string, string> = {
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  wasm: "application/wasm",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  mp4: "video/mp4",
  webm: "video/webm",
};

// `sandbox` without allow-modals or allow-popups: no alert, confirm or print, and no new windows. `default-src 'self'`: nothing from the
// network, only the page's own scheme and what it builds itself.
export const localPolicy =
  "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; style-src 'self' 'unsafe-inline' data: blob:; " +
  "object-src 'none'; form-action 'none'; base-uri 'self'; sandbox allow-scripts allow-same-origin";

export const localMissing = (): Response =>
  new Response("", { status: 404, headers: { "content-security-policy": localPolicy } });

/** A page's folder, by what it may be served from it. */
export type LocalFolder = {
  /** The real path of the folder the page is in. */
  folder: string;
  /** Files of it served whatever they are: the pages the person opened. */
  opened: ReadonlySet<string>;
  /** Other HTML pages beside it may be served too (the Browser's, where a page's links go on to its neighbours), not only assets. */
  pages: boolean;
  /** The person's home folder, for which folders hold everything. */
  home: string;
};

/**
 * The answer for a path asked for under a page's folder (`pathname` as the address has it, still encoded): the file, streamed, or a 404 for
 * anything not to be served.
 */
export async function serveLocal(at: LocalFolder, pathname: string): Promise<Response> {
  try {
    const parts = decodeURIComponent(pathname).split("/").filter(Boolean);
    if (!parts.length || parts.some((part) => part.includes("\0") || part === ".."))
      return localMissing();
    const real = await realpath(path.join(at.folder, ...parts));
    const from = path.relative(at.folder, real);
    if (from.startsWith("..") || path.isAbsolute(from)) return localMissing();
    const type = assetTypes[path.extname(real).slice(1).toLowerCase()];
    // Beside the page itself: only assets (and, where allowed, pages), nothing hidden, and none for a page lying loose.
    if (
      !at.opened.has(real) &&
      (!type ||
        (type === "text/html" && !at.pages) ||
        isLooseFolder(at.folder, at.home) ||
        from.split(path.sep).some((part) => part.startsWith(".")))
    )
      return localMissing();
    // One handle on the real path, and the bytes streamed from it: many requests at once do not hold many whole files here.
    const handle = await open(
      real,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    if (!info.isFile() || info.size > localLimit) {
      await handle.close();
      return localMissing();
    }
    const body = Readable.toWeb(handle.createReadStream()) as ReadableStream<Uint8Array>;
    return new Response(body, {
      headers: {
        "content-type": `${type ?? "text/html"}${type?.startsWith("text/") ? "; charset=utf-8" : ""}`,
        "content-length": String(info.size),
        "content-security-policy": localPolicy,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  } catch {
    return localMissing();
  }
}

/** The part of Electron's `Session` that closing one to the network uses. */
export type ClosableSession = {
  setProxy(config: {
    mode: "fixed_servers";
    proxyRules: string;
    proxyBypassRules: string;
  }): Promise<void>;
  webRequest: {
    onBeforeRequest(
      listener: (details: { url: string }, done: (answer: { cancel: boolean }) => void) => void,
    ): void;
  };
  setPermissionRequestHandler(
    handler: (contents: unknown, permission: string, done: (allow: boolean) => void) => void,
  ): void;
  setPermissionCheckHandler(handler: () => boolean): void;
  on(event: "will-download", listener: (event: { preventDefault(): void }) => void): void;
};

/**
 * Closes a session to the network before it serves its first page (measured in html-preview-electron.test.mjs): every connection goes to a
 * proxy that does not exist, this Mac's own servers included, so WebRTC's TCP goes nowhere either; every request but the session's own
 * scheme, `data:` and `blob:` is cancelled; nothing a page asks for is granted; nothing is downloaded. The views of such a session also set
 * `setWebRTCIPHandlingPolicy("disable_non_proxied_udp")`, so WebRTC sends no UDP. It does not close a `<link rel=dns-prefetch>`.
 */
export async function closeToNetwork(own: ClosableSession, scheme: string): Promise<void> {
  await own.setProxy({
    mode: "fixed_servers",
    proxyRules: "127.0.0.1:9",
    // Without this Chromium reaches this Mac's own servers without the proxy.
    proxyBypassRules: "<-loopback>",
  });
  const ours = `${scheme}://`;
  own.webRequest.onBeforeRequest((details, done) =>
    done({ cancel: !(details.url.startsWith(ours) || /^(data|blob):/.test(details.url)) }),
  );
  own.setPermissionRequestHandler((_contents, _permission, done) => done(false));
  own.setPermissionCheckHandler(() => false);
  own.on("will-download", (event) => event.preventDefault());
}
