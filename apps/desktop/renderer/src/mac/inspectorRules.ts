/** Pure rules of the right sidebar, kept apart so they can be tested. */

export const minChatWidth = 360;
export const inspectorWidth = 280;
const dividers = 8;

/** The right sidebar docks only while the chat beside it keeps its minimum width; otherwise it opens over the chat. */
export function inspectorDocks(frameWidth: number, sidebarPixels: number): boolean {
  return frameWidth - sidebarPixels - dividers - inspectorWidth >= minChatWidth;
}

/** What the right sidebar shows: its own choice while docked, and a short-lived sheet while narrow. Closing the sheet never touches the saved choice. */
export function inspectorState(docked: boolean, saved: boolean, sheet: boolean): boolean {
  return docked ? saved : sheet;
}

/** A report's markdown as one plain line for a collapsed card: no heading marks, list markers, emphasis or code ticks. */
export function plainSummary(markdown: string): string {
  return markdown
    .replace(/```[a-z]*\n?/gi, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|\*|_|`|~~)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export type PaneId = "agents" | "browser" | "files" | "terminal";

/**
 * The panes of a chat's inspector, in tab order: Agents in every chat (an empty list when it has none), the Browser when the app has one, Files
 * always (a chat with no folder shows an empty state with Choose Folder) and the Terminal always. They come last, so no chat opens on them
 * (docs/file-explorer-plan.md, decision 7).
 */
export function paneIds(hasBrowser: boolean): PaneId[] {
  return ["agents", ...(hasBrowser ? (["browser"] as const) : []), "files", "terminal"];
}

/** What a pane's shortcut does: it hides the inspector when that pane is on show, and otherwise shows the inspector on it. */
export const paneShortcut = (
  open: boolean,
  active: string | undefined,
  wanted: PaneId,
): "hide" | "show" => (open && active === wanted ? "hide" : "show");

/** Where ⌘T opens a tab: the Terminal while it is on show, nowhere on Files (it has no tabs), and otherwise the Browser. */
export function newTabTarget(
  open: boolean,
  active: string | undefined,
): "browser" | "terminal" | null {
  if (open && active === "terminal") return "terminal";
  if (open && active === "files") return null;
  return "browser";
}

/** The pane a chat starts on: its first tab. */
export const defaultPane = (hasBrowser: boolean): PaneId => paneIds(hasBrowser)[0];

/**
 * Which remembered open or closed choice the docked inspector follows: a chat with agents follows the inspector's (open until closed), any
 * other follows the closed-until-asked one, whatever its panes are, so that no chat opens its inspector by itself.
 */
export const inspectorOpenKey = (hasAgents: boolean): "inspector" | "askedFor" =>
  hasAgents ? "inspector" : "askedFor";
