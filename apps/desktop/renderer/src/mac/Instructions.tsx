import { NativeSelect, NativeSelectOption } from "@jai/ui/components/ui/native-select";
import { Hl, PluginPicker, PluginRow, slotStatus } from "./PluginsPane";

/**
 * Settings > Plugins: Instructions, how a plain chat's instruction files are found and sent, and Scope, which folders are read
 * (packages/plugins/instructions/src/instructions.ts, docs/design/settings-plugins.md, docs/harness-loaders-plan.md step 9).
 * Drawn by the Settings dialog and by the design boards, so both show the same row.
 */

export type InstructionsChoice = { tag: string; label: string; hint: string };

/** The choices offered, in the plan's order: the three tools, then JAI. Each at version 1; `jai@3` is for the eval. */
export const instructionsChoices: InstructionsChoice[] = [
  {
    tag: "claude-code@1",
    label: "Claude Code",
    hint: "CLAUDE.md files, .claude/rules and @ imports, sent as Claude Code sends them.",
  },
  {
    tag: "codex@1",
    label: "Codex",
    hint: "One AGENTS.md per folder, up to 32 KB, sent as Codex sends them.",
  },
  {
    tag: "gemini-cli@1",
    label: "Gemini CLI",
    hint: "GEMINI.md files and @ imports, sent as Gemini CLI sends them.",
  },
  {
    tag: "jai@1",
    label: "JAI",
    hint: "Your ~/.agents/AGENTS.md first, then each folder’s AGENTS.md.",
  },
];

/** Hints for the eval's versions the menu doesn't list, shown when one is set by the switch or saved. */
const unlistedHints: Record<string, string> = {
  "jai@3": "JAI’s files as one message in your role, where Codex sends its own.",
};

export type InstructionsScope = "global" | "local";

export const scopeChoices: { value: InstructionsScope; label: string; hint: string }[] = [
  { value: "global", label: "Global", hint: "Home down to the chat’s folder, and its subfolders." },
  { value: "local", label: "Local", hint: "Only the chat’s folder and its subfolders." },
];

/** A file every chat gets, its path with home as `~`; `note` says how it came (imported, a rule). */
export type FoundFile = { path: string; note?: string };
export type SkippedFile = { path: string; reason: string };

export type InstructionsRowState = {
  /** The choice in use; null while it loads. */
  value: string | null;
  /** The app's default, marked in the list. */
  defaultTag: string;
  scope: InstructionsScope | null;
  /** Set by `--jai-instructions` for this launch: the choice is shown and can't be changed here. */
  launchSwitch?: string;
  /** A saved choice this version doesn't have; the default is used instead. */
  unknownSaved?: string;
  /** The files of yours that every chat gets under this choice and scope (none under Local); undefined while they're looked for,
   * null when they couldn't be. */
  files?: FoundFile[] | null;
  /** Files the choice would read that it skipped, with why. */
  skipped?: SkippedFile[];
  error?: string;
  /** Design boards only: draw the choice's select as hovered or focused. */
  look?: "hover" | "focus";
};

const dot = (tone: "found" | "skipped") =>
  tone === "found"
    ? "mt-1.5 size-1.5 shrink-0 rounded-full bg-emerald-500"
    : "mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-500";

/** What the line says about the files: the scope, how many, and how many were skipped. */
const filesStatus = ({ scope, files, skipped }: InstructionsRowState) =>
  scope === "local"
    ? "Local"
    : files
      ? `Global · ${files.length} ${files.length === 1 ? "file" : "files"}${
          skipped?.length ? ` · ${skipped.length} skipped` : ""
        }`
      : "Global";

/** What every chat gets under this choice and scope: the paths, then what was skipped. */
function FoundFiles({ state }: { state: InstructionsRowState }) {
  const { value, scope, files, skipped = [] } = state;
  if (value === null || scope === null) return null;
  if (scope === "local")
    return (
      <p className="pb-2 text-xs text-muted-foreground" role="status">
        Local: none of your home files. Each chat gets its folder’s own.
      </p>
    );
  if (!files)
    return (
      <p className="pb-2 text-xs text-muted-foreground" role="status">
        {files === null ? "Couldn’t look for your files." : "Looking for files…"}
      </p>
    );
  return (
    <div className="pb-2" role="group" aria-label="Files every chat gets">
      <p className="pb-1 text-xs text-muted-foreground">
        {files.length
          ? "Every chat gets these, then its folder’s own:"
          : "No files of yours found. Each chat gets its folder’s own."}
      </p>
      {(files.length > 0 || skipped.length > 0) && (
        <ul className="grid gap-0.5 text-xs">
          {files.map((file) => (
            <li key={file.path} className="flex gap-1.5">
              <span aria-hidden="true" className={dot("found")} />
              <span className="min-w-0 break-all">
                <code>
                  <Hl>{file.path}</Hl>
                </code>
                {file.note && <span className="text-muted-foreground"> · {file.note}</span>}
              </span>
            </li>
          ))}
          {skipped.map((file) => (
            <li key={file.path} className="flex gap-1.5">
              <span aria-hidden="true" className={dot("skipped")} />
              <span className="min-w-0 break-all text-muted-foreground">
                <code>{file.path}</code> skipped: {file.reason}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function InstructionsRow({
  state,
  onChange,
  onScope,
}: {
  state: InstructionsRowState;
  onChange?: (tag: string) => void;
  onScope?: (scope: InstructionsScope) => void;
}) {
  const { value, defaultTag, scope, launchSwitch, unknownSaved, files, skipped, error, look } =
    state;
  const choice = instructionsChoices.find((c) => c.tag === value);
  const hint = choice?.hint ?? unlistedHints[value ?? ""] ?? "";
  const shownHint = value === null ? (error ? "" : "Checking…") : hint;
  const label = (c: InstructionsChoice) =>
    c.tag === defaultTag ? `${c.label} (default)` : c.label;
  const scopeChoice = scopeChoices.find((s) => s.value === scope);
  const skippedSome = (skipped?.length ?? 0) > 0;
  return (
    <PluginRow
      id="instructions"
      name="Instructions"
      status={slotStatus(state, filesStatus(state))}
      tone={skippedSome ? "attention" : undefined}
      attention={!!(error || launchSwitch || unknownSaved || skippedSome || files === null)}
      choice={choice?.label}
      labels={[
        "Scope",
        ...(value !== null && scope === "global" && files ? files.map((file) => file.path) : []),
      ]}
      hints={[shownHint, scopeChoice?.hint ?? ""]}
      picker={
        <PluginPicker
          name="Instructions"
          value={value ?? ""}
          disabled={value === null || !!launchSwitch}
          look={look}
          onChange={onChange}
        >
          {value === null && <NativeSelectOption value="" />}
          {/* A choice the menu doesn't list (jai@3, or None, set by the switch or saved before): shown as its tag, never as another. */}
          {value !== null && !choice && (
            <NativeSelectOption value={value}>{value}</NativeSelectOption>
          )}
          {instructionsChoices.map((c) => (
            <NativeSelectOption key={c.tag} value={c.tag}>
              {label(c)}
            </NativeSelectOption>
          ))}
        </PluginPicker>
      }
    >
      {error && (
        <p role="alert" className="py-1 text-sm text-destructive">
          {error}
        </p>
      )}
      <p className="pb-3 text-xs text-muted-foreground">
        <Hl hint>{shownHint}</Hl>
      </p>
      {launchSwitch ? (
        <p className="pb-2 text-xs text-muted-foreground" role="status">
          Set by <code>--jai-instructions={launchSwitch}</code> for this launch.
        </p>
      ) : unknownSaved ? (
        <p className="pb-2 text-xs text-muted-foreground" role="status">
          {`The saved choice ${unknownSaved} isn’t in this version, so the default, ${
            instructionsChoices.find((c) => c.tag === defaultTag)?.label ?? defaultTag
          }, is used.`}
        </p>
      ) : null}
      <div className="pl-4" role="group" aria-label="Instructions options">
        <label className="flex items-center justify-between gap-4 py-2">
          <span className="min-w-0">
            <span className="block text-sm">
              <Hl>Scope</Hl>
            </span>
            <span className="block text-xs text-muted-foreground">
              <Hl hint>{scopeChoice?.hint ?? ""}</Hl>
            </span>
          </span>
          <NativeSelect
            aria-label="Scope"
            size="sm"
            className="shrink-0"
            value={scope ?? ""}
            disabled={scope === null}
            onChange={(event) => onScope?.(event.currentTarget.value as InstructionsScope)}
          >
            {scope === null && <NativeSelectOption value="" />}
            {scopeChoices.map((s) => (
              <NativeSelectOption key={s.value} value={s.value}>
                {s.value === "global" ? `${s.label} (default)` : s.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        <FoundFiles state={state} />
      </div>
      <p className="py-2 text-xs text-muted-foreground">
        Scope stands in for each tool’s own folder rules. Applies from each chat’s next message;
        agents get AGENTS.md files as before.
      </p>
    </PluginRow>
  );
}
