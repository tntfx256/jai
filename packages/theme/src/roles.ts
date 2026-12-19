export type ThemeMode = "light" | "dark";

// The portable role names map to the tokens in packages/ui/src/tokens.css. Values of translucent
// built-in tokens remain translucent; file overrides must be opaque RGB hex colors.
const roles = {
  page: ["--page", "#dcdcde", "#141415"],
  ground: ["--ground", "#e8e8ea", "#272728"],
  card: ["--card", "#f6f6f7", "#2f2f30"],
  inset: ["--inset", "#ffffff", "#39393b"],
  raised: ["--raise", "#ffffff", "#454547"],
  hover: ["--hover", "rgba(0, 0, 0, 0.04)", "rgba(255, 255, 255, 0.055)"],
  selection: ["--sel", "rgba(0, 0, 0, 0.075)", "rgba(255, 255, 255, 0.1)"],
  divider: ["--line", "rgba(0, 0, 0, 0.1)", "rgba(255, 255, 255, 0.1)"],
  border: ["--edge", "rgba(0, 0, 0, 0.16)", "rgba(255, 255, 255, 0.14)"],
  text: ["--fg", "rgba(0, 0, 0, 0.86)", "rgba(255, 255, 255, 0.9)"],
  secondaryText: ["--fg2", "rgba(0, 0, 0, 0.58)", "rgba(255, 255, 255, 0.72)"],
  mutedText: ["--fg3", "rgba(0, 0, 0, 0.38)", "rgba(255, 255, 255, 0.38)"],
  accent: ["--accent", "#0067df", "#5cb5ff"],
  onAccent: ["--on", "#ffffff", "#000000"],
  link: ["--link", "#005fcc", "#70b8ff"],
  syntaxOrange: ["--t-orange", "#8a4400", "#ffbd5c"],
  syntaxAccent: ["--t-accent", "#0055b8", "#8ac3ff"],
  syntaxGreen: ["--t-green", "#146028", "#6be58a"],
  syntaxRed: ["--t-red", "#a00018", "#ffa8a0"],
  syntaxMuted: ["--t-muted", "rgba(0, 0, 0, 0.72)", "rgba(255, 255, 255, 0.8)"],
  gitAdded: ["--git-added", "#587c0c", "#81b88b"],
  gitModified: ["--git-modified", "#895503", "#e2c08d"],
  gitDeleted: ["--git-deleted", "#ad0707", "#ffa8a0"],
  gitRenamed: ["--git-renamed", "#007100", "#73c991"],
  gitUntracked: ["--git-untracked", "#007100", "#73c991"],
  gitIgnored: ["--git-ignored", "#8e8e90", "#8c8c8c"],
  gitConflicted: ["--git-conflicted", "#ad0707", "#e4676b"],
  terminalBlack: ["--term-black", "#3a3a3c", "#78787d"],
  terminalRed: ["--term-red", "#a00018", "#ffa8a0"],
  terminalGreen: ["--term-green", "#146028", "#6be58a"],
  terminalYellow: ["--term-yellow", "#8a4400", "#ffbd5c"],
  terminalBlue: ["--term-blue", "#0055b8", "#8ac3ff"],
  terminalMagenta: ["--term-magenta", "#7a2fa8", "#e2b0ff"],
  terminalCyan: ["--term-cyan", "#006a70", "#74e4e4"],
  terminalWhite: ["--term-white", "#6a6a70", "#d8d8dc"],
  terminalBrightBlack: ["--term-bright-black", "#5a5a5e", "#98989d"],
  terminalBrightRed: ["--term-bright-red", "#c4152e", "#ffc2bc"],
  terminalBrightGreen: ["--term-bright-green", "#1d7a36", "#93f0ac"],
  terminalBrightYellow: ["--term-bright-yellow", "#9c5200", "#ffd28a"],
  terminalBrightBlue: ["--term-bright-blue", "#1a6fd1", "#b0d7ff"],
  terminalBrightMagenta: ["--term-bright-magenta", "#9140c4", "#ecccff"],
  terminalBrightCyan: ["--term-bright-cyan", "#00777e", "#9bf0f0"],
  terminalBrightWhite: ["--term-bright-white", "#48484c", "#ffffff"],
  statusOrange: ["--orange", "#8a4400", "#ff9f0a"],
  statusGreen: ["--green", "#146028", "#30d158"],
  statusRed: ["--red", "#a00018", "#ffa8a0"],
  statusPurple: ["--purple", "#8a3fb5", "#bf5af2"],
  statusTeal: ["--teal", "#00739c", "#64d2ff"],
  phonePage: ["--ph", "#f2f2f7", "#000000"],
  phoneCard: ["--pcard", "#ffffff", "#1c1c1e"],
  phoneCardSecondary: ["--pcard2", "#e9e9ee", "#2c2c2e"],
} as const;

export type ColorRole = keyof typeof roles;
export type Palette = Record<ColorRole, string>;
export const colorRoles = Object.freeze(Object.keys(roles) as ColorRole[]);
export const themeCssVariables = Object.freeze(
  Object.fromEntries(colorRoles.map((role) => [role, roles[role][0]])),
) as Readonly<Record<ColorRole, string>>;

/** Fixed opaque surfaces used for contrast checks. Native material is an independent host setting. */
export const opaqueThemeSurfaces = [
  "page",
  "ground",
  "card",
  "inset",
  "raised",
  "phonePage",
  "phoneCard",
  "phoneCardSecondary",
] as const;

export function builtInPalette(mode: ThemeMode): Palette {
  return Object.fromEntries(
    colorRoles.map((role) => [role, roles[role][mode === "light" ? 1 : 2]]),
  ) as Palette;
}
