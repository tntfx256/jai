import * as React from "react";
import type { SettingDeclaration, SettingValue } from "@jai/plugin-api/marketplace";
import { Input } from "@jai/ui/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@jai/ui/components/ui/native-select";
import { Switch } from "@jai/ui/components/ui/switch";
import { Action } from "./marketplace-controls";
import type { InstalledPlugin, MarketplaceAPI, PluginSettingsState } from "./marketplace-types";

/** The words of a form are the plugin's, and must not pass for JAI's. */
export function WrittenBy({ plugin }: { plugin: InstalledPlugin }) {
  if (plugin.official) return null;
  return (
    <p className="text-xs text-muted-foreground">
      Written by the plugin {plugin.id}, not by JAI. What you type here goes to this plugin.
    </p>
  );
}

type Save = (value: SettingValue | null) => Promise<void>;

function Setting({
  setting,
  value,
  stored,
  save,
}: {
  setting: SettingDeclaration;
  value: SettingValue | null;
  /** What JAI knows of a key. It never shows the key itself. */
  stored: PluginSettingsState["keys"][string];
  save: Save;
}) {
  const id = React.useId();
  const shown = value === null ? "" : String(value);
  const [draft, setDraft] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [status, setStatus] = React.useState<{ text: string; failed?: boolean }>();
  const secret = setting.type === "secret";
  const saved = stored === "saved";
  const unreadable = secret && stored === "unreadable";
  const title = setting.title ?? setting.id;
  const missing = setting.needed && (secret ? stored === "missing" : value === null);
  const text = draft ?? (secret ? "" : shown);
  const change = async (next: SettingValue | null, done: string) => {
    if (busy) return;
    setBusy(true);
    setStatus(undefined);
    try {
      await save(next);
      setDraft(null);
      setStatus({ text: done });
    } catch {
      setStatus({ text: "Couldn’t save it. Try again.", failed: true });
    } finally {
      setBusy(false);
      // The button that was pressed can be gone or off now. The keyboard goes back to the field.
      setTimeout(() => {
        if (document.activeElement === document.body) document.getElementById(id)?.focus();
      });
    }
  };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const typed = text.trim();
    if (secret) {
      if (typed) void change(typed, "Key saved");
      return;
    }
    if (setting.type === "number") {
      const number = Number(typed);
      if (typed && !Number.isFinite(number)) {
        setStatus({ text: "Type a number.", failed: true });
        return;
      }
      void change(typed ? number : null, "Saved");
    } else void change(typed || null, "Saved");
  };
  const mark = missing ? "Needed" : unreadable ? "Can’t be read" : secret && saved ? "Saved" : null;
  const described = [mark && `${id}-mark`, setting.help && `${id}-help`, status && `${id}-status`]
    .filter(Boolean)
    .join(" ");
  const field = {
    id,
    // Not disabled while it saves, which would take the keyboard away.
    "aria-busy": busy || undefined,
    "aria-describedby": described || undefined,
    "aria-invalid": status?.failed || undefined,
  };
  const head = (
    <div className="min-w-0">
      <label htmlFor={id} className="text-sm font-medium break-words">
        {title}
      </label>
      {mark && (
        <span id={`${id}-mark`} className="ml-2 text-xs text-muted-foreground">
          {mark}
        </span>
      )}
      {setting.help && (
        <p id={`${id}-help`} className="text-[13px] break-words text-muted-foreground">
          {setting.help}
        </p>
      )}
    </div>
  );
  const note = (
    <p
      id={`${id}-status`}
      role={status?.failed ? "alert" : "status"}
      className={status?.failed ? "text-xs text-destructive" : "text-xs"}
    >
      {status?.text}
    </p>
  );
  if (setting.type === "boolean" || setting.choices)
    return (
      <div className="py-1">
        <div className="flex min-h-[42px] items-center justify-between gap-3">
          {head}
          {setting.choices ? (
            <NativeSelect
              {...field}
              value={shown}
              onChange={(event) => {
                const chosen = setting.choices!.find(
                  (choice) => String(choice.value) === event.target.value,
                );
                void change(chosen?.value ?? null, "Saved");
              }}
            >
              {/* Without a default there can be nothing chosen, and a way back to it. */}
              {setting.default === undefined && (
                <NativeSelectOption value="">
                  {setting.needed ? "Choose…" : "None"}
                </NativeSelectOption>
              )}
              {setting.choices.map((choice) => (
                <NativeSelectOption key={String(choice.value)} value={String(choice.value)}>
                  {choice.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          ) : (
            <Switch
              {...field}
              aria-label={title}
              checked={value === true}
              onCheckedChange={(next) => void change(next, "Saved")}
            />
          )}
        </div>
        {note}
      </div>
    );
  return (
    <form className="space-y-1.5 py-2" onSubmit={submit}>
      {head}
      <div className="flex items-center gap-2">
        <Input
          {...field}
          type={secret ? "password" : "text"}
          inputMode={setting.type === "number" ? "decimal" : undefined}
          autoComplete="off"
          spellCheck={false}
          dir="auto"
          placeholder={
            secret ? (stored === "missing" ? "Paste a key" : "Paste a new key") : undefined
          }
          readOnly={busy}
          value={text}
          onChange={(event) => setDraft(event.target.value)}
        />
        <Action submit disabled={busy || (secret ? !text.trim() : text.trim() === shown)}>
          {secret ? "Save Key" : "Save"}
        </Action>
        {secret && stored !== "missing" && (
          <Action disabled={busy} onClick={() => void change(null, "Key removed")}>
            Remove Key
          </Action>
        )}
      </div>
      {unreadable && (
        <p className="text-xs">
          JAI can’t read its saved keys now. Paste this one again, or remove it.
        </p>
      )}
      {note}
    </form>
  );
}

/** The form JAI draws from what the plugin declares. A model's key is not here: it is under Connect, with the account. */
export function PluginSettings({
  plugin,
  api,
  revision,
  onSaved,
}: {
  plugin: InstalledPlugin;
  api: MarketplaceAPI;
  /** Changes when the saved values may have. */
  revision: string;
  onSaved: () => Promise<unknown>;
}) {
  const { lineage, manifest } = plugin;
  const [state, setState] = React.useState<PluginSettingsState>();
  const [failed, setFailed] = React.useState(false);
  const model = manifest.kinds.includes("provider");
  const settings = manifest.settings.filter((setting) => !(model && setting.type === "secret"));
  const some = settings.length > 0;
  const read = React.useCallback(async () => {
    if (!some) return;
    try {
      setState(await api.settings(lineage));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [api, lineage, some]);
  React.useEffect(() => void read(), [read, revision]);
  if (!some) return null;
  return (
    <section aria-label="Settings">
      <h3 className="text-sm font-semibold">Settings</h3>
      <WrittenBy plugin={plugin} />
      {failed && (
        <div role="alert" className="flex items-center justify-between gap-2 py-1 text-sm">
          Couldn’t read the settings.
          <Action onClick={() => void read()}>Try Again</Action>
        </div>
      )}
      {state && (
        <div className="divide-y divide-border">
          {settings.map((setting) => (
            <Setting
              key={setting.id}
              setting={setting}
              value={state.values[setting.id] ?? null}
              stored={state.keys[setting.id] ?? "missing"}
              save={async (value) => {
                await api.setting({ lineage, id: setting.id, value });
                await read();
                await onSaved();
              }}
            />
          ))}
        </div>
      )}
    </section>
  );
}
