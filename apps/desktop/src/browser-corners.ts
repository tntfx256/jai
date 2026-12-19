/**
 * The bottom corners of the page's view. The view is square (Electron's `setBorderRadius` rounds all four corners or none, and a view or
 * an image laid over a view is not clipped by a rounded parent: tried, 2026-11-29), so two small web views sit over its bottom corners,
 * each painting what the container shows there: the ground outside the container's arc, and its 1 px hairline on the arc. The page is
 * clear inside the arc. They are made when the first is asked for and are the same two for every page: placed over the page on show, at
 * its bounds, hidden when none is shown, closed with the window.
 *
 * They are as little as a web view can be. A page of their own, made here, that only paints (no script, a CSP that allows nothing), in a
 * partition of their own that is in memory (the browser's cookies are in `persist:jai-browser`), no preload, no node, muted, no
 * navigation, no pop-up, no key or mouse event. Electron has no way to make a view unfocusable: if a click in a corner gives one the
 * keyboard, it is handed back (`keyboard`: to the page that had it, or the app's; see `cornerFocused` in browser.ts), and a page that is
 * loaded again does not take it (`focusOnNavigation: false`). A key that reaches a cover is stopped there and the keyboard is handed back
 * at once, so the next one, and the app's shortcuts, are not lost.
 */
import type { BrowserWindow, WebContentsView } from "electron";
import type { CornersSpec } from "./browser.ts";

type Window = InstanceType<typeof BrowserWindow>;
type View = InstanceType<typeof WebContentsView>;

/** A partition that is not persisted: nothing of the cover's is kept, and it shares nothing with the browser's. */
const PARTITION = "jai-corners";
const COLOUR = /^#[0-9a-f]{6}$/i;
const whole = (n: number) => Number.isInteger(n) && n >= 1 && n <= 64;
const valid = (spec: CornersSpec) =>
  whole(spec.radius) && whole(spec.ring) && COLOUR.test(spec.ground) && COLOUR.test(spec.hairline);

/**
 * One cover's page. The arc's centre is the cover's inner top corner (`100% 0` for the left one, `0 0` for the right): clear up to
 * `radius`, the hairline across the next `ring`, the ground beyond. Each edge is a pixel wide ramp centred on its radius, so it is smooth.
 */
export function coverPage(
  side: "left" | "right",
  { radius, ring, ground, hairline }: Pick<CornersSpec, "radius" | "ring" | "ground" | "hairline">,
): string {
  const centre = side === "left" ? "100% 0" : "0 0";
  const outer = radius + ring;
  const paint =
    `radial-gradient(circle at ${centre}, transparent ${radius - 0.5}px, ${hairline} ${radius + 0.5}px, ` +
    `${hairline} ${outer - 0.5}px, ${ground} ${outer + 0.5}px)`;
  return (
    `<!doctype html><meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">` +
    `<style>html,body{margin:0;height:100%;overflow:hidden;background:${paint};user-select:none;cursor:default}</style>`
  );
}

export function createCorners(options: {
  Views: typeof WebContentsView;
  window(): Window | null | undefined;
  /** Hands the keyboard back when a cover took it (a click in a corner, a key that reached it). */
  keyboard?: { give(): void };
}) {
  let covers: [View, View] | null = null;
  let closed = false;
  /** What each cover's page was painted for: empty for one that is not painted, or whose page crashed (it is painted at the next `set`). */
  let painted = ["", ""];
  let placed = "";
  let visible = false;

  const parent = (): Window | null => {
    const win = options.window();
    return win && !win.isDestroyed() ? win : null;
  };
  const make = (): View => {
    const view = new options.Views({
      webPreferences: {
        partition: PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
        webSecurity: true,
        disableDialogs: true,
        navigateOnDragDrop: false,
        // A page that is loaded again (a theme, a zoom) takes the keyboard when it is, unless told not to.
        focusOnNavigation: false,
      },
    });
    view.setBackgroundColor("#00000000");
    const contents = view.webContents;
    contents.setAudioMuted(true);
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    const stop = (event: { preventDefault(): void }) => event.preventDefault();
    contents.on("will-navigate", stop);
    contents.on("will-frame-navigate", stop);
    contents.on("before-mouse-event", stop);
    const giveBack = () => options.keyboard?.give();
    contents.on("before-input-event", (event) => {
      stop(event);
      giveBack();
    });
    contents.on("focus", giveBack);
    // A crashed page is painted again at the next `set`, not at once: a page that crashes as it loads would be loaded in a loop.
    contents.on("render-process-gone", () => {
      const at = covers?.indexOf(view) ?? -1;
      if (at >= 0) painted[at] = "";
    });
    return view;
  };
  /** Electron leaves a view that was destroyed with no `webContents`. */
  const gone = (cover: View) => !cover.webContents || cover.webContents.isDestroyed();
  /** Takes both covers out of the window and closes what is left of them; one that cannot be closed does not stop the other. */
  const discard = () => {
    const win = parent();
    for (const cover of covers ?? []) {
      try {
        win?.contentView.removeChildView(cover);
      } catch {
        /* the window may be going */
      }
      try {
        if (!gone(cover)) cover.webContents.close();
      } catch {
        /* already closed */
      }
    }
    covers = null;
    painted = ["", ""];
    placed = "";
    visible = false;
  };
  /** Added again, which makes a view the topmost: the covers are over every page view in the window. */
  const raise = () => {
    const win = parent();
    if (win && covers && !covers.some(gone))
      for (const cover of covers) win.contentView.addChildView(cover);
  };

  return {
    /** Puts the covers over the bottom corners of `spec.bounds`, or hides them (`null`). */
    set(spec: CornersSpec | null) {
      const win = parent();
      if (closed || !win) return;
      if (
        !spec ||
        !valid(spec) ||
        spec.bounds.width < 2 * spec.radius ||
        spec.bounds.height < 2 * spec.radius
      ) {
        if (covers && visible) for (const cover of covers) cover.setVisible(false);
        visible = false;
        return;
      }
      const { bounds, radius, ring } = spec;
      // Either one gone (destroyed under us) and the pair is made again.
      if (covers?.some(gone)) discard();
      const fresh = !covers;
      covers ??= [make(), make()];
      if (fresh) raise();
      const paint = `${radius},${ring},${spec.ground},${spec.hairline}`;
      (["left", "right"] as const).forEach((side, i) => {
        if (painted[i] === paint) return;
        painted[i] = paint;
        const html = "data:text/html;charset=utf-8," + encodeURIComponent(coverPage(side, spec));
        void covers![i].webContents.loadURL(html).catch(() => {});
      });
      // The hairline's band outside the page's rectangle is under the left one and the right one: each is a square of radius + ring.
      const size = radius + ring;
      const y = bounds.y + bounds.height - radius;
      const where = `${bounds.x},${bounds.width},${y},${size}`;
      if (where !== placed) {
        placed = where;
        covers[0].setBounds({ x: bounds.x - ring, y, width: size, height: size });
        covers[1].setBounds({ x: bounds.x + bounds.width - radius, y, width: size, height: size });
      }
      if (!visible) {
        visible = true;
        for (const cover of covers) cover.setVisible(true);
        raise();
      }
    },
    /** A page view was added to the window: the covers go back over it. */
    raise,
    /** The main window is closing: the covers go with it. */
    destroy() {
      closed = true;
      discard();
    },
  };
}
