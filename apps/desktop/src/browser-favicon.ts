/**
 * A site's icon for its tab. Which files it may come from is the page's to say (`page-favicon-updated`), so nothing here trusts them:
 * - only http and https addresses with no user name or password, none over plain http for a page that is not, and `data:` images that are
 *   pictures made of pixels. An SVG is a document, and is refused;
 * - fetched in the browser's own session with no cookies, no referrer and nothing kept, following at most `MAX_HOPS` redirects (each checked
 *   as the first was), up to `MAX_ICON_BYTES` in `ICON_TIMEOUT_MS`;
 * - one at a time for each tab, with a pause between two, and few at once in all: a page that names icons without end costs no more than
 *   one that names a new one every `ICON_GAP_MS` (only its latest names are looked at);
 * - decoded where the page itself is, in its sandboxed process (an isolated world: the page's scripts neither see nor change it), and never
 *   in the app. What comes back is `ICON_BYTES` bytes of pixels or nothing, and the pane draws them with `putImageData`.
 * Kept in memory only. No Electron is imported: main gives the request, the tab its contents.
 */

/** The icon is this many pixels a side, four bytes each (RGBA). */
export const ICON_SIDE = 32;
export const ICON_BYTES = ICON_SIDE * ICON_SIDE * 4;
export const MAX_ICON_BYTES = 128 * 1024;
export const ICON_TIMEOUT_MS = 5_000;
/** How many of the files a page names are tried, in its order. */
export const MAX_CANDIDATES = 4;
export const MAX_HOPS = 3;
/** The least time between two looks for one page's icon, and how many are looked for at once. */
export const ICON_GAP_MS = 1_000;
export const MAX_AT_ONCE = 3;
/** How many icons are kept, by the file they came from. */
const KEPT = 64;
/** The isolated world the pixels are decoded in: any number no other code of the app uses in a page. */
const WORLD = 1977;

const RASTER =
  /^data:image\/(?:png|jpeg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)(?:;[a-z0-9=._-]+)*;base64,([a-z0-9+/]+={0,2})$/i;

/** Whether an icon of a page at `page` may be fetched from this address. */
export function allowedIcon(address: unknown, page: string): address is string {
  if (typeof address !== "string" || address.length > 4096) return false;
  try {
    const url = new URL(address);
    if (url.username || url.password) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && new URL(page).protocol === "http:";
  } catch {
    return false;
  }
}

/** The files of an icon worth trying, in the page's order. */
export function iconCandidates(named: unknown, page: string): string[] {
  if (!Array.isArray(named)) return [];
  const found: string[] = [];
  for (const address of named) {
    if (found.length >= MAX_CANDIDATES) break;
    if (found.includes(address)) continue;
    const data =
      typeof address === "string" &&
      address.startsWith("data:") &&
      address.length <= MAX_ICON_BYTES * 1.4 + 100 &&
      RASTER.test(address);
    if (data || allowedIcon(address, page)) found.push(address);
  }
  return found;
}

/** What of Electron's `net.request` the fetch uses. */
export type IconRequest = {
  on(event: string, listener: (...args: any[]) => void): unknown;
  followRedirect(): void;
  abort(): void;
  end(): void;
};
export type IconResponse = {
  statusCode: number;
  headers: Record<string, string | string[]>;
  on(event: string, listener: (...args: any[]) => void): unknown;
};

/** The bytes of an icon's file, or null. `request` makes a request of the browser's session (main.ts `iconRequest`). */
export function fetchIcon(
  request: (url: string) => IconRequest,
  address: string,
  page: string,
  timeoutMs = ICON_TIMEOUT_MS,
): Promise<Uint8Array | null> {
  const data = RASTER.exec(address);
  if (data) {
    const bytes = new Uint8Array(Buffer.from(data[1], "base64"));
    return Promise.resolve(bytes.length > 0 && bytes.length <= MAX_ICON_BYTES ? bytes : null);
  }
  if (!allowedIcon(address, page)) return Promise.resolve(null);
  return new Promise((resolve) => {
    let made: IconRequest | undefined;
    let done = false;
    const end = (bytes: Uint8Array | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (bytes === null)
        try {
          made?.abort();
        } catch {}
      resolve(bytes);
    };
    const timer = setTimeout(() => end(null), timeoutMs);
    (timer as { unref?(): void }).unref?.();
    try {
      made = request(address);
      let hops = 0;
      made.on("redirect", (_status: number, _method: string, to: string) => {
        if (done) return;
        if (++hops > MAX_HOPS || !allowedIcon(to, page)) return end(null);
        made?.followRedirect();
      });
      made.on("error", () => end(null));
      made.on("abort", () => end(null));
      made.on("response", (response: IconResponse) => {
        // Listened to whatever becomes of it: an error nobody hears would end the app.
        response.on("error", () => end(null));
        const type = [response.headers["content-type"] ?? ""].flat().join(" ");
        if (response.statusCode !== 200 || /svg|html|xml/i.test(type)) return end(null);
        const parts: Buffer[] = [];
        let size = 0;
        response.on("data", (part: Buffer) => {
          if (done) return;
          size += part.length;
          if (size > MAX_ICON_BYTES) return end(null);
          parts.push(part);
        });
        response.on("aborted", () => end(null));
        response.on("end", () => end(size > 0 ? new Uint8Array(Buffer.concat(parts)) : null));
      });
      made.end();
    } catch {
      end(null);
    }
  });
}

/** An SVG that says it is something else is still a document. */
const looksLikeMarkup = (bytes: Uint8Array) =>
  /^(?:﻿|\s)*</.test(Buffer.from(bytes.subarray(0, 64)).toString("utf8"));

/** The page's side: the bytes, decoded and drawn at 32x32, as the canvas's pixels. */
const decodeSource = (base64: string) => `(async () => {
  const text = atob(${JSON.stringify(base64)});
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  const image = await createImageBitmap(new Blob([bytes]));
  if (!image.width || !image.height) return null;
  const scale = Math.min(${ICON_SIDE} / image.width, ${ICON_SIDE} / image.height);
  const [w, h] = [image.width * scale, image.height * scale];
  const canvas = new OffscreenCanvas(${ICON_SIDE}, ${ICON_SIDE});
  const context = canvas.getContext("2d");
  context.imageSmoothingQuality = "high";
  context.drawImage(image, (${ICON_SIDE} - w) / 2, (${ICON_SIDE} - h) / 2, w, h);
  let out = "";
  for (const byte of context.getImageData(0, 0, ${ICON_SIDE}, ${ICON_SIDE}).data) out += String.fromCharCode(byte);
  return btoa(out);
})()`;

export type IconPage = {
  isDestroyed(): boolean;
  executeJavaScriptInIsolatedWorld?(world: number, scripts: { code: string }[]): Promise<unknown>;
};

/** The pixels of an icon's bytes, decoded in the page's process, or null. A page that does not answer gives none. */
export async function decodeIcon(
  contents: IconPage,
  bytes: Uint8Array,
  timeoutMs = ICON_TIMEOUT_MS,
): Promise<Uint8Array | null> {
  if (looksLikeMarkup(bytes) || contents.isDestroyed()) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      contents.executeJavaScriptInIsolatedWorld?.(WORLD, [
        { code: decodeSource(Buffer.from(bytes).toString("base64")) },
      ]),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        (timer as { unref?(): void }).unref?.();
      }),
    ]);
    // The page's process answered: it is checked as anything of a page's is. A canvas with nothing drawn on it is no icon.
    if (typeof answer !== "string" || answer.length > ICON_BYTES * 2) return null;
    const pixels = new Uint8Array(Buffer.from(answer, "base64"));
    return pixels.length === ICON_BYTES && pixels.some((byte) => byte !== 0) ? pixels : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** One page's looks for its icon: whether one runs, when the last ended, and the latest names that wait. */
type Look = {
  running: boolean;
  endedAt: number;
  waiting: { named: unknown; page: string; done: (pixels: Uint8Array | null) => void } | null;
};

/**
 * The icons of a browser's tabs: a page names its files, and the first that is a picture is its icon. Kept by file. A look that newer names
 * came before it ran finds nothing.
 */
export function createIcons(request: (url: string) => IconRequest, gapMs = ICON_GAP_MS) {
  const kept = new Map<string, Uint8Array>();
  const looks = new WeakMap<IconPage, Look>();
  let atOnce = 0;
  const queue: (() => void)[] = [];
  const turn = () =>
    new Promise<void>((resolve) => {
      if (atOnce < MAX_AT_ONCE) {
        atOnce++;
        resolve();
      } else queue.push(resolve);
    });
  const done = () => {
    const next = queue.shift();
    if (next) next();
    else atOnce--;
  };

  async function look(
    contents: IconPage,
    named: unknown,
    page: string,
  ): Promise<Uint8Array | null> {
    for (const address of iconCandidates(named, page)) {
      if (contents.isDestroyed()) return null;
      const had = kept.get(address);
      if (had) return had;
      const bytes = await fetchIcon(request, address, page);
      const pixels = bytes && (await decodeIcon(contents, bytes));
      if (!pixels) continue;
      kept.set(address, pixels);
      for (const oldest of kept.keys()) {
        if (kept.size <= KEPT) break;
        kept.delete(oldest);
      }
      return pixels;
    }
    return null;
  }
  async function run(contents: IconPage, state: Look) {
    state.running = true;
    try {
      while (state.waiting) {
        const rest = state.endedAt + gapMs - Date.now();
        if (rest > 0)
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, rest);
            (timer as { unref?(): void }).unref?.();
          });
        await turn();
        try {
          // Read only now: newer names may have come while this waited.
          const asked = state.waiting;
          state.waiting = null;
          asked.done(await look(contents, asked.named, asked.page).catch(() => null));
        } finally {
          done();
          state.endedAt = Date.now();
        }
      }
    } finally {
      state.running = false;
    }
  }
  return {
    find(contents: IconPage, named: unknown, page: string): Promise<Uint8Array | null> {
      let state = looks.get(contents);
      if (!state) looks.set(contents, (state = { running: false, endedAt: 0, waiting: null }));
      const of = state;
      return new Promise((resolve) => {
        of.waiting?.done(null);
        of.waiting = { named, page, done: resolve };
        if (!of.running) void run(contents, of);
      });
    },
  };
}
export type Icons = ReturnType<typeof createIcons>;
