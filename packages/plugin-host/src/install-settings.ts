import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { DurableSettings, SettingsChange } from "@jai/plugin-store/ledger";
import type { SettingsCommit } from "@jai/plugin-store/lifecycle";

const KEY =
  /^(?:choice:(?:context|memory|router|instructions|skills|logs|tool(?::[A-Za-z0-9.@_-]+)?)|plugin:[a-f0-9-]{36}:[A-Za-z0-9._-]{1,128})$/;
const validValue = (value: unknown) =>
  value === null ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value)) ||
  (typeof value === "string" && Buffer.byteLength(value) <= 16_384);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Core-owned, durable settings batch. It commits only values and a receipt; runtime publication is a distinct step. */
export class InstallSettings {
  readonly #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS installed_settings_revision (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO installed_settings_revision VALUES (1, 0);
      CREATE TABLE IF NOT EXISTS installed_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS installed_settings_operations (id TEXT PRIMARY KEY, request TEXT NOT NULL, receipt TEXT NOT NULL);
    `);
  }
  snapshot(): DurableSettings {
    const revision = this.#db
      .prepare("SELECT revision FROM installed_settings_revision WHERE id=1")
      .get()!.revision;
    const values = Object.fromEntries(
      this.#db
        .prepare("SELECT key,value FROM installed_settings ORDER BY key")
        .all()
        .map((row) => [row.key, JSON.parse(String(row.value))]),
    );
    return { revision: String(revision), values };
  }
  receipt(operation: string): SettingsCommit | null {
    const row = this.#db
      .prepare("SELECT receipt FROM installed_settings_operations WHERE id=?")
      .get(operation);
    return row ? (JSON.parse(String(row.receipt)) as SettingsCommit) : null;
  }
  apply(
    operation: string,
    expectedRevision: string,
    changes: readonly SettingsChange[],
  ): SettingsCommit {
    const request = digest({ expectedRevision, changes });
    return this.#transaction(() => {
      const prior = this.#db
        .prepare("SELECT request,receipt FROM installed_settings_operations WHERE id=?")
        .get(operation);
      if (prior) {
        if (prior.request !== request) throw new Error("Settings operation changed after approval");
        return JSON.parse(String(prior.receipt));
      }
      const snapshot = this.snapshot();
      if (snapshot.revision !== expectedRevision)
        throw new Error("Settings changed since approval");
      const keys = new Set<string>();
      for (const change of changes) {
        if (
          !KEY.test(change.key) ||
          keys.has(change.key) ||
          !validValue(change.after) ||
          (snapshot.values[change.key] ?? null) !== change.before
        )
          throw new Error("Invalid settings change");
        keys.add(change.key);
        this.#write(change.key, change.after);
      }
      if (changes.length) this.#advance();
      const receipt: SettingsCommit = { snapshot: this.snapshot(), effects: [], status: "applied" };
      this.#db
        .prepare("INSERT INTO installed_settings_operations VALUES(?,?,?)")
        .run(operation, request, JSON.stringify(receipt));
      return receipt;
    });
  }
  revert(operation: string, expectedRevision: string, old: DurableSettings): SettingsCommit {
    return this.#transaction(() => {
      const prior = this.receipt(operation);
      if (!prior) throw new Error("Settings operation was not applied");
      if (prior.status === "reverted") return prior;
      const current = this.snapshot();
      if (current.revision !== expectedRevision || current.revision !== prior.snapshot.revision)
        throw new Error("Settings changed after installation");
      for (const key of new Set([...Object.keys(current.values), ...Object.keys(old.values)])) {
        const value = old.values[key] ?? null;
        if (!KEY.test(key) || !validValue(value)) throw new Error("Invalid rollback settings");
        this.#write(key, value);
      }
      this.#advance();
      const receipt: SettingsCommit = {
        snapshot: this.snapshot(),
        effects: [],
        status: "reverted",
      };
      this.#db
        .prepare("UPDATE installed_settings_operations SET receipt=? WHERE id=?")
        .run(JSON.stringify(receipt), operation);
      return receipt;
    });
  }
  /** The host validates declarations and grants before accepting a manual plugin setting. */
  change(expectedRevision: string, change: SettingsChange): DurableSettings {
    return this.#transaction(() => {
      const current = this.snapshot();
      if (
        current.revision !== expectedRevision ||
        (current.values[change.key] ?? null) !== change.before ||
        !KEY.test(change.key) ||
        !validValue(change.after)
      )
        throw new Error("Settings changed or are invalid");
      if (change.before !== change.after) {
        this.#write(change.key, change.after);
        this.#advance();
      }
      return this.snapshot();
    });
  }
  #advance() {
    this.#db.exec("UPDATE installed_settings_revision SET revision=revision+1 WHERE id=1");
  }
  #write(key: string, value: DurableSettings["values"][string]) {
    if (value === null) this.#db.prepare("DELETE FROM installed_settings WHERE key=?").run(key);
    else
      this.#db
        .prepare(
          "INSERT INTO installed_settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(key, JSON.stringify(value));
  }
  #transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}
