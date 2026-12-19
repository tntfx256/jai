/**
 * JAI's macOS notifications (docs/design/notifications.md): posted only while the window is not the active one, one per key, and a click brings
 * the window forward and tells its page which one it was. Buttons show only in a signed app with the alert style (scripts/package-mac.mjs).
 */
type Shown = {
  on(event: string, listener: (...args: unknown[]) => void): void;
  show(): void;
  close(): void;
};
type Window = {
  isDestroyed(): boolean;
  isFocused(): boolean;
};
type Deps = {
  window: () => Window | null | undefined;
  /**
   * Brings the window forward, in front and with the keyboard: main.ts's `showWindow`. Showing a window alone does not make JAI the active
   * app (docs/design/fullscreen-overlay.md).
   */
  show: () => void;
  /** Ghost mode is on: no macOS banner is posted (docs/design/ghost-mode.md). */
  paused?: () => boolean;
  /**
   * A notice the main process raised on its own (a schedule's run, a permission sheet) was paused: the page is told, since it has no other
   * way to hear of it, and shows it as a toast. A notice the page itself raised needs no telling: its answer says `paused`.
   */
  onPaused?: (notice: { key: string; title: string; body: string; kind?: string }) => void;
  supported: () => boolean;
  create: (options: {
    title: string;
    subtitle?: string;
    body: string;
    actions: { type: "button"; text: string }[];
  }) => Shown;
  send: (event: { key: string; button: boolean }) => void;
};

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" ? value.replaceAll("\0", "").slice(0, max) : null;

export function createSystemNotifications({
  window,
  show,
  paused,
  onPaused,
  supported,
  create,
  send,
}: Deps) {
  /** Held until clicked or closed: a notification that is collected never says it was clicked. */
  const shown = new Map<string, Shown>();
  let failed = false;

  const focused = () => {
    const win = window();
    return Boolean(win && !win.isDestroyed() && win.isFocused());
  };

  function clear(key: unknown) {
    if (typeof key !== "string") return;
    shown.get(key)?.close();
    shown.delete(key);
  }

  function forward(key: string, button: boolean) {
    shown.delete(key);
    const win = window();
    if (!win || win.isDestroyed()) return;
    show();
    send({ key, button });
  }

  return {
    clear,
    /** Closes every notification JAI has up, for when Ghost mode turns on. A banner moved to Notification Center may stay. */
    closeAll() {
      for (const made of shown.values()) made.close();
      shown.clear();
    },
    /** `paused`: nothing was posted because Ghost mode is on, so the page shows the notice as a toast, whatever kind it is. */
    post(notice: unknown, { fromPage = false } = {}): { focused: boolean; paused?: true } {
      // In front, the page treats a notice as it always did (none for the chat on show); only behind does Ghost mode pause the banner.
      if (focused()) return { focused: true };
      if (paused?.()) {
        const value = (notice ?? {}) as Record<string, unknown>;
        const key = text(value.key, 300);
        const title = text(value.title, 100);
        if (!fromPage && key && title)
          onPaused?.({
            key,
            title,
            body: text(value.body, 250) ?? "",
            // What the toast looks like (a run that waits asks a question); the page decides what it understands.
            ...(typeof value.kind === "string" ? { kind: value.kind.slice(0, 20) } : {}),
          });
        return { focused: false, paused: true };
      }
      const value = (notice ?? {}) as Record<string, unknown>;
      const key = text(value.key, 300);
      const title = text(value.title, 100);
      if (!key || !title || !supported()) return { focused: false };
      clear(key);
      const button = text(value.button, 40);
      const made = create({
        title,
        subtitle: text(value.subtitle, 200) ?? undefined,
        body: text(value.body, 250) ?? "",
        actions: button ? [{ type: "button", text: button }] : [],
      });
      made.on("click", () => forward(key, false));
      made.on("action", () => forward(key, true));
      made.on("close", () => {
        if (shown.get(key) === made) shown.delete(key);
      });
      // An unsigned run cannot post at all: said once, and nothing else is done.
      made.on("failed", (_event, error) => {
        if (shown.get(key) === made) shown.delete(key);
        if (!failed) console.error("macOS did not show a notification:", error);
        failed = true;
      });
      shown.set(key, made);
      made.show();
      return { focused: false };
    },
  };
}
