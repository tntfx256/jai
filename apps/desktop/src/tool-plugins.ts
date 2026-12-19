import { toolPluginsView, type KeyStore, type ToolEngine } from "@jai/engine/tool-plugins-view";

type Handlers = {
  handle(channel: string, listener: (event: unknown, ...args: any[]) => unknown): void;
};

/** Settings > Plugins' tool rows. `keys` takes only the declared secrets, so nothing else can be saved or removed here. */
export function installToolPlugins(ipcMain: Handlers, engine: ToolEngine, keys: KeyStore) {
  ipcMain.handle("jai:tool-plugins", () => toolPluginsView(engine, keys));
  ipcMain.handle("jai:tool-plugin-choose", (_event, family, key) => {
    engine.setSetting(`tool.${family}`, key);
  });
  ipcMain.handle("jai:tool-secret-save", (_event, id, value) =>
    keys.setKey(id, typeof value === "string" ? value.trim() : ""),
  );
  ipcMain.handle("jai:tool-secret-remove", (_event, id) => keys.removeKey(id));
}
