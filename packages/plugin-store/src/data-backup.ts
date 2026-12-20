import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { archivePath, pathKey } from "./paths.ts";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const MAX_ENTRIES = 4096;
const MAX_BYTES = 512 * 1024 * 1024;

export type DataEntry =
  | { path: string; type: "directory" }
  | { path: string; type: "file"; size: number; sha256: string };
export interface DataInventory {
  exists: boolean;
  entries: DataEntry[];
}
export interface MigrationBackup {
  operation: string;
  lineage: string;
  before: DataInventory;
}

function id(value: string): string {
  if (!UUID.test(value)) throw new Error("Invalid opaque backup path");
  return value;
}

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function privateDirectory(path: string) {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077 ||
    (await realpath(path)) !== path
  )
    throw new Error("Unsafe plugin data directory");
}

async function sync(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function ensureDirectory(path: string) {
  if (!(await exists(path))) {
    await mkdir(path, { mode: 0o700 });
    await sync(dirname(path));
  }
  await privateDirectory(path);
}

function sameInventory(first: DataInventory, second: DataInventory): boolean {
  return JSON.stringify(first) === JSON.stringify(second);
}

/** Scan exact owned bytes, optionally making a bounded, exclusive copy into a fresh directory. */
async function inventory(source: string, destination?: string): Promise<DataInventory> {
  if (!(await exists(source))) return { exists: false, entries: [] };
  await privateDirectory(source);
  const entries: DataEntry[] = [];
  const keys = new Set<string>();
  let total = 0;
  if (destination) await mkdir(destination, { mode: 0o700 });
  async function walk(relative: string) {
    const fromDirectory = join(source, relative);
    for (const name of (await readdir(fromDirectory)).sort()) {
      const relativePath = relative ? relative + "/" + name : name;
      archivePath(relativePath);
      const key = pathKey(relativePath);
      if (keys.has(key) || keys.size >= MAX_ENTRIES)
        throw new Error("Data inventory alias or entry limit");
      keys.add(key);
      const from = join(source, relativePath);
      const to = destination && join(destination, relativePath);
      const info = await lstat(from);
      if (info.uid !== process.getuid?.() || info.mode & 0o077 || (await realpath(from)) !== from)
        throw new Error("Data inventory contains an unsafe path");
      if (info.isDirectory()) {
        entries.push({ path: relativePath, type: "directory" });
        if (to) await mkdir(to, { mode: 0o700 });
        await walk(relativePath);
        if (to) await sync(to);
        continue;
      }
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size > MAX_BYTES ||
        total + info.size > MAX_BYTES
      )
        throw new Error("Data inventory contains a special, linked or oversized file");
      const input = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW);
      let output;
      try {
        const opened = await input.stat();
        if (
          opened.ino !== info.ino ||
          opened.dev !== info.dev ||
          opened.nlink !== 1 ||
          opened.size !== info.size
        )
          throw new Error("Plugin data changed before snapshot");
        if (to) output = await open(to, "wx", 0o600);
        const hash = createHash("sha256");
        let size = 0;
        for await (const chunk of input.createReadStream({ autoClose: false })) {
          size += chunk.length;
          if (size > info.size) throw new Error("Plugin data grew during snapshot");
          hash.update(chunk);
          if (output) {
            let offset = 0;
            while (offset < chunk.length) {
              const { bytesWritten } = await output.write(chunk, offset, chunk.length - offset);
              if (!bytesWritten) throw new Error("Plugin data copy made no progress");
              offset += bytesWritten;
            }
          }
        }
        const after = await input.stat();
        if (
          size !== info.size ||
          after.mtimeMs !== opened.mtimeMs ||
          after.ctimeMs !== opened.ctimeMs
        )
          throw new Error("Plugin data changed during snapshot");
        if (output) await output.sync();
        total += size;
        entries.push({ path: relativePath, type: "file", size, sha256: hash.digest("hex") });
      } finally {
        await output?.close();
        await input.close();
      }
    }
  }
  await walk("");
  if (destination) {
    await sync(destination);
    await sync(dirname(destination));
  }
  return { exists: true, entries };
}

/**
 * Generic per-plugin migration backup. The host must stop all writers/close database handles
 * before capture or restore and persist the record in its operation journal.
 */
export class OwnedDataBackup {
  private readonly data: string;
  private readonly backups: string;

  constructor(profile: string) {
    this.data = join(profile, "plugins-data");
    this.backups = join(profile, "plugin-backups");
  }

  async initialize() {
    await privateDirectory(dirname(this.data));
    await ensureDirectory(this.data);
    await ensureDirectory(this.backups);
  }

  private folder(operation: string, lineage: string) {
    return join(this.backups, id(operation), id(lineage));
  }

  async inspect(lineage: string): Promise<DataInventory> {
    await privateDirectory(this.data);
    return inventory(join(this.data, id(lineage)));
  }

  async capture(operation: string, lineage: string): Promise<MigrationBackup> {
    const folder = this.folder(operation, lineage);
    await ensureDirectory(dirname(folder));
    await mkdir(folder, { mode: 0o700 }); // one-time capture; never overwrite an existing recovery backup
    try {
      const before = await inventory(join(this.data, id(lineage)), join(folder, "snapshot"));
      if (
        !sameInventory(before, await this.inspect(lineage)) ||
        !sameInventory(before, await inventory(join(folder, "snapshot")))
      )
        throw new Error("Plugin data backup verification failed");
      await sync(folder);
      await sync(dirname(folder));
      return { operation, lineage, before };
    } catch (error) {
      // Only this newly created backup folder is owned by the failed capture.
      await inventory(folder);
      await rm(folder, { recursive: true });
      throw error;
    }
  }

  /**
   * Restore only the exact expected migrated inventory. A durable displaced directory remains
   * available for diagnosis until the host explicitly retires this backup operation.
   */
  async restore(record: MigrationBackup, expectedCurrent: DataInventory): Promise<void> {
    const folder = this.folder(record.operation, record.lineage);
    await privateDirectory(folder);
    const snapshot = join(folder, "snapshot");
    const displaced = join(folder, "displaced");
    const stage = join(folder, "restore-stage");
    const data = join(this.data, id(record.lineage));
    if (!sameInventory(record.before, await inventory(snapshot)))
      throw new Error("Migration backup no longer matches recorded inventory");
    const current = await inventory(data);
    if (sameInventory(current, record.before)) {
      await sync(this.data);
      await sync(folder);
      return;
    }
    const moved = await inventory(displaced);
    if (moved.exists) {
      if (!sameInventory(moved, expectedCurrent) || current.exists)
        throw new Error("Cannot prove interrupted migration restore");
    } else {
      if (!sameInventory(current, expectedCurrent))
        throw new Error("Plugin data changed since migration; preserve both data versions");
      if (current.exists) {
        await rename(data, displaced);
        await sync(this.data);
        await sync(folder);
      }
    }
    if (record.before.exists) {
      if (await exists(stage)) {
        await inventory(stage);
        await rm(stage, { recursive: true });
      }
      const copied = await inventory(snapshot, stage);
      if (!sameInventory(copied, record.before))
        throw new Error("Restore stage verification failed");
      await rename(stage, data);
      await sync(this.data);
      await sync(folder);
    }
    if (!sameInventory(record.before, await inventory(data)))
      throw new Error("Restored plugin data verification failed");
  }

  /** Call only after a verified successful turn or explicit removal of this backup. */
  async discard(record: MigrationBackup): Promise<void> {
    const folder = this.folder(record.operation, record.lineage);
    if (!(await exists(folder))) return;
    // Validate each bounded tree independently; snapshot plus displaced data can exceed one inventory limit.
    for (const name of await readdir(folder)) {
      if (!["snapshot", "displaced", "restore-stage"].includes(name))
        throw new Error("Unexpected migration backup content");
      await inventory(join(folder, name));
    }
    await rm(folder, { recursive: true });
    const operation = dirname(folder);
    await sync(operation);
    if (!(await readdir(operation)).length) {
      await rmdir(operation);
      await sync(this.backups);
    }
  }
}
