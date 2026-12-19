/** What the person chose in Settings: System follows the phone, the others stay as chosen. Kept as the Mac keeps it (`jai-appearance`). */
import {
  emptyThemeStore,
  parseThemeStore,
  serializeThemeStore,
  type ThemeStore,
} from "@tntfx/jai-theme";
import { applyThemePalette, watchThemeAccessibility } from "@jai/ui/lib/theme-appearance";

export type Appearance = "system" | "light" | "dark";
const KEY = "jai-appearance";
const THEME_KEY = "themes.json";
export interface MobileThemeSnapshot {
  store: ThemeStore;
  recovered: boolean;
}

let snapshot: MobileThemeSnapshot | undefined;
let kept: string | null = null;
let currentMode: Appearance | undefined;
let initialized = false;
const listeners = new Set<() => void>();

export function appearance(): Appearance {
  try {
    const chosen = localStorage.getItem(KEY);
    return chosen === "light" || chosen === "dark" ? chosen : "system";
  } catch {
    return "system";
  }
}

function readThemes(): MobileThemeSnapshot {
  try {
    kept = localStorage.getItem(THEME_KEY);
    return parseThemeStore(kept);
  } catch {
    return { store: emptyThemeStore(), recovered: true };
  }
}

export function getThemeAppearance(): MobileThemeSnapshot {
  return (snapshot ??= readThemes());
}

export function subscribeThemeAppearance(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const media = () => matchMedia("(prefers-color-scheme: dark)");
function apply(choice: Appearance) {
  const mode = choice === "system" ? (media().matches ? "dark" : "light") : choice;
  applyThemePalette(document.documentElement, getThemeAppearance().store, mode);
}

function repaint() {
  apply(currentMode ?? appearance());
  for (const notify of listeners) notify();
}

export function setAppearance(choice: Appearance): void {
  try {
    if (choice === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    // Not kept: it applies until the app is closed.
  }
  currentMode = choice;
  apply(choice);
}

/** Single WebView storage record; setItem is atomic and the previous palette stays active if the quota/write fails. */
export function saveThemeAppearance(next: ThemeStore): MobileThemeSnapshot {
  getThemeAppearance();
  const data = serializeThemeStore(next);
  try {
    if (localStorage.getItem(THEME_KEY) !== kept) throw new Error("Installed themes changed.");
    localStorage.setItem(THEME_KEY, data);
  } catch {
    throw new Error("Could not save installed themes. The previous selection is unchanged.");
  }
  kept = data;
  snapshot = parseThemeStore(data);
  repaint();
  return snapshot;
}

/** Called only after the person's existing Erase all data confirmation succeeds. */
export function eraseThemeAppearance(): void {
  localStorage.removeItem(THEME_KEY);
  kept = null;
  snapshot = { store: emptyThemeStore(), recovered: false };
  repaint();
}

/** Classic script in the head, before style application and before the screens bundle loads. */
export function bootstrapAppearance(): void {
  const mode = appearance();
  const initial = mode === "system" ? (media().matches ? "dark" : "light") : mode;
  applyThemePalette(document.documentElement, readThemes().store, initial);
}

/** The chosen palette follows the system in System mode; user preference and accessibility remain independent. */
export function initializeAppearance(): void {
  currentMode = appearance();
  apply(currentMode);
  if (initialized) return;
  initialized = true;
  media().addEventListener("change", () => apply(currentMode ?? appearance()));
  watchThemeAccessibility(() => apply(currentMode ?? appearance()));
  window.addEventListener("storage", (event) => {
    if (event.key === THEME_KEY || event.key === null) {
      snapshot = readThemes();
      repaint();
    }
  });
}
