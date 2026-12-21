import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { InstalledBinding } from "./supervisor.ts";
import { PluginRpcError, type Value, validateValue } from "./wire.ts";

const requestHash = (value: Value) => {
  if (!validateValue(value)) throw new PluginRpcError("INVALID_ARGUMENT");
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
};
const operationId = (id: string) => {
  if (!/^[A-Za-z0-9_.:-]{1,180}$/.test(id)) throw new PluginRpcError("INVALID_ARGUMENT");
};
export type MutationStatus = { state: "absent" | "unknown" } | { state: "committed"; value: Value };

/** Plugin-owned receipt in the very same SQLite transaction as its mutation. */
export class PluginMutationJournal {
  readonly #db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(
      "CREATE TABLE IF NOT EXISTS plugin_mutation_receipts (id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, value TEXT NOT NULL)",
    );
  }
  status(id: string): MutationStatus {
    operationId(id);
    const row = this.#db.prepare("SELECT value FROM plugin_mutation_receipts WHERE id=?").get(id);
    return row ? { state: "committed", value: JSON.parse(String(row.value)) } : { state: "absent" };
  }
  commit(id: string, request: Value, mutate: () => Value): { value: Value; replayed: boolean } {
    operationId(id);
    const hash = requestHash(request);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const prior = this.#db
        .prepare("SELECT request_hash,value FROM plugin_mutation_receipts WHERE id=?")
        .get(id);
      if (prior) {
        if (prior.request_hash !== hash) throw new PluginRpcError("INVALID_ARGUMENT");
        this.#db.exec("COMMIT");
        return { value: JSON.parse(String(prior.value)), replayed: true };
      }
      const value = mutate();
      if (!validateValue(value)) throw new PluginRpcError("INVALID_ARGUMENT");
      this.#db
        .prepare("INSERT INTO plugin_mutation_receipts VALUES(?,?,?)")
        .run(id, hash, JSON.stringify(value));
      this.#db.exec("COMMIT");
      return { value, replayed: false };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}

interface StoredOperation {
  principal: string;
  sha256: string;
  requestHash: string;
  value: string | null;
}
/** Core-owned intent written before the remote mutation. An interrupted operation is resolved by ID, never re-issued speculatively. */
export class RemoteMutationJournal {
  readonly #db: DatabaseSync;
  readonly #running = new Map<
    string,
    { hash: string; principal: string; sha256: string; result: Promise<Value> }
  >();
  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(
      "CREATE TABLE IF NOT EXISTS remote_plugin_mutations (id TEXT PRIMARY KEY, principal TEXT NOT NULL, sha256 TEXT NOT NULL, request_hash TEXT NOT NULL, value TEXT)",
    );
  }
  #stored(id: string): StoredOperation | undefined {
    return this.#db
      .prepare(
        "SELECT principal,sha256,request_hash AS requestHash,value FROM remote_plugin_mutations WHERE id=?",
      )
      .get(id) as StoredOperation | undefined;
  }
  #save(id: string, value: Value): Value {
    if (!validateValue(value)) throw new PluginRpcError("OUTCOME_UNKNOWN");
    this.#db
      .prepare("UPDATE remote_plugin_mutations SET value=? WHERE id=? AND value IS NULL")
      .run(JSON.stringify(value), id);
    return value;
  }
  async resolve(
    binding: Pick<InstalledBinding, "principal" | "sha256">,
    id: string,
    lookup: () => Promise<MutationStatus>,
  ): Promise<MutationStatus> {
    operationId(id);
    const prior = this.#stored(id);
    if (!prior) return { state: "absent" };
    if (prior.principal !== binding.principal || prior.sha256 !== binding.sha256)
      return { state: "unknown" };
    if (prior.value !== null) return { state: "committed", value: JSON.parse(prior.value) };
    try {
      const result = await lookup();
      if (result.state === "committed")
        return { state: "committed", value: this.#save(id, result.value) };
    } catch {
      /* An unavailable original generation cannot establish its result. */
    }
    return { state: "unknown" };
  }
  run(
    binding: Pick<InstalledBinding, "principal" | "sha256">,
    id: string,
    request: Value,
    send: () => Promise<Value>,
    lookup: () => Promise<MutationStatus>,
  ): Promise<Value> {
    operationId(id);
    if (this.#db.isTransaction) return Promise.reject(new PluginRpcError("OUTCOME_UNKNOWN"));
    const hash = requestHash(request);
    const running = this.#running.get(id);
    if (running) {
      if (
        running.hash !== hash ||
        running.principal !== binding.principal ||
        running.sha256 !== binding.sha256
      )
        return Promise.reject(new PluginRpcError("OUTCOME_UNKNOWN"));
      return running.result;
    }
    const result = (async () => {
      const prior = this.#stored(id);
      if (prior) {
        if (
          prior.requestHash !== hash ||
          prior.principal !== binding.principal ||
          prior.sha256 !== binding.sha256
        )
          throw new PluginRpcError("OUTCOME_UNKNOWN");
        const resolved = await this.resolve(binding, id, lookup);
        if (resolved.state !== "committed") throw new PluginRpcError("OUTCOME_UNKNOWN");
        return resolved.value;
      }
      this.#db
        .prepare(
          "INSERT INTO remote_plugin_mutations (id,principal,sha256,request_hash) VALUES(?,?,?,?)",
        )
        .run(id, binding.principal, binding.sha256, hash);
      try {
        return this.#save(id, await send());
      } catch {
        throw new PluginRpcError("OUTCOME_UNKNOWN");
      }
    })();
    this.#running.set(id, { hash, principal: binding.principal, sha256: binding.sha256, result });
    void result.finally(() => this.#running.delete(id)).catch(() => {});
    return result;
  }
}
