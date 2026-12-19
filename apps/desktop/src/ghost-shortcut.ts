/**
 * Ghost mode's shortcut (docs/design/ghost-mode.md): ⇧⌘J, one fixed key that turns the mode on or off from any app. It is a global
 * shortcut, so it works with a screen share in front; the View menu's item shows the same keys for when JAI is in front. Electron's
 * `register` says nothing when another app holds the keys: its return value is the only report, and `registered()` keeps it for Settings.
 */
export const GHOST_ACCELERATOR = "CommandOrControl+Shift+J";

type GlobalShortcut = {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
};

/**
 * One toggle for the global shortcut and the menu's accelerator, which are on the same keys: whichever of them answers a press, a second
 * answer inside `windowMs` is the same press, not another.
 */
export function singleToggle(toggle: () => void, windowMs = 400, now: () => number = Date.now) {
  let last = -Infinity;
  /** True when this call toggled; false when it was the second answer to a press that had been answered. */
  return (): boolean => {
    const at = now();
    if (at - last < windowMs) return false;
    last = at;
    toggle();
    return true;
  };
}

export function createGhostShortcut({
  globalShortcut,
  toggle,
  changed,
}: {
  globalShortcut: GlobalShortcut;
  toggle: () => void;
  /** Called when whether the keys are held changes, for Settings. */
  changed?: () => void;
}) {
  let held = false;
  return {
    /** Takes the keys. False when another app has them (JAI then answers only while it is in front, through the View menu). */
    register(): boolean {
      if (held) return true;
      let ok = false;
      try {
        ok = globalShortcut.register(GHOST_ACCELERATOR, toggle);
      } catch {
        ok = false;
      }
      held = ok;
      changed?.();
      return ok;
    },
    registered: () => held,
    unregister() {
      if (!held) return;
      globalShortcut.unregister(GHOST_ACCELERATOR);
      held = false;
      changed?.();
    },
  };
}
