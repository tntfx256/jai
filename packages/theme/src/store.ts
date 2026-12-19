import {
  byteLength,
  fields,
  parseJson,
  resolveTheme,
  THEME_STORE_MAX_BYTES,
  validateTheme,
  type Theme,
} from "./theme.ts";

export const THEME_STORE_MAX_RECORDS = 100;
export interface ThemeStore {
  activeId: string | null;
  themes: Theme[];
}

export interface ThemeStoreSnapshot {
  store: ThemeStore;
  recovered: boolean;
  revision: string;
}

export const emptyThemeStore = (): ThemeStore => ({ activeId: null, themes: [] });

function validateStore(value: unknown): ThemeStore {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error("Theme store must be an object.");
  const record = value as Record<string, unknown>;
  fields(record, ["activeId", "themes"], "themes");
  if (record.activeId !== null && typeof record.activeId !== "string")
    throw new Error("Theme selection is invalid.");
  if (!Array.isArray(record.themes) || record.themes.length > THEME_STORE_MAX_RECORDS)
    throw new Error(`Store supports up to ${THEME_STORE_MAX_RECORDS} themes.`);
  const themes = record.themes.map(validateTheme);
  const ids = new Set(themes.map((theme) => theme.id));
  if (ids.size !== themes.length) throw new Error("Theme store contains a duplicate theme ID.");
  if (record.activeId !== null && !ids.has(record.activeId))
    throw new Error("Active theme is missing.");
  const store = { activeId: record.activeId, themes };
  if (byteLength(JSON.stringify(store)) > THEME_STORE_MAX_BYTES)
    throw new Error("Theme store exceeds the storage limit.");
  return store;
}

/** A missing file means first launch. Invalid storage cannot supply any colors to the UI. */
export function parseThemeStore(text: string | null): { store: ThemeStore; recovered: boolean } {
  if (text === null) return { store: emptyThemeStore(), recovered: false };
  try {
    return { store: validateStore(parseJson(text, THEME_STORE_MAX_BYTES)), recovered: false };
  } catch {
    return { store: emptyThemeStore(), recovered: true };
  }
}

/** Host persists this one document atomically. A failed write must leave the previously read store active. */
export function serializeThemeStore(store: ThemeStore): string {
  return JSON.stringify(validateStore(store));
}

export function activeTheme(store: ThemeStore): Theme | null {
  return store.themes.find((theme) => theme.id === store.activeId) ?? null;
}

export function themeInstallStatus(
  store: ThemeStore,
  input: Theme,
): "new" | "installed" | "replace" {
  const theme = validateTheme(input);
  const old = store.themes.find((candidate) => candidate.id === theme.id);
  if (!old) return "new";
  return JSON.stringify(validateTheme(old)) === JSON.stringify(theme) ? "installed" : "replace";
}

function confirmWarnings(theme: Theme, allowWarnings: boolean | undefined) {
  if (
    !allowWarnings &&
    (resolveTheme(theme, "light").warnings.length || resolveTheme(theme, "dark").warnings.length)
  )
    throw new Error(
      "Theme has contrast warnings. Review both previews and choose Apply anyway or Cancel.",
    );
}

/** Import or replace a record after preview. Same-ID replacement always requires explicit confirmation. */
export function installTheme(
  store: ThemeStore,
  input: Theme,
  options: { replace?: boolean; allowWarnings?: boolean } = {},
): ThemeStore {
  const theme = validateTheme(input);
  const status = themeInstallStatus(store, theme);
  if (status === "installed") return store;
  if (status === "replace" && !options.replace)
    throw new Error("This theme is installed. Preview and confirm Replace.");
  confirmWarnings(theme, options.allowWarnings);
  const themes =
    status === "replace"
      ? store.themes.map((existing) => (existing.id === theme.id ? theme : existing))
      : [...store.themes, theme];
  return validateStore({ activeId: theme.id, themes });
}

export function selectTheme(
  store: ThemeStore,
  id: string | null,
  options: { allowWarnings?: boolean } = {},
): ThemeStore {
  if (id === null) return { ...store, activeId: null };
  const theme = store.themes.find((candidate) => candidate.id === id);
  if (!theme) throw new Error("Theme is unavailable.");
  confirmWarnings(theme, options.allowWarnings);
  return { ...store, activeId: id };
}

export function removeTheme(store: ThemeStore, id: string): ThemeStore {
  return {
    activeId: store.activeId === id ? null : store.activeId,
    themes: store.themes.filter((theme) => theme.id !== id),
  };
}
