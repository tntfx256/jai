/**
 * The main window's page runs in its own process. When that process goes (it crashed, ran out of memory, or something outside JAI killed
 * it), the window stays open with nothing in it, and the app's main process, which holds the engine, runs on. So the page is loaded again.
 * A page that goes again soon after a reload would be loaded in a loop: the second time within `withinMs` it is not reloaded, and the window
 * says what happened instead (`giveUp`). A page that ended cleanly (the window closing) is left alone.
 */
export const RELOAD_WITHIN_MS = 60_000;

type Listener = (...args: any[]) => void;
export type RecoverablePage = {
  on(event: string, listener: Listener): unknown;
  removeListener(event: string, listener: Listener): unknown;
  isDestroyed(): boolean;
  reload(): void;
};

export function recoverMainPage(
  contents: RecoverablePage,
  {
    giveUp,
    now = Date.now,
    withinMs = RELOAD_WITHIN_MS,
    log = (text: string) => console.error(text),
  }: {
    /** Shows, in the window, that its page stopped again and was not reloaded. */
    giveUp: () => void;
    now?: () => number;
    withinMs?: number;
    log?: (text: string) => void;
  },
): () => void {
  let reloadedAt = -Infinity;
  const gone = (_event: unknown, details?: { reason?: string; exitCode?: number }) => {
    const reason = details?.reason ?? "unknown";
    if (reason === "clean-exit" || contents.isDestroyed()) return;
    if (now() - reloadedAt < withinMs) {
      log(`The window's page stopped again (${reason}); it is not loaded again.`);
      giveUp();
      return;
    }
    log(`The window's page stopped (${reason}); loading it again.`);
    reloadedAt = now();
    contents.reload();
  };
  contents.on("render-process-gone", gone);
  return () => contents.removeListener("render-process-gone", gone);
}

/** What the window shows when its page stopped twice in a short time: a page of its own, with no script. */
export const stoppedPage =
  "data:text/html;charset=utf-8," +
  encodeURIComponent(
    `<!doctype html><meta charset="utf-8"><title>JAI</title>` +
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">` +
      `<style>body{margin:0;height:100vh;display:grid;place-items:center;background:#ecebe9;color:#1d1d1f;` +
      `font:14px -apple-system,system-ui,sans-serif;-webkit-app-region:drag}@media(prefers-color-scheme:dark){body{background:#1f1f20;color:#f2f2f3}}` +
      `p{max-width:420px;text-align:center;line-height:1.5}</style>` +
      `<p>JAI’s window stopped twice within a minute. Your chats are safe. Quit JAI (⌘Q) and open it again.</p>`,
  );
