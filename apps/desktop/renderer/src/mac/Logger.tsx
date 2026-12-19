import { FolderOpen } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@jai/ui/components/ui/native-select";
import { Hl, PluginPicker, PluginRow, launchStatus } from "./PluginsPane";

/**
 * Settings > Plugins: the logger, what JAI records of each reply (the logging slot plan, docs/design/settings-logger.md).
 * Drawn by the Settings dialog and by the design boards, so both show the same row.
 */

export type LoggerChoice = { tag: string; label: string; hint: string };

/** The loggers offered, in the preferred order: none, console, file. */
export const loggerChoices: LoggerChoice[] = [
  {
    tag: "none@1",
    label: "None",
    hint: "Records nothing of what is sent to models.",
  },
  {
    tag: "console@1",
    label: "Console",
    hint: "One line per event, in JAI’s Terminal output.",
  },
  {
    tag: "file@1",
    label: "File",
    hint: "Saves each chat’s requests and replies, a file per day.",
  },
];

/** The File logger's options: a few fixed values each, the default marked. */
export const fileOptions = {
  keepDays: { title: "Keep logs for", values: [3, 7, 14, 30, 90], unit: "days", default: 14 },
  fileMB: { title: "Largest file", values: [16, 64, 256], unit: "MB", default: 64 },
  totalMB: { title: "Total size", values: [256, 1024, 5120], unit: "MB", default: 1024 },
} as const;
export type FileOptionKey = keyof typeof fileOptions;
export type FileSettings = Record<FileOptionKey, number>;
export const fileDefaults: FileSettings = { keepDays: 14, fileMB: 64, totalMB: 1024 };

const optionHints: Record<FileOptionKey, string> = {
  keepDays: "Older days are removed.",
  fileMB: "Past this, the rest of that day isn’t recorded.",
  totalMB: "The oldest days are removed first.",
};

export const sizeLabel = (mb: number) => (mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`);
/** A size on disk as Finder says it: KB, MB or GB, one decimal under ten. */
export const bytesLabel = (bytes: number) => {
  const units = ["bytes", "KB", "MB", "GB"];
  let value = bytes,
    unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const shown = unit === 0 || value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${shown} ${units[unit]}`;
};
const valueLabel = (key: FileOptionKey, v: number) =>
  key === "keepDays" ? `${v} days` : sizeLabel(v);

export type LoggerRowState = {
  /** The logger in use; null while it loads. */
  value: string | null;
  /** The app's default, marked in the list. */
  defaultTag: string;
  file: FileSettings;
  /** Set by `--jai-log` for this launch: the choice is shown and can't be changed here. */
  launchSwitch?: string;
  /** A saved logger this version doesn't have; the default is used instead. */
  unknownSaved?: string;
  /** What the logs folder holds now; absent while it is read. */
  saved?: { bytes: number; days: number };
  /** The logs folder can't be written: File records nothing until it can. */
  writeError?: string;
  error?: string;
  /** Design boards only: draw the select as hovered or focused. */
  look?: "hover" | "focus";
};

function OptionRow({
  name,
  value,
  disabled,
  onChange,
}: {
  name: FileOptionKey;
  value: number;
  disabled: boolean;
  onChange?: (key: FileOptionKey, value: number) => void;
}) {
  const option = fileOptions[name];
  return (
    <label className="flex items-center justify-between gap-4 py-2">
      <span className="min-w-0">
        <span className="block text-sm">
          <Hl>{option.title}</Hl>
        </span>
        <span className="block text-xs text-muted-foreground">
          <Hl hint>{optionHints[name]}</Hl>
        </span>
      </span>
      <NativeSelect
        aria-label={option.title}
        size="sm"
        className="shrink-0"
        value={String(value)}
        disabled={disabled}
        onChange={(event) => onChange?.(name, Number(event.currentTarget.value))}
      >
        {option.values.map((v) => (
          <NativeSelectOption key={v} value={String(v)}>
            {v === option.default ? `${valueLabel(name, v)} (default)` : valueLabel(name, v)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </label>
  );
}

export function LoggerRow({
  state,
  onChange,
  onOption,
  onShowFolder,
}: {
  state: LoggerRowState;
  onChange?: (tag: string) => void;
  onOption?: (key: FileOptionKey, value: number) => void;
  onShowFolder?: () => void;
}) {
  const { value, defaultTag, file, launchSwitch, unknownSaved, saved, writeError, error, look } =
    state;
  const choice = loggerChoices.find((c) => c.tag === value);
  const label = (c: LoggerChoice) => (c.tag === defaultTag ? `${c.label} (default)` : c.label);
  const locked = value === null || !!launchSwitch;
  const hint = value === null ? (error ? "" : "Checking…") : (choice?.hint ?? "");
  return (
    <PluginRow
      id="logger"
      name="Logger"
      status={
        value === null
          ? error
            ? undefined
            : "Checking…"
          : writeError
            ? "Can’t write logs"
            : launchSwitch
              ? launchStatus
              : saved && saved.bytes > 0
                ? `${bytesLabel(saved.bytes)} saved`
                : undefined
      }
      tone={writeError ? "error" : undefined}
      attention={!!(error || writeError || launchSwitch || unknownSaved)}
      choice={choice?.label}
      labels={[
        ...(value === "file@1" ? Object.values(fileOptions).map((o) => o.title) : []),
        ...(saved ? ["Show Logs in Finder", ...(saved.bytes > 0 ? ["Saved logs"] : [])] : []),
      ]}
      hints={[hint, ...(value === "file@1" ? Object.values(optionHints) : [])]}
      picker={
        <PluginPicker
          name="Logger"
          value={value ?? ""}
          disabled={locked}
          look={look}
          onChange={onChange}
        >
          {value === null && <NativeSelectOption value="" />}
          {loggerChoices.map((c) => (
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
        <Hl hint>{hint}</Hl>
      </p>
      {launchSwitch ? (
        <p className="pb-2 text-xs text-muted-foreground" role="status">
          Set by <code>--jai-log={launchSwitch}</code> for this launch.
        </p>
      ) : unknownSaved ? (
        <p className="pb-2 text-xs text-muted-foreground" role="status">
          {`The saved logger ${unknownSaved} isn’t in this version, so JAI uses ${
            loggerChoices.find((c) => c.tag === defaultTag)?.label ?? defaultTag
          }.`}
        </p>
      ) : null}
      {value === "file@1" && (
        <div className="pl-4" role="group" aria-label="File logger options">
          {writeError && (
            <p role="alert" className="py-1 text-xs text-destructive">
              {writeError}
            </p>
          )}
          {(Object.keys(fileOptions) as FileOptionKey[]).map((key) => (
            <OptionRow
              key={key}
              name={key}
              value={file[key]}
              disabled={value === null}
              onChange={onOption}
            />
          ))}
        </div>
      )}
      {saved && (
        <div className="flex items-center justify-between gap-4 py-2">
          <span className="text-xs text-muted-foreground" role="status">
            {saved.bytes === 0 ? (
              "No logs saved."
            ) : (
              <>
                <Hl>Saved logs</Hl>
                {`: ${bytesLabel(saved.bytes)} over ${saved.days} ${saved.days === 1 ? "day" : "days"}${
                  value === "file@1" ? "" : `, each kept ${file.keepDays} days`
                }`}
              </>
            )}
          </span>
          <Button size="sm" variant="outline" onClick={onShowFolder} disabled={saved.bytes === 0}>
            <FolderOpen aria-hidden="true" />
            <Hl>Show Logs in Finder</Hl>
          </Button>
        </div>
      )}
      <p className="py-2 text-xs text-muted-foreground">
        Applies from each chat’s next message, agents’ too.
      </p>
    </PluginRow>
  );
}
