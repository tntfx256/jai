/**
 * A picture of the screen (docs/design/fullscreen-overlay.md). Electron is never imported: everything that touches the system comes in
 * through `Deps`, so the rules run under plain node in tests (screen-capture.test.mjs) and main.ts gives the real calls, as ghost-hud.ts does.
 *
 * - What is captured: the whole display it is given (the one the pointer is on, or the one JAI's window is on), never another display. A
 *   source that is not that display's is `failed`, not a fallback.
 * - Access: Screen Recording is read with `getMediaAccessStatus("screen")` and is never asked for here by a capture. Off is
 *   `needs-access`. On now but not when JAI started is `needs-reopen`: macOS gives a grant to a running app only when it is opened again
 *   (docs/design/fullscreen-overlay.md R12), and a picture taken before that can be the wallpaper alone. Neither takes a picture.
 * - `requestAccess` is the one place macOS is asked: a one-pixel request, which is what makes the system show its own question (and lists
 *   JAI in System Settings) the first time. It does not return until the person has answered it, so it has a time limit.
 * - Every wait has a time limit: a capture that does not return (the system's question can hold it, R10 and R11) is `failed`, and what
 *   arrives after is dropped.
 * - JAI's window is away only for the moment: it comes back at `slowMs` (about a second) whether or not the request has returned, and at once
 *   on abort, so the notice that says macOS is asking, and its Cancel, are never inside a window that is not there. The request goes on
 *   (a picture that arrives late still comes back as `ok`) unless it was aborted. `onSlow` is called at that same moment, for the caller
 *   that has something to show.
 * - The picture is a PNG no larger than the engine takes without scaling it down (2048 px on its long side), so it is not scaled twice.
 */

export type ScreenOutcome =
  | { kind: "ok"; png: Uint8Array; width: number; height: number; at: Date }
  | { kind: "needs-access" }
  | { kind: "needs-reopen" }
  | { kind: "failed" };
export type ScreenAccess = "granted" | "needs-access" | "needs-reopen";

export type DisplayLike = {
  id: number;
  size: { width: number; height: number };
  scaleFactor: number;
};
type ThumbnailLike = {
  isEmpty(): boolean;
  toPNG(): Uint8Array;
  getSize(): { width: number; height: number };
};
export type SourceLike = { display_id: string; thumbnail: ThumbnailLike };

export type ScreenCaptureDeps = {
  /** `systemPreferences.getMediaAccessStatus("screen")`. */
  access: () => string;
  /** `desktopCapturer.getSources({ types: ["screen"], thumbnailSize })`. */
  sources: (thumbnailSize: { width: number; height: number }) => Promise<SourceLike[]>;
  now?: () => Date;
  after?: (fn: () => void, ms: number) => unknown;
  cancel?: (timer: unknown) => void;
  /** Longest wait for a picture, and for the person to answer macOS's question. */
  captureMs?: number;
  promptMs?: number;
  /** How long JAI's window is away before it comes back whether or not the picture has been taken. */
  slowMs?: number;
  /** The long side of the picture, in pixels. */
  maxEdge?: number;
};

export const CAPTURE_MS = 30_000;
export const SLOW_MS = 1_200;
export const PROMPT_MS = 60_000;
export const MAX_EDGE = 2048;

/** The size of the request for a display: its pixels, brought down to `maxEdge` on the long side, never up. */
export function thumbnailSize(display: DisplayLike, maxEdge = MAX_EDGE) {
  const width = Math.max(1, Math.round(display.size.width * (display.scaleFactor || 1)));
  const height = Math.max(1, Math.round(display.size.height * (display.scaleFactor || 1)));
  const k = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/** The file name the picture is given: the time on the Mac's clock, to the minute ("Screen 14.02.png"; a colon is not for file names). */
export function screenFileName(at: Date) {
  const two = (n: number) => String(n).padStart(2, "0");
  return `Screen ${two(at.getHours())}.${two(at.getMinutes())}.png`;
}

export function createScreenCapture(deps: ScreenCaptureDeps) {
  const now = deps.now ?? (() => new Date());
  const after = deps.after ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancel = deps.cancel ?? ((timer: unknown) => clearTimeout(timer as NodeJS.Timeout));
  const captureMs = deps.captureMs ?? CAPTURE_MS;
  const promptMs = deps.promptMs ?? PROMPT_MS;
  const slowMs = deps.slowMs ?? SLOW_MS;
  const readAccess = () => {
    try {
      return deps.access();
    } catch {
      return "unknown";
    }
  };
  /** Seen once, as JAI starts: a grant that is seen only later is not yet one macOS gives this process. */
  const grantedAtLaunch = readAccess() === "granted";

  /** `work`, or `limit` once `ms` has passed: what comes after is dropped, never used. */
  const within = <T>(work: Promise<T>, ms: number, limit: T): Promise<T> =>
    new Promise<T>((resolve) => {
      const timer = after(() => resolve(limit), ms);
      work.then(
        (value) => {
          cancel(timer);
          resolve(value);
        },
        () => {
          cancel(timer);
          resolve(limit);
        },
      );
    });

  /** Whether a picture can be taken now, and if not, which of the two things is missing. */
  function access(): ScreenAccess {
    if (readAccess() !== "granted") return "needs-access";
    return grantedAtLaunch ? "granted" : "needs-reopen";
  }

  /**
   * The picture of `display`. `aside` is called once access is known to be there and just before the request, and what it returns brings JAI's
   * window back: it is called once, at the first of the picture, `slowMs` later, and an abort. `onSlow` is called at `slowMs` if the picture
   * has not come. An abort ends the wait at once as `failed`, for a caller that drops the answer.
   */
  async function capture(
    display: DisplayLike,
    options: {
      aside?: () => Promise<() => void> | (() => void);
      onSlow?: () => void;
      signal?: AbortSignal;
    } = {},
  ): Promise<ScreenOutcome> {
    const state = access();
    if (state !== "granted") return { kind: state };
    let restore: (() => void) | undefined;
    try {
      restore = options.aside ? await options.aside() : undefined;
    } catch {
      // Not stepping aside is not a reason to take no picture: JAI would be in it, which the person sees before sending.
    }
    let back = false;
    const comeBack = () => {
      if (back) return;
      back = true;
      try {
        restore?.();
      } catch {}
    };
    let slow: unknown = after(() => {
      slow = null;
      comeBack();
      options.onSlow?.();
    }, slowMs);
    const { signal } = options;
    const aborted = new Promise<null>((resolve) => {
      if (signal?.aborted) resolve(null);
      else signal?.addEventListener("abort", () => resolve(null), { once: true });
    });
    try {
      const size = thumbnailSize(display, deps.maxEdge);
      const found = await Promise.race([
        within<SourceLike[] | null>(deps.sources(size), captureMs, null),
        aborted,
      ]);
      if (signal?.aborted) return { kind: "failed" };
      const source = found?.find((one) => one.display_id === String(display.id));
      if (!source || source.thumbnail.isEmpty()) return { kind: "failed" };
      const png = source.thumbnail.toPNG();
      if (!png?.byteLength) return { kind: "failed" };
      const { width, height } = source.thumbnail.getSize();
      return { kind: "ok", png, width, height, at: now() };
    } catch {
      return { kind: "failed" };
    } finally {
      if (slow !== null) cancel(slow);
      comeBack();
    }
  }

  /**
   * Lets macOS ask its question (the first time; afterwards nothing is shown) and waits for the answer. What the person answered is read
   * after: still off is `needs-access`; on is `needs-reopen`, since a running JAI is not given the grant until it is opened again. (On at
   * launch and on now is a grant that came back while JAI ran: nothing is missing, and the answer is `failed`, so the person tries again.)
   */
  let asking: Promise<Exclude<ScreenOutcome, { kind: "ok" }>> | null = null;
  function requestAccess(): Promise<Exclude<ScreenOutcome, { kind: "ok" }>> {
    asking ??= (async () => {
      try {
        await within<unknown>(deps.sources({ width: 1, height: 1 }), promptMs, null);
      } catch {
        // The answer is read below, whatever the request did.
      }
      const state = access();
      return state === "granted" ? { kind: "failed" as const } : { kind: state };
    })().finally(() => {
      asking = null;
    });
    return asking;
  }

  return { access, capture, requestAccess };
}
export type ScreenCapture = ReturnType<typeof createScreenCapture>;
