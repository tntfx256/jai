import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type ClosableSession,
  closeToNetwork,
  localLimit,
  localMissing,
  serveLocal,
} from "./local-files.ts";

/**
 * HTML files on this Mac, opened in the Browser by the person.
 *
 * A `file:` page itself is never loaded: Electron gives `file:` pages the right to read every file on the Mac (measured 2026-12-09: a
 * local page in a Browser view read `/etc/hosts`), and the Browser's views have the network and the person's cookies. So the page is
 * served from a scheme of its own, `jai-file://<token>/<name>`, by the rules of the Files pane's HTML preview (local-files.ts): its own
 * file, the pages and web assets beside it, never data, text or hidden files, nothing beside a page lying loose in home, Downloads,
 * Documents or Desktop. The token names the folder (a keyed hash of its real path), so a page has an origin of its own folder's, the same
 * each time it is opened.
 *
 * A local page runs in a session of its own (`localPartition`), closed to the network as the preview's is (`closeToNetwork`): a proxy
 * that goes nowhere, every other request cancelled, no WebRTC UDP, no permission, no download, and none of the Browser's cookies. The
 * scheme is served only there, so a web page, in the Browser's session, cannot load one at all. A tab whose next page is of the other kind
 * gets a new view (browser.ts `loadIn`).
 *
 * Only the person opens one: by typing its address (`file:///…`, `/…` or `~/…`), or by choosing Open With › JAI Browser on an HTML file in
 * the Files pane or a chat's file link (a click, and the same rules). An agent's `open` takes web addresses only, and a local
 * page goes only to its own folder's pages. Everywhere an address leaves the manager (the address field, the agent's text) it reads as the
 * `file:` address it is; the address list keeps web addresses only.
 */
export const localScheme = "jai-file";
/** Given to `protocol.registerSchemesAsPrivileged` before the app is ready, in the same call as every other scheme. */
export const localPrivileges = {
  scheme: localScheme,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
};
const prefix = `${localScheme}://`;
/** The session local pages run in: theirs alone, kept on disk so a page keeps what it stores (a board's light or dark choice). */
export const localPartition = "persist:jai-browser-local";
/** The part of Electron's `Session` the local pages' own session is prepared through. */
export type LocalSession = ClosableSession & {
  protocol: {
    handle(scheme: string, handler: (request: { url: string }) => Promise<Response>): void;
  };
};

/**
 * The key the folders' tokens are made with, kept in `file` (32 bytes, readable by the person only) so a folder has the same origin, and
 * keeps what it stored, from one launch to the next. One that cannot be read is made again; one that cannot be written lasts this launch.
 */
export function localKey(file: string): Uint8Array {
  try {
    const kept = readFileSync(file);
    if (kept.length === 32) return kept;
  } catch {
    /* made below */
  }
  const key = randomBytes(32);
  try {
    writeFileSync(file, key, { mode: 0o600 });
  } catch {
    /* this launch only */
  }
  return key;
}

type Folder = { folder: string; opened: Set<string> };

/** What `open` says of a typed text: not a file address at all (null), a page to load, or a file address that is not an HTML file it can read. */
export type LocalOpen = { page: string } | { refused: true } | null;

export type LocalPages = ReturnType<typeof createLocalPages>;

export function createLocalPages({
  home = homedir(),
  key = randomBytes(32),
  session,
}: { home?: string; key?: Uint8Array; session?: () => LocalSession } = {}) {
  const folders = new Map<string, Folder>();
  let prepared: Promise<void> | undefined;
  const tokenOf = (folder: string) =>
    createHmac("sha256", key).update(folder).digest("hex").slice(0, 32);

  /** The path, query and fragment of a typed file address, or null for a text that is not one. */
  function fileOf(text: string): { file: string; search: string; hash: string } | null {
    if (/^file:/i.test(text)) {
      const url = new URL(text);
      if (url.hostname && url.hostname !== "localhost") return null;
      return { file: fileURLToPath(url), search: url.search, hash: url.hash };
    }
    if (text.startsWith("/") || text.startsWith("~/")) {
      const plain = text.startsWith("~/") ? path.join(home, text.slice(2)) : text;
      return { file: path.normalize(plain), search: "", hash: "" };
    }
    return null;
  }

  /** The address of a page under a known folder, by the real path of the file. */
  const pageOf = (token: string, folder: string, real: string, search = "", hash = "") =>
    `${prefix}${token}/${path
      .relative(folder, real)
      .split(path.sep)
      .map((part) => encodeURIComponent(part))
      .join("/")}${search}${hash}`;

  /** The folder of a page address of ours, and its path under it (still encoded), or null. */
  function parse(
    url: string,
  ): { token: string; at: Folder; pathname: string; search: string; hash: string } | null {
    if (!url.toLowerCase().startsWith(prefix)) return null;
    try {
      const parsed = new URL(url);
      const at = folders.get(parsed.hostname);
      return at
        ? {
            token: parsed.hostname,
            at,
            pathname: parsed.pathname,
            search: parsed.search,
            hash: parsed.hash,
          }
        : null;
    } catch {
      return null;
    }
  }

  async function serve(request: { url: string }): Promise<Response> {
    const page = parse(request.url);
    if (!page) return localMissing();
    return serveLocal(
      { folder: page.at.folder, opened: page.at.opened, pages: true, home },
      page.pathname,
    );
  }

  return {
    /**
     * A typed address: a page for an HTML file the person can open, `refused` for a file address that is not one (missing, a folder, not
     * HTML, over 25 MB), or null for a text that is no file address (it is then read as a web address).
     */
    open(text: string): LocalOpen {
      let given: ReturnType<typeof fileOf>;
      try {
        given = fileOf(text.trim());
      } catch {
        return { refused: true };
      }
      if (!given) return null;
      try {
        // The native call gives the name as it is on the disk: a path typed in another case is the same file, and the same folder.
        const real = realpathSync.native(given.file);
        const info = statSync(real);
        if (!info.isFile() || info.size > localLimit || !/\.html?$/i.test(real))
          return { refused: true };
        const folder = path.dirname(real);
        const token = tokenOf(folder);
        const at = folders.get(token) ?? { folder, opened: new Set<string>() };
        at.opened.add(real);
        folders.set(token, at);
        return { page: pageOf(token, folder, real, given.search, given.hash) };
      } catch {
        return { refused: true };
      }
    },

    /** Whether an address is a page of ours the person opened. */
    isPage: (url: string) => parse(url) !== null,

    /** Whether two addresses are pages of the same folder: a page may go to and frame only its own folder's pages. */
    sameFolder(a: string, b: string) {
      const one = parse(a);
      return one !== null && one.token === parse(b)?.token;
    },

    /** An address as the person and the agent read it: a page of ours as its `file:` address, anything else as it is. */
    shown(url: string): string {
      const page = parse(url);
      if (!page) return url;
      try {
        const parts = decodeURIComponent(page.pathname).split("/").filter(Boolean);
        return `${pathToFileURL(path.join(page.at.folder, ...parts)).href}${page.search}${page.hash}`;
      } catch {
        return url;
      }
    },

    /** The session local pages run in, apart from the Browser's. */
    partition: localPartition,

    /** The session closed to the network and serving the scheme, once, before the first page loads in it. */
    ready(): Promise<void> {
      return (prepared ??= (async () => {
        const own = session?.();
        if (!own) return;
        await closeToNetwork(own, localScheme);
        own.protocol.handle(localScheme, serve);
      })());
    },

    /** The handler of the scheme, in the local pages' session. */
    serve,
  };
}
