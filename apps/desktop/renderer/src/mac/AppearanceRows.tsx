import * as React from "react";
import { NativeSelect, NativeSelectOption } from "@jai/ui/components/ui/native-select";
import { Switch } from "@jai/ui/components/ui/switch";
import bird from "../bird.svg";

/**
 * Settings > Appearance: the Mode row, the Ghost mode row with its shortcut (docs/design/ghost-mode.md), the menu bar icon's bird. The
 * icon itself is always there (docs/design/fullscreen-overlay.md), so no row turns it on or off. Drawn by the Settings dialog and by the
 * design boards, so both show the same rows. The dialog holds the state and saves it.
 */

export function ModeRow({
  value,
  onChange,
}: {
  value: "system" | "light" | "dark";
  onChange?: (value: "system" | "light" | "dark") => void;
}) {
  return (
    <label className="flex items-center justify-between gap-4 py-3">
      <span className="text-sm font-medium">Mode</span>
      <NativeSelect
        aria-label="Mode"
        className="[html[data-theme-id]_&_[data-slot=native-select-icon]]:text-foreground [html[data-theme-id]_&_[data-slot=native-select]]:bg-popover [html[data-theme-id]_&_[data-slot=native-select]]:text-foreground"
        value={value}
        onChange={(event) => {
          const selected = event.currentTarget.value;
          if (selected === "system" || selected === "light" || selected === "dark")
            onChange?.(selected);
        }}
      >
        <NativeSelectOption value="system">System</NativeSelectOption>
        <NativeSelectOption value="light">Light</NativeSelectOption>
        <NativeSelectOption value="dark">Dark</NativeSelectOption>
      </NativeSelect>
    </label>
  );
}

/**
 * The words (revision 2c). JAI asks macOS to leave the window out and cannot see who is capturing it, so no line says the window *is*
 * hidden: the hint says what it asks for, the note what it does not cover and that some apps may ignore it. While Ghost mode is on JAI
 * posts no macOS banner (the system draws it, so protection cannot hide it, and it carries a chat's title and text): "pauses", not
 * "hides", and a notice that came meanwhile is not replayed. Which capture apps ignore the request is not known yet, so none is named.
 */
export const GHOST_HINT =
  "Hides JAI’s window from most screenshots, screen sharing and recordings, and pauses its macOS notifications.";
export const GHOST_NOTE =
  "Not hidden: Open and Save dialogs, the Dock, the menu bar and JAI’s icon in it. Notices show only inside JAI until you turn this off. Some apps may still show JAI’s window, so try yours first.";
export const GHOST_LOAD_FAILED = "Couldn’t load this setting. The View menu shows if it’s on.";
export const GHOST_SAVE_FAILED = "Couldn’t save that choice.";
/** The tooltip of JAI's bird in the titlebar, and the menu bar icon's, while Ghost mode is on. */
export const GHOST_MARK_TIP = "JAI, Ghost Mode on";
/**
 * The global shortcut: fixed, not recordable.
 * Electron's accelerator is "CmdOrCtrl+Shift+J"; macOS writes it ⇧⌘J. One shortcut for the View menu item and for any app in front.
 */
export const GHOST_KEYS = "⇧⌘J";
export const GHOST_KEYCAPS = ["⇧", "⌘", "J"];
export const SHORTCUT_HINT = "Turns Ghost mode on or off from any app.";
/** Another app already holds ⇧⌘J: JAI's global registration fails without a sound, and the menu item's own key still works in JAI. */
export const SHORTCUT_UNAVAILABLE = `Another app has ${GHOST_KEYS}, so it works only while JAI is in front. Quit that app or change its shortcut, or use View > Ghost Mode.`;

export type ShortcutState = {
  /** Another app holds ⇧⌘J, so JAI could not register it for every app (nothing in JAI can change that). */
  held?: boolean;
};

export type GhostRowState = {
  /** Whether Ghost mode is on; null while it loads, or when loading failed. */
  on: boolean | null;
  /** A failed load (on is null) or save (the switch keeps its last state). */
  error?: string;
  /** Design boards only: draw the switch as keyboard-focused. */
  look?: "focus";
  /** The shortcut under it. Absent: the row is drawn without one. */
  shortcut?: ShortcutState;
  /** The hint under the title. Default: GHOST_HINT. */
  hint?: string;
  /** The line under the hint. Default: GHOST_NOTE. */
  note?: string;
};

const ring = "border-ring ring-3 ring-ring/30";

function SwitchRow({
  title,
  hint,
  note,
  on,
  error,
  look,
  onChange,
}: {
  title: string;
  hint: string;
  note: string;
  on: boolean | null;
  error?: string;
  look?: "focus";
  onChange?: (on: boolean) => void;
}) {
  const hintId = React.useId();
  return (
    <>
      {/* Not a <label>: as in macOS's own settings, the text beside a switch doesn't toggle it. */}
      <div className="flex items-center justify-between gap-4 py-3">
        <span className="min-w-0">
          <span className="block text-sm font-medium">{title}</span>
          <span id={hintId} className="block text-xs text-muted-foreground">
            {on === null && !error ? "Checking…" : hint}
          </span>
          {error ? (
            <span role="alert" className="block text-xs text-destructive">
              {error}
            </span>
          ) : null}
        </span>
        <Switch
          size="sm"
          aria-label={title}
          aria-describedby={hintId}
          className={look === "focus" ? ring : undefined}
          checked={Boolean(on)}
          disabled={on === null}
          onCheckedChange={(next) => onChange?.(next)}
        />
      </div>
      <p className="pb-2 text-xs text-muted-foreground">{note}</p>
    </>
  );
}

/** The shortcut, read only: keycaps, no button, no way to change it here. Another app holding it is said under it. */
export function ShortcutRow({ state }: { state: ShortcutState }) {
  const hintId = React.useId();
  return (
    <div className="pl-4" role="group" aria-label="Ghost mode shortcut">
      <div className="flex items-center justify-between gap-4 py-2">
        <span className="min-w-0">
          <span className="block text-sm">Shortcut</span>
          <span id={hintId} className="block text-xs text-muted-foreground">
            {SHORTCUT_HINT}
          </span>
        </span>
        <span
          role="img"
          aria-label={`Shortcut ${GHOST_KEYS}`}
          aria-describedby={hintId}
          className="flex shrink-0 items-center gap-1"
        >
          {GHOST_KEYCAPS.map((key) => (
            <kbd
              key={key}
              aria-hidden="true"
              className="inline-flex h-6 min-w-6 items-center justify-center rounded-md border border-border bg-muted px-1.5 text-xs font-medium text-foreground"
            >
              {key}
            </kbd>
          ))}
        </span>
      </div>
      {state.held ? (
        <p role="status" className="pb-2 text-xs text-muted-foreground">
          {SHORTCUT_UNAVAILABLE}
        </p>
      ) : null}
    </div>
  );
}

export function GhostModeRow({
  state,
  onChange,
}: {
  state: GhostRowState;
  onChange?: (on: boolean) => void;
}) {
  const { on, error, look, shortcut, hint = GHOST_HINT, note = GHOST_NOTE } = state;
  return (
    <>
      <SwitchRow
        title="Ghost mode"
        hint={hint}
        note={note}
        on={on}
        error={error}
        look={look}
        onChange={onChange}
      />
      {shortcut ? <ShortcutRow state={shortcut} /> : null}
    </>
  );
}

/** The bird's path, read from bird.svg (the original Mac app's mark) so that the one file stays the source of every form of it. */
const birdPath = /\sd="([^"]+)"/.exec(bird)?.[1] ?? "";

export type JaiForm = "contained" | "alone" | "broken";

/**
 * JAI's bird as a menu bar template image (one colour with clear parts, which macOS tints for a light or dark bar and the pressed item).
 * - `contained`: Ghost mode off. The bird knocked out of a filled rounded square.
 * - `alone`: Ghost mode on. The bird as stroke only, and no surrounding mark.
 * - `broken`: drawn for comparison only, and rejected: a dashed stroke makes the bird fall apart at 16 to 22 px.
 * The files the builder cuts come from bird.svg, not from this drawing: `jaiTemplate.png` (contained) and `jai-ghostTemplate.png` (alone), each
 * with its @2x. `stroke` is the weight in the bird's 1064-unit box: the logo's is 56; 72 holds up better at menu bar size.
 */
export function JaiMark({
  form,
  size = 18,
  stroke = 72,
}: {
  form: JaiForm;
  size?: number;
  stroke?: number;
}) {
  const mask = React.useId().replace(/[^a-zA-Z0-9]/g, "");
  const inner = (
    <path
      d={birdPath}
      fill="none"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeDasharray={form === "broken" ? `${stroke * 2.2} ${stroke * 1.9}` : undefined}
    />
  );
  return (
    <svg width={size} height={size} viewBox="-32 -32 1064 1064" aria-hidden="true">
      {form === "contained" ? (
        <>
          <mask id={mask} maskUnits="userSpaceOnUse" x="-32" y="-32" width="1064" height="1064">
            <rect x="-32" y="-32" width="1064" height="1064" fill="#fff" />
            <g transform="translate(500 500) scale(0.72) translate(-500 -500)" stroke="#000">
              {inner}
            </g>
          </mask>
          <rect
            x="-32"
            y="-32"
            width="1064"
            height="1064"
            rx="260"
            fill="currentColor"
            mask={`url(#${mask})`}
          />
        </>
      ) : (
        <g stroke="currentColor">{inner}</g>
      )}
    </svg>
  );
}
