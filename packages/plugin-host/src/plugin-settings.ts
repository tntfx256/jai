import type { JaiPluginManifest, SettingValue } from "@jai/plugin-api/marketplace";
import { settingValues } from "@jai/plugin-api/settings";
import type { InstalledBinding, Service } from "./supervisor.ts";

/** What the person set for one installed plugin. Keys are not here. */
export function savedSettings(
  manifest: JaiPluginManifest,
  lineage: string,
  values: Readonly<Record<string, unknown>>,
): Record<string, SettingValue | null> {
  return settingValues(manifest.settings, (id) => values[`plugin:${lineage}:${id}`]);
}

/** `settings.get`: the calling plugin's own form, read again on each call, so a change counts from the next one. */
export function settingsService(
  read: (binding: InstalledBinding) => Record<string, SettingValue | null>,
): Service {
  return {
    args: (value) => value === null,
    result: (value) => value !== null && typeof value === "object" && !Array.isArray(value),
    allowed: () => true,
    run: (_args, invocation, _authority, binding) => {
      invocation.check();
      return read(binding);
    },
  };
}
