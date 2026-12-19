import type { ToolChoiceStatus } from "./index.ts";

/** Where a tool secret is kept (the Mac's `createToolKeyStore`, the phone's secrets): only the calls Settings > Plugins makes. */
export interface KeyStore {
  getKey(provider: string): Promise<string | null>;
  setKey(provider: string, key: string): Promise<void>;
  removeKey(provider: string): Promise<void>;
}

/** The engine calls Settings > Plugins makes for the tool families (packages/engine/src/index.ts). */
export type ToolEngine = {
  toolChoicesStatus(): ToolChoiceStatus[];
  setSetting(key: string, value: string): unknown;
};

/** A secret's state, never its value. */
async function secretState(keys: KeyStore, id: string) {
  try {
    return (await keys.getKey(id)) ? ("set" as const) : ("missing" as const);
  } catch {
    return "unreadable" as const;
  }
}

/** Each family with its choices, what each choice declares, and the state of each declared secret. */
export function toolPluginsView(engine: ToolEngine, keys: KeyStore) {
  return Promise.all(
    engine.toolChoicesStatus().map(async ({ providers, ...family }) => ({
      ...family,
      choices: await Promise.all(
        providers.map(async (provider) => ({
          ...provider,
          settings: await Promise.all(
            provider.settings.map(async (setting) => ({
              ...setting,
              state: await secretState(keys, setting.id),
            })),
          ),
        })),
      ),
    })),
  );
}
