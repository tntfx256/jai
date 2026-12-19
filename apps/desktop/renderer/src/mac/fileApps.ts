import { useEffect, useState } from "react";
import type { FileApp } from "./filePaths";

/** The apps for a file's Open With menu, asked while a menu is open (`path` null otherwise), so an app installed later shows up. */
export function useFileApps(chatId: string | null, path: string | null): FileApp[] {
  const [apps, setApps] = useState<FileApp[]>([]);
  useEffect(() => {
    setApps([]);
    if (path === null) return;
    let live = true;
    void window.jai
      ?.pathApps?.(chatId, path)
      .then((found) => {
        if (live) setApps(found);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [chatId, path]);
  return apps;
}

export const appLabel = (app: FileApp) => (app.default ? `${app.name} (default)` : app.name);

export const openWith = (chatId: string | null, path: string, app: FileApp) => {
  void window.jai?.openPathWith?.(chatId, path, app.path);
};
