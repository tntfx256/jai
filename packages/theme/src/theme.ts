import {
  builtInPalette,
  colorRoles,
  opaqueThemeSurfaces,
  themeCssVariables,
  type ColorRole,
  type Palette,
  type ThemeMode,
} from "./roles.ts";

export const THEME_MAX_BYTES = 64 * 1024;
export const THEME_STORE_MAX_BYTES = 6 * 1024 * 1024 + 400 * 1024;
const schemaVersion = "1.0" as const;
const identifier = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/;
const semver =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[\da-zA-Z-]*[a-zA-Z-][\da-zA-Z-]*)(?:\.(?:0|[1-9]\d*|[\da-zA-Z-]*[a-zA-Z-][\da-zA-Z-]*))*)?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;
const hex = /^#[a-fA-F0-9]{6}$/;
const metadata = [
  "schemaVersion",
  "id",
  "name",
  "publisher",
  "version",
  "license",
  "licenseText",
  "colors",
];
const modes = ["light", "dark"] as const;
const knownRoles = new Set<string>(colorRoles);

export interface Theme {
  schemaVersion: typeof schemaVersion;
  id: string;
  name: string;
  publisher: string;
  version: string;
  license: string;
  licenseText: string;
  colors: Record<ThemeMode, Partial<Palette>>;
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${path} must be an object.`);
  return value as Record<string, unknown>;
}

export function fields(record: Record<string, unknown>, keys: readonly string[], path: string) {
  for (const key of Object.keys(record))
    if (!keys.includes(key)) throw new Error(`${path}.${key} is not supported.`);
}

function string(value: unknown, path: string, maximum: number, multiline = false): string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum)
    throw new Error(`${path} must contain 1–${maximum} characters.`);
  // Metadata is displayed as plain text. License text may contain ordinary newlines and tabs.
  if (/\p{Cc}/u.test(multiline ? value.replace(/[\r\n\t]/g, "") : value))
    throw new Error(`${path} contains an unsupported control character.`);
  return value;
}

/** Parse first for syntax, then inspect original key tokens so escaped duplicate keys are detected too. */
export function parseJson(text: string, maximum: number): unknown {
  if (text.length > maximum || byteLength(text) > maximum)
    throw new Error(`JSON exceeds the ${maximum} byte limit.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Invalid JSON. Check quotes, commas and braces.");
  }
  const stack: (Set<string> | null)[] = [];
  const tokens = /"(?:\\.|[^"\\])*"|[{}[\]]/gs;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (token === "{") stack.push(new Set());
    else if (token === "[") stack.push(null);
    else if (token === "}" || token === "]") stack.pop();
    else {
      const keys = stack.at(-1);
      if (!keys) continue;
      let end = match.index + token.length;
      while (end < text.length && /\s/.test(text[end])) end++;
      if (text[end] !== ":") continue;
      const key: string = JSON.parse(token);
      if (keys.has(key)) throw new Error(`Duplicate JSON key: ${key}.`);
      keys.add(key);
    }
  }
  return parsed;
}

/** Validate and normalize an already parsed record. Only these explicit fields can enter the theme store. */
export function validateTheme(value: unknown): Theme {
  const record = object(value, "theme");
  if (record.schemaVersion !== schemaVersion)
    throw new Error("This theme needs a supported JAI theme format (1.0).");
  fields(record, metadata, "theme");
  const id = string(record.id, "id", 129);
  if (!identifier.test(id))
    throw new Error(
      "id must be publisher/theme using lowercase letters, numbers, dots, underscores or hyphens.",
    );
  const version = string(record.version, "version", 80);
  if (!semver.test(version)) throw new Error("version must be a semantic version, such as 1.0.0.");
  const overrides = object(record.colors, "colors");
  fields(overrides, modes, "colors");
  const colors: Theme["colors"] = { light: {}, dark: {} };
  for (const mode of modes) {
    if (!Object.hasOwn(overrides, mode)) continue;
    const palette = object(overrides[mode], `colors.${mode}`);
    for (const [key, color] of Object.entries(palette)) {
      if (!knownRoles.has(key))
        throw new Error(`colors.${mode}.${key} is not a supported color role.`);
      if (typeof color !== "string" || !hex.test(color))
        throw new Error(`colors.${mode}.${key} must be a six-digit hex color.`);
    }
    for (const role of colorRoles) {
      if (Object.hasOwn(palette, role))
        colors[mode][role] = (palette[role] as string).toLowerCase();
    }
  }
  const theme: Theme = {
    schemaVersion,
    id,
    name: string(record.name, "name", 100),
    publisher: string(record.publisher, "publisher", 100),
    version,
    license: string(record.license, "license", 128),
    licenseText: string(record.licenseText, "licenseText", 32 * 1024, true),
    colors,
  };
  // Normalized records are stored as JSON and must satisfy the same size limit as source files.
  if (byteLength(JSON.stringify(theme)) > THEME_MAX_BYTES)
    throw new Error("Theme exceeds the 64 KiB limit.");
  return theme;
}

export function parseTheme(text: string): Theme {
  return validateTheme(parseJson(text, THEME_MAX_BYTES));
}

export interface ContrastWarning {
  mode: ThemeMode;
  foreground: ColorRole;
  background: ColorRole;
  surface?: ColorRole;
  ratio: number;
  required: number;
  message: string;
}

export interface ResolvedTheme {
  colors: Palette;
  cssVariables: Record<string, string>;
  controlCssVariables: Record<string, string>;
  warnings: ContrastWarning[];
  substitutions: ContrastWarning[];
  substitutedRoles: ColorRole[];
}

function rgb(color: string, background: number[] = [255, 255, 255]): number[] {
  if (hex.test(color)) return [1, 3, 5].map((start) => parseInt(color.slice(start, start + 2), 16));
  // Only built-in, fixed rgba tokens reach here; theme file values are hex.
  const components = color.match(/[\d.]+/g)?.map(Number);
  if (components?.length !== 4) throw new Error("Invalid resolved color.");
  const alpha = components[3];
  return background.map((channel, index) => components[index] * alpha + channel * (1 - alpha));
}

function luminance(channels: number[]) {
  const linear = channels.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

/** WCAG contrast of a foreground rendered over an opaque background. */
export function contrastRatio(foreground: string, background: string): number {
  const behind = rgb(background);
  const a = luminance(rgb(foreground, behind));
  const b = luminance(behind);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

type Pair = readonly [ColorRole, ColorRole, number, ColorRole?];
const protectedPairs: Pair[] = [
  ...opaqueThemeSurfaces.flatMap((surface): Pair[] => [
    ["text", surface, 4.5],
    ["secondaryText", surface, 4.5],
    ["accent", surface, 3],
    ["statusRed", surface, 4.5],
    ["statusGreen", surface, 4.5],
    ["statusOrange", surface, 4.5],
    ["text", "hover", 4.5, surface],
    ["text", "selection", 4.5, surface],
    ["secondaryText", "hover", 4.5, surface],
    ["secondaryText", "selection", 4.5, surface],
    ["accent", "hover", 3, surface],
    ["accent", "selection", 3, surface],
  ]),
  ["onAccent", "accent", 4.5],
];
const aestheticPairs: Pair[] = [
  ["mutedText", "card", 4.5],
  ["link", "card", 4.5],
  ["link", "inset", 4.5],
  ...colorRoles
    .filter(
      (role) => role.startsWith("syntax") || role.startsWith("git") || role.startsWith("terminal"),
    )
    .map((role): Pair => [
      role,
      "card",
      role === "terminalBlack" || role === "terminalBrightBlack" ? 3 : 4.5,
    ]),
  ["statusPurple", "card", 4.5],
  ["statusTeal", "card", 4.5],
];

function warning(
  colors: Palette,
  mode: ThemeMode,
  [foreground, background, required, surface]: Pair,
): ContrastWarning | undefined {
  const behind = rgb(colors[background], surface ? rgb(colors[surface]) : undefined);
  const a = luminance(rgb(colors[foreground], behind));
  const b = luminance(behind);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  if (ratio >= required) return undefined;
  return {
    mode,
    foreground,
    background,
    ...(surface ? { surface } : {}),
    ratio,
    required,
    message: `${mode}: ${foreground} on ${background}${surface ? ` over ${surface}` : ""} has ${(Math.floor(ratio * 100) / 100).toFixed(2)}:1 contrast; needs ${required}:1.`,
  };
}

/** Destructive text uses a fixed opaque raised surface even over translucent native material.
 * Retain as much of the original red tint as the actual composited color can safely support. */
export const protectedControlVariables = [
  "--destructive-fill",
  "--destructive-hover-fill",
] as const;
function destructiveControlColors(colors: Palette, mode: ThemeMode): Record<string, string> {
  const foreground = rgb(colors.statusRed);
  const surface = rgb(colors.raised);
  const tint = (percent: number) => {
    const channels = surface.map((value, index) =>
      Math.round((value * (100 - percent) + foreground[index] * percent) / 100),
    );
    return `#${channels.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
  };
  let hover = mode === "dark" ? 30 : 20;
  while (hover > 0 && contrastRatio(colors.statusRed, tint(hover)) < 4.5) hover--;
  const normal = Math.min(mode === "dark" ? 20 : 10, Math.floor(hover / 2));
  return {
    [protectedControlVariables[0]]: tint(normal),
    [protectedControlVariables[1]]: tint(hover),
  };
}

/** Resolve partial colors and enforce protected control pairs before any palette reaches the UI. */
export function resolveTheme(theme: Theme | null, mode: ThemeMode): ResolvedTheme {
  const defaults = builtInPalette(mode);
  // This palette contains the deliberately corrected built-in control colors. If an imported
  // role conflicts with the shared protected foreground, fall back to this fixed palette.
  const safe = defaults;
  const requested = theme ? validateTheme(theme).colors[mode] : {};
  const colors: Palette = { ...defaults, ...requested };
  const substitutions: ContrastWarning[] = [];
  // When no local theme is selected, the built-in app uses its own styling. Baseline corrections
  // belong to those CSS token definitions; default palette here describes the same tokens.
  if (theme) {
    for (const pair of protectedPairs) {
      const problem = warning(colors, mode, pair);
      if (!problem) continue;
      substitutions.push(problem);
      colors[pair[0]] = safe[pair[0]];
      // The shared foreground may sit over multiple independently overridden surfaces. If the
      // fallback cannot satisfy one of them, restore the relevant background (or accent pair).
      if (warning(colors, mode, pair)) {
        colors[pair[1]] = safe[pair[1]];
        if (pair[3]) colors[pair[3]] = safe[pair[3]];
      }
    }
    // A later background substitution can affect a pairing already checked. Restore the protected
    // set to a verified fixed palette if any conflict remains, leaving unrelated colors intact.
    const remaining = protectedPairs.flatMap((pair) => warning(colors, mode, pair) ?? []);
    if (remaining.length) {
      substitutions.push(...remaining);
      for (const [foreground, background, , surface] of protectedPairs) {
        colors[foreground] = safe[foreground];
        colors[background] = safe[background];
        if (surface) colors[surface] = safe[surface];
      }
    }
    if (protectedPairs.some((pair) => warning(colors, mode, pair))) {
      throw new Error("The resolved theme cannot keep required controls readable.");
    }
  }
  // Built-in palette advisories are not import warnings unless the user changed one of the colors
  // involved. Always report actual local palette changes, including protected substitutions.
  const warnings = theme
    ? aestheticPairs.flatMap((pair) => {
        if (colors[pair[0]] === defaults[pair[0]] && colors[pair[1]] === defaults[pair[1]])
          return [];
        return warning(colors, mode, pair) ?? [];
      })
    : [];
  const cssVariables: Record<string, string> = {};
  if (theme) {
    for (const role of colorRoles)
      if (Object.hasOwn(requested, role) || colors[role] !== defaults[role])
        cssVariables[themeCssVariables[role]] = colors[role];
  }
  const substitutedRoles = colorRoles.filter(
    (role) => Object.hasOwn(requested, role) && requested[role] !== colors[role],
  );
  return {
    colors,
    cssVariables,
    controlCssVariables: destructiveControlColors(colors, mode),
    warnings,
    substitutions,
    substitutedRoles,
  };
}
