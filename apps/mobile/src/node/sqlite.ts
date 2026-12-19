// `node:sqlite` over SQLite WebAssembly. The engine calls it synchronously (about 560 `.prepare(` calls), and SQLite WebAssembly is
// synchronous inside a dedicated Worker, so the engine runs in one. Files live in the origin-private file system through its
// SyncAccessHandle pool (no SharedArrayBuffer, no COOP/COEP headers); where that is absent (Node tests) every file is in memory.
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";

let sqlite3: any;
let pool: any;
const keepers = new Map<string, any>();
const ownedProfiles = new Set<string>();

export interface SqliteInit {
  /** Keep files in the origin-private file system (a Worker on a device). Default: in memory. */
  opfs?: boolean;
  /** The pool's name: files are in one pool, so a wipe reaches only its own (the self-test's is its own). Default "jai". */
  pool?: string;
  /** Where the wasm file is, when the loader cannot find it by itself. */
  locateFile?: (name: string) => string;
}

export async function initSqlite({
  opfs = false,
  locateFile,
  pool: poolName = "jai",
}: SqliteInit = {}) {
  // A new WebAssembly instance has a new heap: what an earlier one kept in memory is gone with it.
  if (ownedProfiles.size) throw new Error("Close the phone host before restarting SQLite.");
  keepers.clear();
  pool = undefined;
  sqlite3 = await (sqlite3InitModule as (options: object) => Promise<any>)({
    print: () => {},
    printErr: (m: string) => console.warn(m),
    ...(locateFile ? { locateFile } : {}),
  });
  if (opfs) pool = await sqlite3.installOpfsSAHPoolVfs({ name: poolName, initialCapacity: 8 });
  return {
    version: sqlite3.version.libVersion as string,
    files: (pool?.getFileNames() ?? []) as string[],
  };
}

/** The database files the origin-private file system holds for the app. */
export const sqliteFiles = (): string[] => pool?.getFileNames() ?? [];

/** Forgets every file the origin-private file system holds for the app (the self-test's reset, and nothing else). */
export async function wipeSqliteFiles(): Promise<number> {
  keepers.clear();
  return (await pool?.wipeFiles()) ?? 0;
}

/**
 * Deletes one database and what SQLite keeps beside it (its journal), by file: the pool also holds other files (a scripted launch's
 * own database), and a wipe of the pool would take them too. Returns how many files went. Close every connection to the file first.
 */
export async function removeSqliteDatabase(path: string): Promise<number> {
  const name = path.startsWith("/") ? path : `/${path}`;
  let removed = 0;
  for (const file of [name, `${name}-journal`, `${name}-wal`, `${name}-shm`]) {
    if (pool) {
      if (pool.getFileNames().includes(file) && (await pool.unlink(file))) removed++;
    } else {
      const keeper = keepers.get(`file:${file}?vfs=memdb`);
      if (keeper) {
        keeper.close();
        keepers.delete(`file:${file}?vfs=memdb`);
        removed++;
      }
    }
  }
  return removed;
}

/** OPFS holds exclusive SyncAccessHandles across workers; this guard prevents two hosts within one Worker. */
export function acquireSqliteProfile(path: string, schemaVersion: number): () => void {
  if (!sqlite3) throw new Error("SQLite is not started: call initSqlite() first.");
  if (!path.startsWith("/") || path.split("/").some((part) => part === "." || part === ".."))
    throw new Error("Invalid phone profile path.");
  const name = path.replace(/\/+$/, "");
  if (!name || name.includes("//")) throw new Error("Invalid phone profile path.");
  if (ownedProfiles.has(name)) throw new Error("This phone profile is already open.");
  ownedProfiles.add(name);
  try {
    const exists = pool
      ? pool.getFileNames().includes(name)
      : keepers.has(`file:${name}?vfs=memdb`);
    if (exists) {
      const db = new DatabaseSync(name, { readOnly: true });
      try {
        const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
        const current = Number(row.user_version) || 0;
        if (current > schemaVersion)
          throw new Error(
            `This chat database was written by a newer JAI (schema ${current}). Update JAI to open it.`,
          );
      } finally {
        db.close();
      }
    }
  } catch (error) {
    ownedProfiles.delete(name);
    throw error;
  }
  let released = false;
  return () => {
    if (!released) {
      released = true;
      ownedProfiles.delete(name);
    }
  };
}

const CACHE = 300;

export class DatabaseSync {
  db: any;
  isOpen = true;
  cache = new Map<string, any>();
  constructor(path: string, options: { readOnly?: boolean } = {}) {
    if (!sqlite3) throw new Error("SQLite is not started: call initSqlite() first.");
    // Without the origin-private file system a file is kept in memory under its path (the `memdb` VFS shares it between connections in
    // the process), so a database closed and opened again is the same one, as on disk.
    if (path === ":memory:") this.db = new sqlite3.oo1.DB(":memory:");
    else if (pool) this.db = new pool.OpfsSAHPoolDb(path, options.readOnly ? "r" : "c");
    else {
      const name = `file:${path.startsWith("/") ? path : `/${path}`}?vfs=memdb`;
      // A memdb vanishes with its last connection: one is kept open, so the file outlives each engine that closes it.
      if (!keepers.has(name)) {
        if (options.readOnly) throw new Error("Database does not exist.");
        keepers.set(name, new sqlite3.oo1.DB(name, "c"));
      }
      this.db = new sqlite3.oo1.DB(name, options.readOnly ? "r" : "c");
    }
  }
  get isTransaction(): boolean {
    return !sqlite3.capi.sqlite3_get_autocommit(this.db.pointer);
  }
  exec(sql: string): void {
    this.db.exec(sql);
  }
  prepare(sql: string): StatementSync {
    this.compiled(sql); // node:sqlite reports a bad statement at prepare()
    return new StatementSync(this, sql);
  }
  compiled(sql: string) {
    let stmt = this.cache.get(sql);
    if (stmt) {
      this.cache.delete(sql);
    } else {
      stmt = this.db.prepare(sql);
      if (this.cache.size >= CACHE) {
        const [oldest, old] = this.cache.entries().next().value!;
        this.cache.delete(oldest);
        old.finalize();
      }
    }
    this.cache.set(sql, stmt);
    return stmt;
  }
  close(): void {
    for (const stmt of this.cache.values()) stmt.finalize();
    this.cache.clear();
    this.db.close();
    this.isOpen = false;
  }
}

const isNamedArgs = (v: unknown) =>
  v !== null && typeof v === "object" && !(v instanceof Uint8Array) && !Array.isArray(v);

function bind(stmt: any, args: unknown[]) {
  const { capi } = sqlite3;
  const count = capi.sqlite3_bind_parameter_count(stmt.pointer);
  let named: Record<string, unknown> | undefined;
  let positional = args;
  if (args.length && isNamedArgs(args[0]))
    [named, ...positional] = args as [Record<string, unknown>, ...unknown[]];
  let next = 0;
  const put = (index: number, value: unknown) => {
    if (value === undefined)
      throw new TypeError(`Provided value cannot be bound to SQLite parameter ${index}.`);
    stmt.bind(index, value);
  };
  if (named)
    for (const [key, value] of Object.entries(named)) {
      const index = [key, `$${key}`, `:${key}`, `@${key}`]
        .map((name) => capi.sqlite3_bind_parameter_index(stmt.pointer, name))
        .find(Boolean);
      if (!index) throw new Error(`Unknown named parameter '${key}'`);
      put(index, value);
    }
  for (let index = 1; index <= count && next < positional.length; index++) {
    const name = capi.sqlite3_bind_parameter_name(stmt.pointer, index);
    if (name && !name.startsWith("?")) continue;
    put(index, positional[next++]);
  }
  if (next < positional.length) throw new Error("column index out of range");
}

export class StatementSync {
  readonly database: DatabaseSync;
  readonly sql: string;
  constructor(database: DatabaseSync, sql: string) {
    this.database = database;
    this.sql = sql;
  }
  private use<T>(args: unknown[], read: (stmt: any) => T): T {
    const stmt = this.database.compiled(this.sql);
    try {
      if (args.length) bind(stmt, args);
      return read(stmt);
    } finally {
      stmt.reset(true);
    }
  }
  all(...args: unknown[]) {
    return this.use(args, (stmt) => {
      const rows: unknown[] = [];
      while (stmt.step()) rows.push(stmt.get({}));
      return rows;
    });
  }
  get(...args: unknown[]) {
    return this.use(args, (stmt) => (stmt.step() ? stmt.get({}) : undefined));
  }
  run(...args: unknown[]) {
    return this.use(args, (stmt) => {
      while (stmt.step());
      const { db } = this.database;
      return {
        changes: db.changes(),
        lastInsertRowid: Number(sqlite3.capi.sqlite3_last_insert_rowid(db.pointer)),
      };
    });
  }
}
