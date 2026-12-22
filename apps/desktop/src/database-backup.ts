import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { schemaVersion } from "@jai/engine/schema";

/** The chats could not be copied, so they must not be updated. The database itself was not written to. */
export class DatabaseBackupError extends Error {
  readonly kind: "space" | "failed";
  /** Bytes a copy needs free: the database and its write-ahead log, plus a tenth. */
  readonly needed: number;

  constructor(kind: "space" | "failed", needed: number, cause?: unknown) {
    const reason = cause instanceof Error ? cause.message : "not enough free space";
    super(`The chat database could not be backed up: ${reason}`, { cause });
    this.name = "DatabaseBackupError";
    this.kind = kind;
    this.needed = needed;
  }
}

function readOnly<T>(file: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

const userVersion = (db: DatabaseSync) =>
  Number(db.prepare("PRAGMA user_version").get()?.user_version) || 0;

function sync(target: string) {
  const handle = openSync(target, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

/** The steps that touch the disk, each replaceable so a test can make it fail. */
const disk = {
  freeBytes(folder: string): number {
    const stats = statfsSync(folder);
    return stats.bavail * stats.bsize;
  },
  copy(database: string, target: string) {
    // Reads the write-ahead log too, and writes nothing to the source.
    readOnly(database, (db) => db.prepare("VACUUM INTO ?").run(target));
  },
  protect(file: string) {
    chmodSync(file, 0o600);
  },
  /** The schema version of an intact database; throws for a damaged one. */
  inspect(file: string): number {
    return readOnly(file, (db) => {
      const found = db.prepare("PRAGMA quick_check").all();
      if (found.length !== 1 || found[0]!.quick_check !== "ok")
        throw new Error("The copy is damaged");
      return userVersion(db);
    });
  },
  syncFile: sync,
  publish(temporary: string, target: string) {
    try {
      // Unlike a rename, a link never replaces a file that is already there.
      linkSync(temporary, target);
    } catch (error) {
      if (existsSync(target)) throw error;
      // A volume without hard links.
      renameSync(temporary, target);
    }
  },
  syncFolder: sync,
};

const temporaryName = /^\.jai-backup-[0-9a-f-]{36}\.tmp(-journal|-wal|-shm)?$/;

/** When the database or its write-ahead log last changed on disk: written, or moved into place. */
function changedAt(database: string): number {
  const main = statSync(database);
  const log = statSync(`${database}-wal`, { throwIfNoEntry: false });
  // Opening the database leaves an empty log behind, which holds nothing.
  const files = log?.size ? [main, log] : [main];
  return Math.max(...files.flatMap((file) => [file.mtimeMs, file.ctimeMs]));
}

/**
 * Copies a database an older JAI wrote to `backups/jai-v<version>.sqlite` beside it, before this one updates it. Returns the copy that
 * covers it, or null when there is nothing to update. An existing copy is never replaced or removed. Call only while owning the profile.
 */
export function backUpDatabase(
  database: string,
  replaced: Partial<typeof disk> = {},
): string | null {
  if (!existsSync(database)) return null;
  const steps = { ...disk, ...replaced };
  let needed = 0;
  try {
    const from = readOnly(database, userVersion);
    if (from <= 0 || from >= schemaVersion) return null;
    const log = statSync(`${database}-wal`, { throwIfNoEntry: false });
    needed = Math.ceil((statSync(database).size + (log?.size ?? 0)) * 1.1);

    const folder = path.join(path.dirname(database), "backups");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!lstatSync(folder).isDirectory()) throw new Error("The backups folder is a link");
    chmodSync(folder, 0o700);
    // Left behind when JAI was stopped in the middle of a copy.
    for (const name of readdirSync(folder)) {
      const file = path.join(folder, name);
      if (temporaryName.test(name) && lstatSync(file).isFile()) rmSync(file);
    }

    const pattern = new RegExp(`^jai-v${from}(?:-([1-9][0-9]*))?\\.sqlite$`);
    const copies = readdirSync(folder)
      .flatMap((name) => {
        const match = pattern.exec(name);
        return match ? [{ file: path.join(folder, name), number: Number(match[1] ?? 1) }] : [];
      })
      .sort((a, b) => b.number - a.number);
    const changed = changedAt(database);
    const covers = ({ file }: { file: string }) => {
      const state = lstatSync(file);
      // A copy older than the database may lack the latest chats.
      if (!state.isFile() || state.mtimeMs < changed) return false;
      try {
        return steps.inspect(file) === from;
      } catch {
        return false;
      }
    };
    const existing = copies.find(covers);
    if (existing) return existing.file;

    if (steps.freeBytes(folder) < needed) throw new DatabaseBackupError("space", needed);
    const number = (copies[0]?.number ?? 0) + 1;
    const target = path.join(folder, `jai-v${from}${number === 1 ? "" : `-${number}`}.sqlite`);
    const temporary = path.join(folder, `.jai-backup-${randomUUID()}.tmp`);
    try {
      steps.copy(database, temporary);
      steps.protect(temporary);
      if (steps.inspect(temporary) !== from) throw new Error("The copy has another schema version");
      steps.syncFile(temporary);
      steps.publish(temporary, target);
      rmSync(temporary, { force: true });
      steps.syncFolder(folder);
      steps.syncFolder(path.dirname(folder));
    } finally {
      for (const suffix of ["", "-journal", "-wal", "-shm"])
        rmSync(temporary + suffix, { force: true });
    }
    return target;
  } catch (error) {
    if (error instanceof DatabaseBackupError) throw error;
    const { code, errcode } = error as { code?: string; errcode?: number };
    // 13 is SQLITE_FULL.
    const full = code === "ENOSPC" || code === "EDQUOT" || (errcode ?? 0) % 256 === 13;
    throw new DatabaseBackupError(full ? "space" : "failed", needed, error);
  }
}
