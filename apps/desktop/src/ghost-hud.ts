/**
 * The small answer to Ghost mode's shortcut (docs/design/ghost-mode.md): "Ghost Mode On" or "Off" for about a second and a half, in a window of
 * its own, when the shortcut is used with another app in front. That app keeps the keyboard: the window is not focusable and is shown
 * without taking focus. It is protected from capture before its first frame, like the main window, and is never shown while JAI is the
 * active app, where the switch, the menu's check and the toolbar already change.
 */
type HudWindow = {
  isDestroyed(): boolean;
  setContentProtection(on: boolean): void;
  setIgnoreMouseEvents(ignore: boolean): void;
  setAlwaysOnTop(flag: boolean, level?: string): void;
  setVisibleOnAllWorkspaces(
    visible: boolean,
    options?: { visibleOnFullScreen?: boolean; skipTransformProcessType?: boolean },
  ): void;
  loadURL(url: string): Promise<void>;
  showInactive(): void;
  hide(): void;
  close(): void;
};
type Deps = {
  create: () => HudWindow;
  /** The bird, in its two forms, as PNG data URLs read from the tray icons (one source: bird.svg). */
  birds: () => { on: string; off: string };
  /** JAI is the active app: nothing is shown. */
  jaiInFront: () => boolean;
  after?: (fn: () => void, ms: number) => unknown;
  cancel?: (timer: unknown) => void;
};
export const HUD_MS = 1500;
const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export function hudPage(on: boolean, birds: { on: string; off: string }) {
  const bird = on ? birds.on : birds.off;
  return `data:text/html;charset=utf-8,${encodeURIComponent(
    `<!doctype html><meta charset="utf-8"><style>
      html,body{margin:0;height:100%;background:transparent;overflow:hidden;font:600 15px -apple-system,system-ui,sans-serif}
      .hud{box-sizing:border-box;height:100%;display:flex;align-items:center;gap:12px;padding:0 20px;border-radius:18px;
        background:rgba(28,28,30,.86);color:#fff;-webkit-backdrop-filter:blur(20px)}
      .bird{width:28px;height:28px;background:#fff;-webkit-mask:url("${bird}") center/contain no-repeat}
    </style><div class="hud"><span class="bird"></span><span>${escape(on ? "Ghost Mode On" : "Ghost Mode Off")}</span></div>`,
  )}`;
}

export function createGhostHud({
  create,
  birds,
  jaiInFront,
  after = setTimeout,
  cancel = clearTimeout as (t: unknown) => void,
}: Deps) {
  let win: HudWindow | null = null;
  let timer: unknown = null;
  const make = (): HudWindow => {
    if (win && !win.isDestroyed()) return win;
    win = create();
    // Before anything is drawn, so no frame of it is ever captured.
    win.setContentProtection(true);
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, "screen-saver");
    // The default process-type switch hides the window and the Dock, and JAI is to stay a regular app.
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    return win;
  };
  return {
    async show(on: boolean) {
      if (jaiInFront()) return;
      const hud = make();
      if (timer) cancel(timer);
      await hud.loadURL(hudPage(on, birds()));
      hud.showInactive();
      timer = after(() => {
        timer = null;
        if (!hud.isDestroyed()) hud.hide();
      }, HUD_MS);
    },
    dispose() {
      if (timer) cancel(timer);
      timer = null;
      if (win && !win.isDestroyed()) win.close();
      win = null;
    },
  };
}
