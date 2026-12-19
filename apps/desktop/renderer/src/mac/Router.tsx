import { NativeSelectOption } from "@jai/ui/components/ui/native-select";
import { Hl, PluginPicker, PluginRow, slotStatus } from "./PluginsPane";

/**
 * Settings > Plugins: Router, how Automatic chooses a model and an effort (docs/adr/0001-pluggable-harness.md, Router).
 * Drawn by the Settings dialog.
 */

export const routerChoices = [
  {
    tag: "keywords@1",
    label: "Keywords",
    hint: "A quick or reasoning model from the words of your message, or your saved defaults; the chat's effort, else High.",
  },
  {
    tag: "cards@1",
    label: "Model cards",
    hint: "The model and effort for the work: Luna for light questions, Sol for most work (medium, high when hard), Terra for images, Astra when work keeps failing. Overrides your saved defaults.",
  },
];

export type RouterRowState = {
  /** The system in use; null while it loads. */
  value: string | null;
  /** The app's default, marked in the list. */
  defaultTag: string;
  /** The tags the engine has; the list offers only these. All of them when not said (the design boards). */
  available?: string[];
  /** Set by `--jai-router` for this launch: the choice is shown and can't be changed here. */
  launchSwitch?: string;
  /** A saved choice this version doesn't have; the default is used instead. */
  unknownSaved?: string;
  error?: string;
  /** Design boards only: draw the select as hovered or focused. */
  look?: "hover" | "focus";
};

export function RouterRow({
  state,
  onChange,
}: {
  state: RouterRowState;
  onChange?: (tag: string) => void;
}) {
  const { value, defaultTag, available, launchSwitch, unknownSaved, error, look } = state;
  const choice = routerChoices.find((c) => c.tag === value);
  const hint = value === null ? (error ? "" : "Checking…") : (choice?.hint ?? "");
  return (
    <PluginRow
      id="router"
      name="Router"
      status={slotStatus(state)}
      attention={!!(error || launchSwitch || unknownSaved)}
      choice={choice?.label}
      hints={[hint]}
      picker={
        <PluginPicker
          name="Router"
          value={value ?? ""}
          disabled={value === null || !!launchSwitch}
          look={look}
          onChange={onChange}
        >
          {value === null && <NativeSelectOption value="" />}
          {routerChoices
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
          Set by <code>--jai-router={launchSwitch}</code> for this launch.
        </p>
      ) : unknownSaved ? (
        <p className="pb-2 text-xs text-muted-foreground" role="status">
          {`The saved router ${unknownSaved} isn’t in this version, so JAI uses ${
            routerChoices.find((c) => c.tag === defaultTag)?.label ?? defaultTag
          }.`}
        </p>
      ) : null}
      <p className="pb-2 text-xs text-muted-foreground">
        Applies to Automatic from each chat’s next message, agents’ too. A model you pick is not
        routed.
      </p>
    </PluginRow>
  );
}
