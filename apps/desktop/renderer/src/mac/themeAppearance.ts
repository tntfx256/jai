import {
  emptyThemeStore,
  type ThemeMode,
  type ThemeStore,
  type ThemeStoreSnapshot,
} from "@tntfx/jai-theme";
import { applyThemePalette, watchThemeAccessibility } from "@jai/ui/lib/theme-appearance";

const emptySnapshot = (recovered = false): ThemeStoreSnapshot => ({
  store: emptyThemeStore(),
  recovered,
  revision: "missing",
});
let snapshot: ThemeStoreSnapshot | undefined;
let mode: ThemeMode = "light";
let saving = false;
let watching = false;
const listeners = new Set<() => void>();

/** Synchronous narrow preload bridge: the profile owner reads only themes.json. No cached localStorage copy. */
function read(): ThemeStoreSnapshot {
  try {
    return window.jai?.themeRead?.() ?? emptySnapshot();
  } catch {
    return emptySnapshot(true);
  }
}

export function getThemeAppearance(): ThemeStoreSnapshot {
  return (snapshot ??= read());
}

export function subscribeThemeAppearance(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function paint() {
  applyThemePalette(document.documentElement, getThemeAppearance().store, mode);
}

export function applyThemeMode(next: ThemeMode): void {
  mode = next;
  paint();
  if (!watching) {
    watching = true;
    watchThemeAccessibility(paint);
  }
}

/** The bootstrap script runs before the stylesheet and React mount; no settings state or listeners live here. */
export function bootstrapThemeAppearance(): void {
  let choice: string | null = null;
  try {
    choice = localStorage.getItem("jai-appearance");
  } catch {
    /* System is the default. */
  }
  const initial =
    choice === "light" || choice === "dark"
      ? choice
      : matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  applyThemePalette(document.documentElement, read().store, initial);
}

/** Activate only after the host has atomically committed the validated document. */
export async function saveThemeAppearance(next: ThemeStore): Promise<ThemeStoreSnapshot> {
  if (saving) throw new Error("Wait for the current theme change to finish.");
  if (!window.jai?.themeWrite) throw new Error("Theme storage is unavailable.");
  saving = true;
  try {
    snapshot = await window.jai.themeWrite(next, getThemeAppearance().revision);
    paint();
    for (const notify of listeners) notify();
    return snapshot;
  } finally {
    saving = false;
  }
}

/** Retry a read after a failed storage write or a changed host revision. */
export function refreshThemeAppearance(): void {
  snapshot = read();
  paint();
  for (const notify of listeners) notify();
}
