import { mkdirSync } from "node:fs";
import path from "node:path";

/**
 * Where the chats are: `data` in the app's user-data folder, which the app makes before the engine opens the database. What hangs off the
 * database (attachments, knowledge, spills) is beside it there. An older version kept its database and these in the user-data folder
 * itself: those files are never opened, changed or removed, and an older version still finds them. Accounts, keys, browser data and the
 * usage log are not chats, and stay in the user-data folder.
 */
export function prepareDataPaths(
  userData: string,
  makeFolder: (folder: string) => void = (folder) => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  },
): { database: string; workspaces: string } {
  const data = path.join(userData, "data");
  makeFolder(data);
  return {
    database: path.join(data, "jai.sqlite"),
    /** The private folders of chats that have no working folder. Made by the tools when one is needed. */
    workspaces: path.join(data, "workspaces"),
  };
}
