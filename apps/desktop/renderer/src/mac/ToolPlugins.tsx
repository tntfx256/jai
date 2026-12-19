import { Button } from "@jai/ui/components/ui/button";
import {
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@jai/ui/components/ui/alert-dialog";
import { NativeSelectOption } from "@jai/ui/components/ui/native-select";
import { KeyEditor } from "./KeyEditor";
import { Hl, launchStatus, PluginPicker, PluginRow } from "./PluginsPane";

/**
 * Settings > Plugins: one row for each tool family (docs/design/settings-plugins.md, Revision 6), drawn only from what the
 * providers declare: the choices, the line, and each declared secret. Drawn by the Settings dialog and the design boards.
 */

export type SecretState = "set" | "missing" | "unreadable";
export type ToolSecret = { id: string; label: string; state: SecretState };
/** One family, as main.ts `jai:tool-plugins` gives it. */
export type ToolPluginView = {
  family: string;
  name: string;
  choices: { key: string; label: string; line: string; settings: ToolSecret[] }[];
  /** The choice in use; null when the family is off or fixed. */
  value: string | null;
  defaultKey: string | null;
  /** The choices whose tools a turn gets: their settings are shown. */
  uses: string[];
  /** What `--jai-tool-profile` selected for this launch: the choice can't be changed. */
  fixed?: string[];
  /** A saved choice this version doesn't have; the default is used instead. */
  unknownSaved?: string;
  /** Background jobs running under the choice in use: switching stops them. */
  jobs: number;
};
export type ToolRowState = {
  /** The secret whose editor is open, and what is typed. */
  editing?: { id: string; value: string };
  /** A save or remove is under way. */
  busy?: boolean;
  error?: string;
  /** Design boards only: draw the row's name as hovered or focused. */
  look?: "hover" | "focus";
};

const secretLine: Record<SecretState, (label: string) => string> = {
  set: (label) => `${label} set`,
  missing: (label) => `No ${label} yet`,
  unreadable: (label) => `Couldn’t read the ${label}`,
};

export function ToolPluginRow({
  plugin,
  state = {},
  onChoose,
  onEdit,
  onRemove,
  onChange,
  onSave,
  onCancel,
}: {
  plugin: ToolPluginView;
  state?: ToolRowState;
  onChoose?: (key: string) => void;
  onEdit?: (id: string) => void;
  onRemove?: (id: string) => void;
  onChange?: (value: string) => void;
  onSave?: () => void;
  onCancel?: () => void;
}) {
  const { name, choices, value, defaultKey, uses, fixed, unknownSaved, jobs } = plugin;
  const { editing, busy = false, error, look } = state;
  const used = choices.filter((c) => uses.includes(c.key));
  const off = !fixed && !choices.length;
  const line = (used[0] ?? choices[0])?.line ?? "Not on for this launch";
  // Two versions of one provider declare the same secret: it is shown once.
  const secrets = [...new Map(used.flatMap((c) => c.settings).map((s) => [s.id, s])).values()];
  // What the folded line says: the launch, no job, or the first key's state.
  const first = secrets[0];
  const status = fixed
    ? launchStatus
    : off
      ? line
      : jobs > 0
        ? `${jobs} background ${jobs === 1 ? "job" : "jobs"}`
        : first
          ? secretLine[first.state](first.label)
          : undefined;
  const tone = error
    ? "error"
    : jobs > 0
      ? "attention"
      : first
        ? first.state === "set"
          ? "ok"
          : "attention"
        : undefined;
  return (
    <PluginRow
      id={plugin.family}
      name={name}
      status={status}
      tone={tone}
      keepStatus={jobs > 0}
      attention={
        !!(error || editing || jobs > 0 || fixed || unknownSaved) ||
        secrets.some((secret) => secret.state !== "set")
      }
      choice={used[0]?.label}
      labels={secrets.map((secret) => secret.label)}
      hints={[line]}
      look={look}
      picker={
        <PluginPicker
          name={name}
          value={fixed ? "fixed" : off ? "off" : (value ?? "")}
          disabled={!!fixed || off}
          onChange={onChoose}
        >
          {fixed ? (
            <NativeSelectOption value="fixed">{fixed.join(", ")}</NativeSelectOption>
          ) : off ? (
            <NativeSelectOption value="off">Off</NativeSelectOption>
          ) : (
            choices.map((c) => (
              <NativeSelectOption key={c.key} value={c.key}>
                {c.key === defaultKey ? `${c.label} (default)` : c.label}
              </NativeSelectOption>
            ))
          )}
        </PluginPicker>
      }
    >
      <div className="pb-3">
        <p className="text-xs text-muted-foreground">
          <Hl hint>{line}</Hl>
        </p>
        {fixed ? (
          <p className="mt-1 text-xs text-muted-foreground" role="status">
            Set by <code>--jai-tool-profile</code> for this launch.
          </p>
        ) : unknownSaved ? (
          <p className="mt-1 text-xs text-muted-foreground" role="status">
            {`The saved choice ${unknownSaved} isn’t in this version, so JAI uses ${
              choices.find((c) => c.key === defaultKey)?.label ?? "none"
            }.`}
          </p>
        ) : null}
        {secrets.map((secret) => {
          const open = editing?.id === secret.id;
          const hasKey = secret.state !== "missing";
          return (
            <div key={secret.id} data-secret={secret.id} className="mt-2">
              <div className="flex items-center justify-between gap-4">
                <p
                  className="flex items-center gap-1.5 text-xs text-muted-foreground"
                  role="status"
                >
                  <span
                    className={
                      secret.state === "set"
                        ? "size-1.5 shrink-0 rounded-full bg-emerald-500"
                        : "size-1.5 shrink-0 rounded-full bg-muted-foreground/50"
                    }
                    aria-hidden="true"
                  />
                  <span>
                    <Hl>{secretLine[secret.state](secret.label)}</Hl>
                  </span>
                </p>
                <div className="flex shrink-0 gap-1.5">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || open}
                    onClick={() => onEdit?.(secret.id)}
                  >
                    {hasKey ? "Replace key" : "Add key"}
                  </Button>
                  {hasKey && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy || open}
                      onClick={() => onRemove?.(secret.id)}
                    >
                      Remove key
                    </Button>
                  )}
                </div>
              </div>
              {open && (
                <KeyEditor
                  label={secret.label}
                  field={secret.label}
                  value={editing.value}
                  onChange={(next) => onChange?.(next)}
                  waiting={busy}
                  busy={busy ? "Saving…" : undefined}
                  onSave={() => onSave?.()}
                  onCancel={() => onCancel?.()}
                />
              )}
            </div>
          );
        })}
        {error && (
          <p role="alert" className="mt-2 text-sm break-words text-destructive">
            {error}
          </p>
        )}
      </div>
    </PluginRow>
  );
}

/** Asked before a switch that would stop background jobs; drawn inside an AlertDialogContent. */
export function SwitchToolQuestion({
  name,
  label,
  jobs,
  onSwitch,
  cancelRef,
}: {
  name: string;
  label: string;
  jobs: number;
  onSwitch?: () => void;
  cancelRef?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>{`Switch ${name} to ${label}?`}</AlertDialogTitle>
        <AlertDialogDescription>
          {`Switching stops ${jobs} background ${jobs === 1 ? "job" : "jobs"}.`}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel ref={cancelRef}>Cancel</AlertDialogCancel>
        <AlertDialogAction onClick={onSwitch}>Switch</AlertDialogAction>
      </AlertDialogFooter>
    </>
  );
}
