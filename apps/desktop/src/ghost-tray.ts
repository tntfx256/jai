/**
 * JAI's icon in the menu bar (docs/design/ghost-mode.md, docs/design/fullscreen-overlay.md): the bird, outlined (alone) while Ghost mode is
 * on and contained (knocked out of a rounded square) when it is off. It is always there: shown once at start and kept until JAI quits. Its menu is Ask About This Screen (first, in a group of its own, with a second line
 * while Screen Recording is off), Ghost Mode (checked when on, with ⇧⌘J), Keep JAI on Top (checked when on, off by default), Open JAI
 * (always) and Hide JAI (while the window is shown), Settings… and Quit JAI. The icon is not part of
 * JAI's window, so a share of the whole screen shows it.
 */
type Menu = unknown;
type TrayLike = {
  setImage(image: unknown): void;
  setToolTip(tip: string): void;
  setContextMenu(menu: Menu): void;
  destroy(): void;
  isDestroyed(): boolean;
};
export type TrayItem = {
  label?: string;
  /** A second line under the label (macOS 14.4 and later; older systems ignore it). */
  sublabel?: string;
  type?: "checkbox" | "separator";
  checked?: boolean;
  accelerator?: string;
  registerAccelerator?: boolean;
  click?: () => void;
};
type Deps = {
  /** An icon by file: `jaiTemplate.png` (contained) or `jai-ghostTemplate.png` (alone), each with its @2x beside it. */
  image: (file: string) => unknown;
  create: (image: unknown) => TrayLike;
  menu: (items: TrayItem[]) => Menu;
  ghost: () => boolean;
  /** Whether JAI's window stays above other apps (Keep JAI on Top, off by default). */
  onTop: () => boolean;
  windowVisible: () => boolean;
  /** Whether JAI can take a picture of the screen now: Screen Recording is on. Off: the item says so on a second line. */
  screenReady: () => boolean;
  /** Ask About This Screen. */
  askScreen: () => void;
  toggleGhost: () => void;
  toggleOnTop: () => void;
  openWindow: () => void;
  hideWindow: () => void;
  openSettings: () => void;
  quit: () => void;
};

export const TRAY_ICON_CONTAINED = "jaiTemplate.png";
export const TRAY_ICON_ALONE = "jai-ghostTemplate.png";
/** The words of the item and of its second line: the same as the composer's and the design boards' (ScreenCapture.tsx `SCREEN_ASK`, `SCREEN_NEEDS`; a test holds them equal). */
export const ASK_LABEL = "Ask About This Screen";
export const ASK_NEEDS_ACCESS = "Needs Screen Recording";

export function trayItems(
  deps: Pick<
    Deps,
    | "ghost"
    | "onTop"
    | "toggleOnTop"
    | "windowVisible"
    | "screenReady"
    | "askScreen"
    | "toggleGhost"
    | "openWindow"
    | "hideWindow"
    | "openSettings"
    | "quit"
  >,
): TrayItem[] {
  return [
    // Not dimmed with access off: choosing it opens JAI with a new chat and the way to turn Screen Recording on.
    {
      label: ASK_LABEL,
      ...(deps.screenReady() ? {} : { sublabel: ASK_NEEDS_ACCESS }),
      click: deps.askScreen,
    },
    { type: "separator" },
    {
      label: "Ghost Mode",
      type: "checkbox",
      checked: deps.ghost(),
      // Shown for the keys; the menu is used from anywhere, and the global shortcut answers them.
      accelerator: "CmdOrCtrl+Shift+J",
      registerAccelerator: false,
      click: deps.toggleGhost,
    },
    // Off by default: JAI is an ordinary window that goes behind the app clicked. On, it stays above every app, a full-screen one too.
    { label: "Keep JAI on Top", type: "checkbox", checked: deps.onTop(), click: deps.toggleOnTop },
    // Always there: JAI may be shown but behind another app (it is an ordinary window unless kept on top), so Hide alone would leave no way to bring it forward.
    { label: "Open JAI", click: deps.openWindow },
    ...(deps.windowVisible() ? [{ label: "Hide JAI", click: deps.hideWindow }] : []),
    { type: "separator" },
    { label: "Settings…", click: deps.openSettings },
    { type: "separator" },
    { label: "Quit JAI", click: deps.quit },
  ];
}

export function createGhostTray(deps: Deps) {
  /** Kept: a Tray that is not referenced is collected and its icon goes. */
  let tray: TrayLike | null = null;
  const alive = () => (tray && !tray.isDestroyed() ? tray : null);
  const apply = (made: TrayLike) => {
    const on = deps.ghost();
    made.setImage(deps.image(on ? TRAY_ICON_ALONE : TRAY_ICON_CONTAINED));
    made.setToolTip(on ? "JAI, Ghost Mode on" : "JAI");
    made.setContextMenu(deps.menu(trayItems(deps)));
  };
  return {
    shown: () => alive() !== null,
    /** Shows the icon, once at start: asked again, it brings the one that is up to date with the mode and the window. */
    show() {
      const existing = alive();
      if (existing) return apply(existing);
      tray = deps.create(deps.image(deps.ghost() ? TRAY_ICON_ALONE : TRAY_ICON_CONTAINED));
      apply(tray);
    },
    /** At quit, and only then: nothing in JAI takes the icon away. */
    destroy() {
      alive()?.destroy();
      tray = null;
    },
    /** The mode, the window or Screen Recording changed: the icon, tooltip and menu say so. */
    refresh() {
      const made = alive();
      if (made) apply(made);
    },
  };
}
