import { NativeSelectOption } from "@jai/ui/components/ui/native-select";
import { Hl, PluginPicker, PluginRow, slotStatus } from "./PluginsPane";

/**
 * Settings > Plugins: Context, how a chat's history is kept and compacted (docs/context-choice-plan.md,
 * docs/design/settings-plugins.md, Revision 4). Drawn by the Settings dialog and the design boards.
 */

export const contextChoices = [
  {
    tag: "jai@1",
    label: "JAI",
    hint: "Compacts at 65% of the model’s window into a five-part summary, keeps recent turns whole and recalls related earlier ones.",
  },
  {
    tag: "claude-code@1",
    label: "Claude Code",
    replica: true,
    hint: "As Claude Code does: compacts about 33,000 tokens before the window’s end, and at 367,000 at most (167,000 of 200,000), into a nine-part summary, and keeps every tool result until then.",
  },
  {
    tag: "codex@1",
    label: "Codex",
    replica: true,
    hint: "As Codex does with providers other than OpenAI: compacts at 90% of the window into a handoff summary and keeps your recent messages word for word (up to 20,000 tokens, a tenth of the window at most). With a ChatGPT sign-in, Codex compacts on OpenAI’s server instead.",
  },
];

/** Said under the two copies: what neither does as the original does. */
const REPLICA_NOTE =
  "It doesn’t compact inside a reply: a reply that fills its room ends at a checkpoint, and the next one compacts first.";

export type ContextRowState = {
  /** The choice in use; null while it loads. */
  value: string | null;
  /** The app's default, marked in the list. */
  defaultTag: string;
  /** The tags the engine has; the list offers only these. All of them when not said (the design boards). */
  available?: string[];
  /** Set by `--jai-context` for this launch: the choice is shown and can't be changed here. */
  launchSwitch?: string;
  /** A saved choice this version doesn't have; the default is used instead. */
  unknownSaved?: string;
  error?: string;
  /** Design boards only: draw the select as hovered or focused. */
  look?: "hover" | "focus";
};

export function ContextRow({
  state,
  onChange,
}: {
  state: ContextRowState;
  onChange?: (tag: string) => void;
}) {
  const { value, defaultTag, available, launchSwitch, unknownSaved, error, look } = state;
  const choice = contextChoices.find((c) => c.tag === value);
  const listed = contextChoices.filter((c) => !available || available.includes(c.tag));
  const hint = value === null ? (error ? "" : "Checking…") : (choice?.hint ?? value);
  return (
    <PluginRow
      id="context"
      name="Context"
      status={slotStatus(state)}
      attention={!!(error || launchSwitch || unknownSaved)}
      choice={choice?.label}
      hints={[hint]}
      picker={
        <PluginPicker
          name="Context"
          value={value ?? ""}
          disabled={value === null || !!launchSwitch}
          look={look}
          onChange={onChange}
        >
          {value === null && <NativeSelectOption value="" />}
          {value !== null && !listed.some((c) => c.tag === value) && (
            <NativeSelectOption value={value}>{value}</NativeSelectOption>
          )}
          {listed.map((c) => (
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
          Set by <code>--jai-context={launchSwitch}</code> for this launch.
        </p>
      ) : unknownSaved ? (
        <p className="pb-2 text-xs text-muted-foreground" role="status">
          {`The saved context ${unknownSaved} isn’t in this version, so JAI uses ${
            contextChoices.find((c) => c.tag === defaultTag)?.label ?? defaultTag
          }.`}
        </p>
      ) : null}
      {choice && "replica" in choice && choice.replica && (
        <p className="pb-2 text-xs text-muted-foreground">{REPLICA_NOTE}</p>
      )}
      <p className="pb-2 text-xs text-muted-foreground">
        Applies from each chat’s next message, agents’ and the Planner’s too.
      </p>
    </PluginRow>
  );
}
