import { NativeSelectOption } from "@jai/ui/components/ui/native-select";
import { Hl, PluginPicker, PluginRow, slotStatus } from "./PluginsPane";

/**
 * Settings > Plugins: Skills, which skill system a chat runs with (packages/plugins/skills/src/skills.ts, docs/design/settings-skills.md).
 * Drawn by the Settings dialog and by the design boards.
 */

export const skillChoices = [
  { tag: "none@1", label: "None", hint: "No skill is listed or read, and / offers none." },
  {
    tag: "workspace@1",
    label: "Workspace 1",
    hint: "Every skill found in .agents/skills is listed and can be read.",
  },
  {
    tag: "workspace@2",
    label: "Workspace 2",
    hint: "Like 1, and it can search skills, so the list given to the model can be cut short. A chat can propose a skill; you save it on a card.",
  },
];

export type SkillsRowState = {
  /** The system in use; null while it loads. */
  value: string | null;
  /** The app's default, marked in the list. */
  defaultTag: string;
  /** The tags the engine has; the list offers only these. All of them when not said (the design boards). */
  available?: string[];
  /** Set by `--jai-skills` for this launch: the choice is shown and can't be changed here. */
  launchSwitch?: string;
  /** A saved choice this version doesn't have; the default is used instead. */
  unknownSaved?: string;
  error?: string;
  /** Design boards only: draw the select as hovered or focused. */
  look?: "hover" | "focus";
};

export function SkillsRow({
  state,
  onChange,
}: {
  state: SkillsRowState;
  onChange?: (tag: string) => void;
}) {
  const { value, defaultTag, available, launchSwitch, unknownSaved, error, look } = state;
  const choice = skillChoices.find((c) => c.tag === value);
  const hint = value === null ? (error ? "" : "Checking…") : (choice?.hint ?? "");
  return (
    <PluginRow
      id="skills"
      name="Skills"
      status={slotStatus(state)}
      attention={!!(error || launchSwitch || unknownSaved)}
      choice={choice?.label}
      hints={[hint]}
      picker={
        <PluginPicker
          name="Skills"
          value={value ?? ""}
          disabled={value === null || !!launchSwitch}
          look={look}
          onChange={onChange}
        >
          {value === null && <NativeSelectOption value="" />}
          {skillChoices
            .filter((c) => !available || available.includes(c.tag))
            .map((c) => (
              <NativeSelectOption key={c.tag} value={c.tag}>
                {c.tag === defaultTag ? `${c.label} (default)` : c.label}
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
        <Hl hint>{hint}</Hl>
      </p>
      {launchSwitch ? (
        <p className="pb-2 text-xs text-muted-foreground" role="status">
          Set by <code>--jai-skills={launchSwitch}</code> for this launch.
        </p>
      ) : unknownSaved ? (
        <p className="pb-2 text-xs text-muted-foreground" role="status">
          {`The saved skill system ${unknownSaved} isn’t in this version, so JAI uses ${
            skillChoices.find((c) => c.tag === defaultTag)?.label ?? defaultTag
          }.`}
        </p>
      ) : null}
      <p className="pb-2 text-xs text-muted-foreground">
        Applies from each chat’s next message, agents’ too. Switching changes no skill file.
      </p>
    </PluginRow>
  );
}
