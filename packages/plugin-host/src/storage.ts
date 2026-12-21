import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Authority, InstalledBinding, Service, ServiceInvocation } from "./supervisor.ts";
import { PluginRpcError, type Value, validateValue } from "./wire.ts";

export const MAX_SECRET_BYTES = 16_384;
const MAX_VALUE_BYTES = 1_048_576;
const KEY = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const PERMISSIONS = [
  "storage.get",
  "storage.set",
  "storage.delete",
  "secrets.get",
  "secrets.set",
  "secrets.delete",
] as const;
type Permission = (typeof PERMISSIONS)[number];
export type StorageScope = "plugin" | "chat";
/** The protected backend must call `check` immediately before its actual operation, including after asynchronous preparation. */
export interface PluginSecretStore {
  get(key: string, check: () => void): Promise<string | null>;
  set(key: string, secret: string, check: () => void): Promise<void>;
  delete(key: string, check: () => void): Promise<void>;
}
export interface StoragePolicy {
  /** Use verified store hash/lineage plus current process/grant/turn state. The supervisor imposes its own generation fence. */
  allowed(binding: InstalledBinding, authority: Authority, permission: Permission): boolean;
  /** Look up actual host ownership; a plugin cannot choose either the chat or the owner. */
  ownsChat(chatId: string, ownerChatId: string): boolean;
}
interface Address {
  scope: StorageScope;
  key: string;
}
type RecordValue = { [key: string]: Value };
function record(value: Value): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function address(value: Value, writes: boolean, secret: boolean): value is RecordValue & Address {
  if (
    !record(value) ||
    Object.keys(value).length !== (writes ? 3 : 2) ||
    !Object.hasOwn(value, "scope") ||
    !Object.hasOwn(value, "key") ||
    (value.scope !== "plugin" && value.scope !== "chat") ||
    typeof value.key !== "string" ||
    !KEY.test(value.key)
  )
    return false;
  if (!writes) return true;
  if (!Object.hasOwn(value, "value") || !validateValue(value.value)) return false;
  return secret
    ? typeof value.value === "string" && Buffer.byteLength(value.value) <= MAX_SECRET_BYTES
    : Buffer.byteLength(JSON.stringify(value.value)) <= MAX_VALUE_BYTES;
}
const denied = () => new PluginRpcError("PERMISSION_DENIED");
const unavailable = () => new PluginRpcError("CAPABILITY_UNAVAILABLE");
const unknown = () => new PluginRpcError("OUTCOME_UNKNOWN");

/** Storage database belongs to this profile and is opened only by the host. Plugin code receives these six narrow RPC methods. */
export class PluginStorage {
  readonly #db: DatabaseSync;
  readonly #policy: StoragePolicy;
  readonly #secrets?: PluginSecretStore;
  // Serializing protected-store operations also orders deletion and prevents concurrent set/delete bookkeeping races.
  #secretTail: Promise<unknown> = Promise.resolve();
  constructor(db: DatabaseSync, policy: StoragePolicy, secrets?: PluginSecretStore) {
    this.#db = db;
    this.#policy = policy;
    this.#secrets = secrets;
    db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_private_values (
        plugin TEXT NOT NULL, principal TEXT NOT NULL, chat TEXT NOT NULL, key TEXT NOT NULL,
        value TEXT NOT NULL, PRIMARY KEY(plugin, principal, chat, key)
      );
      CREATE TABLE IF NOT EXISTS plugin_protected_keys (
        plugin TEXT NOT NULL, principal TEXT NOT NULL, chat TEXT NOT NULL, key TEXT NOT NULL PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS plugin_deleted_chats (chat TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS plugin_deleted_lineages (plugin TEXT NOT NULL, principal TEXT NOT NULL, PRIMARY KEY(plugin, principal));
    `);
  }
  #check(
    binding: InstalledBinding,
    authority: Authority,
    permission: Permission,
    scope: StorageScope,
  ): string {
    if (
      !binding.id ||
      !binding.principal ||
      !binding.sha256 ||
      !authority.permissions.has(permission) ||
      !this.#policy.allowed(binding, authority, permission)
    )
      throw denied();
    // All calls belong to a real, still-live owner chat, including plugin-wide mutations initiated from that turn.
    if (
      !authority.chatId ||
      !authority.ownerChatId ||
      !this.#policy.ownsChat(authority.chatId, authority.ownerChatId) ||
      this.#db
        .prepare("SELECT 1 FROM plugin_deleted_chats WHERE chat IN (?, ?)")
        .get(authority.chatId, authority.ownerChatId) ||
      this.#db
        .prepare("SELECT 1 FROM plugin_deleted_lineages WHERE plugin=? AND principal=?")
        .get(binding.id, binding.principal)
    )
      throw denied();
    return scope === "chat" ? authority.ownerChatId : "";
  }
  #scope(
    args: RecordValue & Address,
    binding: InstalledBinding,
    authority: Authority,
    permission: Permission,
    invocation: ServiceInvocation,
  ): string {
    invocation.check();
    return this.#check(binding, authority, permission, args.scope);
  }
  #secureKey(binding: InstalledBinding, chat: string, key: string): string {
    // Stable across verified rotations/restarts but not lineage or local/catalog replacements. Raw key names are not indexed.
    return `jai.plugin.${createHash("sha256")
      .update(JSON.stringify([binding.id, binding.principal, chat, key]))
      .digest("hex")}`;
  }
  #serial<T>(run: () => Promise<T>): Promise<T> {
    const operation = this.#secretTail.then(run, run);
    this.#secretTail = operation.catch(() => {});
    return operation;
  }

  services(): ReadonlyMap<string, Service> {
    return new Map(
      PERMISSIONS.map((permission): [Permission, Service] => {
        const secret = permission.startsWith("secrets.");
        const writes = permission.endsWith(".set");
        const reads = permission.endsWith(".get");
        const valid = (args: Value) => address(args, writes, secret);
        return [
          permission,
          {
            args: valid,
            result: (value) =>
              reads
                ? secret
                  ? value === null ||
                    (typeof value === "string" && Buffer.byteLength(value) <= MAX_SECRET_BYTES)
                  : validateValue(value)
                : value === null,
            mutates: !reads,
            allowed: (binding, authority, args) => {
              if (!valid(args)) return false;
              try {
                this.#check(binding, authority, permission, (args as RecordValue & Address).scope);
                return true;
              } catch {
                return false;
              }
            },
            run: (args, invocation, authority, binding) => {
              if (!address(args, writes, secret)) throw new PluginRpcError("INVALID_ARGUMENT");
              const check = () => this.#scope(args, binding, authority, permission, invocation);
              if (!secret) {
                const chat = check();
                const fields = [binding.id, binding.principal, chat, args.key] as const;
                if (reads) {
                  const row = this.#db
                    .prepare(
                      "SELECT value FROM plugin_private_values WHERE plugin=? AND principal=? AND chat=? AND key=?",
                    )
                    .get(...fields);
                  return row ? (JSON.parse(String(row.value)) as Value) : null;
                }
                if (writes)
                  this.#db
                    .prepare(
                      "INSERT INTO plugin_private_values VALUES (?, ?, ?, ?, ?) ON CONFLICT(plugin, principal, chat, key) DO UPDATE SET value=excluded.value",
                    )
                    .run(...fields, JSON.stringify(args.value));
                else
                  this.#db
                    .prepare(
                      "DELETE FROM plugin_private_values WHERE plugin=? AND principal=? AND chat=? AND key=?",
                    )
                    .run(...fields);
                return null;
              }
              return this.#serial(async () => {
                const chat = check();
                const backend = this.#secrets;
                if (!backend) throw unavailable();
                const key = this.#secureKey(binding, chat, args.key);
                // Register before sending a write to the secure backend. If the reply is interrupted, a later host purge can still find it.
                if (writes)
                  this.#db
                    .prepare("INSERT OR IGNORE INTO plugin_protected_keys VALUES (?, ?, ?, ?)")
                    .run(binding.id, binding.principal, chat, key);
                let began = false;
                const boundary = () => {
                  check();
                  began = true;
                };
                try {
                  if (reads) {
                    const value = await backend.get(key, boundary);
                    if (
                      !began ||
                      !(
                        value === null ||
                        (typeof value === "string" && Buffer.byteLength(value) <= MAX_SECRET_BYTES)
                      )
                    )
                      throw unavailable();
                    check();
                    return value;
                  }
                  if (writes) await backend.set(key, String(args.value), boundary);
                  else await backend.delete(key, boundary);
                  if (!began) throw unavailable();
                  // Loss of authority during a started mutation can leave an effect; never replay or claim success.
                  check();
                  if (!writes)
                    this.#db.prepare("DELETE FROM plugin_protected_keys WHERE key=?").run(key);
                  return null;
                } catch (error) {
                  if (!reads && began) throw unknown();
                  if (error instanceof PluginRpcError && error.code === "PERMISSION_DENIED")
                    throw denied();
                  throw unavailable(); // Backend errors can contain the raw credential; never return/log them.
                }
              });
            },
          },
        ];
      }),
    );
  }

  /** Host calls this after closing chat admission. Owner-scoped values and protected entries are removed across all plugins. */
  deleteChat(ownerChatId: string): Promise<void> {
    if (!ownerChatId) return Promise.reject(new PluginRpcError("INVALID_ARGUMENT"));
    this.#db.prepare("INSERT OR IGNORE INTO plugin_deleted_chats VALUES (?)").run(ownerChatId);
    this.#db.prepare("DELETE FROM plugin_private_values WHERE chat=?").run(ownerChatId);
    return this.#purgeSecrets("chat=?", [ownerChatId]);
  }
  /** Remove/Delete (or explicit retained-data deletion) only. Keep, rollback and revocation leave the namespace intact. */
  deleteLineage(plugin: string, principal: string): Promise<void> {
    if (!plugin || !principal) return Promise.reject(new PluginRpcError("INVALID_ARGUMENT"));
    this.#db
      .prepare("INSERT OR IGNORE INTO plugin_deleted_lineages VALUES (?, ?)")
      .run(plugin, principal);
    this.#db
      .prepare("DELETE FROM plugin_private_values WHERE plugin=? AND principal=?")
      .run(plugin, principal);
    return this.#purgeSecrets("plugin=? AND principal=?", [plugin, principal]);
  }
  #purgeSecrets(where: "chat=?" | "plugin=? AND principal=?", fields: string[]): Promise<void> {
    return this.#serial(async () => {
      const keys = this.#db
        .prepare(`SELECT key FROM plugin_protected_keys WHERE ${where}`)
        .all(...fields);
      if (!keys.length) return;
      const backend = this.#secrets;
      if (!backend) throw unavailable();
      for (const { key } of keys) {
        try {
          let began = false;
          await backend.delete(String(key), () => {
            began = true;
          });
          if (!began) throw unavailable();
        } catch {
          throw unavailable();
        }
        this.#db.prepare("DELETE FROM plugin_protected_keys WHERE key=?").run(String(key));
      }
    });
  }
}
