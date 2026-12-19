import {
  activeTheme,
  resolveTheme,
  protectedControlVariables,
  themeCssVariables,
  type ThemeMode,
  type ThemeStore,
} from "@tntfx/jai-theme";

const accessibilityQueries = ["(forced-colors: active)", "(prefers-contrast: more)"];

export function accessibleSystemColors(): boolean {
  return (
    typeof matchMedia === "function" &&
    accessibilityQueries.some((query) => matchMedia(query).matches)
  );
}

/** Recompute only when OS contrast preferences change; native material follows the host's own policy. */
export function watchThemeAccessibility(apply: () => void): () => void {
  if (typeof matchMedia !== "function") return () => {};
  const queries = accessibilityQueries.map((query) => matchMedia(query));
  for (const query of queries) query.addEventListener("change", apply);
  return () => {
    for (const query of queries) query.removeEventListener("change", apply);
  };
}

/** Apply a validated selection in place. All theme-owned declarations are removed before replacing the palette. */
export function applyThemePalette(
  root: HTMLElement,
  store: ThemeStore,
  mode: ThemeMode,
  systemColors = accessibleSystemColors(),
): void {
  const theme = systemColors ? null : activeTheme(store);
  const resolved = resolveTheme(theme, mode);
  for (const property of [...Object.values(themeCssVariables), ...protectedControlVariables])
    root.style.removeProperty(property);
  // Apply the complete resolved palette for a custom theme. OS accent and earlier built-in CSS
  // tokens must not change the foreground/background pair that the import validator measured.
  if (theme) {
    for (const [role, property] of Object.entries(themeCssVariables))
      root.style.setProperty(property, resolved.colors[role as keyof typeof resolved.colors]);
    for (const [property, value] of Object.entries(resolved.controlCssVariables))
      root.style.setProperty(property, value);
  }
  root.dataset.theme = mode;
  if (theme) root.dataset.themeId = theme.id;
  else delete root.dataset.themeId;
  // Observers for native panes need to refresh when replacing a theme with another revision of the same ID.
  root.dataset.themeRevision = String((Number(root.dataset.themeRevision) || 0) + 1);
}
