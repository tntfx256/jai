import type { SettingDeclaration, SettingValue } from "./marketplace.ts";

export const MAX_SETTING_BYTES = 16_384;

/** Whether a plugin's setting may have this value. Empty text is no value. A key is never one: it goes to the protected store. */
export function settingAccepts(setting: SettingDeclaration, value: unknown): value is SettingValue {
  if (setting.type === "secret" || typeof value !== setting.type || value === "") return false;
  if (typeof value === "number" && !Number.isFinite(value)) return false;
  if (typeof value === "string" && new TextEncoder().encode(value).length > MAX_SETTING_BYTES)
    return false;
  return !setting.choices || setting.choices.some((choice) => choice.value === value);
}

/**
 * What the plugin and the form see: the saved value, else the default, else null. A switch that was never touched is off. A saved
 * value that the installed version no longer allows counts as not saved.
 */
export function settingValues(
  settings: readonly SettingDeclaration[],
  saved: (id: string) => unknown,
): Record<string, SettingValue | null> {
  return Object.fromEntries(
    settings
      .filter((setting) => setting.type !== "secret")
      .map((setting) => {
        const value = saved(setting.id);
        if (settingAccepts(setting, value)) return [setting.id, value];
        return [setting.id, setting.default ?? (setting.type === "boolean" ? false : null)];
      }),
  );
}
