import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { refuseNewer } from "@jai/engine/schema";
import { backUpDatabase } from "./database-backup.ts";

/**
 * Inspect existing data before creating product files, then own the profile until shutdown. A database an older JAI wrote is backed up
 * here, before either composition opens the engine, which updates it.
 */
export function ownProfile(userData: string): () => void {
  const database = path.join(userData, "data", "jai.sqlite");
  const check = () => {
    if (!existsSync(database)) return;
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      refuseNewer(db);
    } finally {
      db.close();
    }
  };
  check();
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(path.join(userData, "profile-lock.sqlite"));
  try {
    lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE;");
  } catch {
    lock.close();
    throw new Error("Close the app using this profile before opening it again.");
  }
  try {
    check();
    backUpDatabase(database);
  } catch (error) {
    lock.close();
    throw error;
  }
  return () => lock.close();
}
