import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Authority, InstalledBinding, Service, ServiceInvocation } from "./supervisor.ts";
import { isAccountId } from "./plugin-accounts.ts";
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
  /** The plugin's own keys need only this: it is still the installed, approved one. */
  current(binding: InstalledBinding): boolean;
  /** For everything else. Use verified store hash/lineage plus current process/grant/turn state. The supervisor imposes its own generation fence. */
  allowed(binding: InstalledBinding, authority: Authority, permission: Permission): boolean;
  /** Look up actual host ownership; a plugin cannot choose either the chat or the owner. */
  ownsChat(chatId: string, ownerChatId: string): boolean;
  /** Whether this call is a sign-in the person started. Only that may bring a signed-out account's keys back. */
  signingIn?(binding: InstalledBinding, authority: Authority): boolean;
}
type Owner = Pick<InstalledBinding, "id" | "principal">;
interface Address {
  /** "plugin" when it is left out. */
  scope?: StorageScope;
  key: string;
  /** A key of one signed-in account. JAI deletes it when the person signs that account out. */
  account?: string;
}
type RecordValue = { [key: string]: Value };
function record(value: Value): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function address(value: Value, writes: boolean, secret: boolean): value is RecordValue & Address {
  if (
    !record(value) ||
    Object.keys(value).length !==
      (writes ? 2 : 1) +
        (Object.hasOwn(value, "scope") ? 1 : 0) +
        (Object.hasOwn(value, "account") ? 1 : 0) ||
    (Object.hasOwn(value, "account") &&
      (!secret || value.scope === "chat" || !isAccountId(value.account))) ||
    !Object.hasOwn(value, "key") ||
    (Object.hasOwn(value, "scope") && value.scope !== "plugin" && value.scope !== "chat") ||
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
/** Where an account's keys are kept, in the place of a chat's ID. The database never holds the ID itself, which can be an address. */
const accountScope = (account: string) =>
  `account:${createHash("sha256").update(account).digest("hex")}`;
const denied = () => new PluginRpcError("PERMISSION_DENIED");
const unavailable = () => new PluginRpcError("CAPABILITY_UNAVAILABLE");
const unknown = () => new PluginRpcError("OUTCOME_UNKNOWN");

/** Storage database belongs to this profile and is opened only by the host. Plugins get only the calls in `base()`. */
export class PluginStorage {
  readonly #db: DatabaseSync;
  readonly #policy: StoragePolicy;
  readonly #secrets?: PluginSecretStore;
  // Serializing protected-store operations also orders deletion and prevents concurrent set/delete bookkeeping races.
  #secretTail: Promise<unknown> = Promise.resolve();
  /** Keys whose move has not worked yet: the plugin's address, and the old one. */
  readonly #unmoved = new Map<string, string>();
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
      CREATE TABLE IF NOT EXISTS plugin_signed_out (plugin TEXT NOT NULL, principal TEXT NOT NULL, account TEXT NOT NULL, PRIMARY KEY(plugin, principal, account));
      CREATE TABLE IF NOT EXISTS plugin_moved_keys (key TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('replacing','settled')));
    `);
  }
  #check(
    binding: InstalledBinding,
    authority: Authority,
    permission: Permission,
    scope: StorageScope,
  ): string {
    if (!binding.id || !binding.principal || !binding.sha256) throw denied();
    if (scope === "plugin" && permission.startsWith("secrets.")) {
      if (!this.#policy.current(binding)) throw denied();
      this.#present(binding);
      return "";
    }
    if (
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
        .get(authority.chatId, authority.ownerChatId)
    )
      throw denied();
    this.#present(binding);
    return scope === "chat" ? authority.ownerChatId : "";
  }
  /** Nothing comes back after Delete Data. */
  #present({ id, principal }: Owner): void {
    if (
      this.#db
        .prepare("SELECT 1 FROM plugin_deleted_lineages WHERE plugin=? AND principal=?")
        .get(id, principal)
    )
      throw denied();
  }
  #scope(
    args: RecordValue & Address,
    binding: InstalledBinding,
    authority: Authority,
    permission: Permission,
    invocation: ServiceInvocation,
  ): string {
    invocation.check();
    const chat = this.#check(binding, authority, permission, args.scope ?? "plugin");
    if (args.account === undefined) return chat;
    const account = accountScope(args.account);
    if (permission === "secrets.set") this.#signedIn(binding, authority, account);
    return account;
  }
  /** A renewal that ends after the person signed the account out must not save its key. A new sign-in may. */
  #signedIn(binding: InstalledBinding, authority: Authority, account: string): void {
    const fields = [binding.id, binding.principal, account];
    if (
      !this.#db
        .prepare("SELECT 1 FROM plugin_signed_out WHERE plugin=? AND principal=? AND account=?")
        .get(...fields)
    )
      return;
    if (!this.#policy.signingIn?.(binding, authority)) throw denied();
    this.#db
      .prepare("DELETE FROM plugin_signed_out WHERE plugin=? AND principal=? AND account=?")
      .run(...fields);
  }
  #secureKey(binding: Owner, chat: string, key: string): string {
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
                this.#check(
                  binding,
                  authority,
                  permission,
                  (args as RecordValue & Address).scope ?? "plugin",
                );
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
              const operation = reads ? "get" : writes ? { set: String(args.value) } : "delete";
              return this.#secret(binding, args.key, operation, check);
            },
          },
        ];
      }),
    );
  }
  /** What every kind of plugin may call: its own keys. */
  base(): ReadonlyMap<string, Service> {
    return new Map([...this.services()].filter(([name]) => name.startsWith("secrets.")));
  }
  /** The same key the plugin reads, for the host: the person types it, and some host code uses it. `check` guards each step. */
  key(binding: InstalledBinding, name: string, check: () => void): Promise<string | null> {
    return this.#hostSecret(binding, name, "get", check);
  }
  async setKey(
    binding: InstalledBinding,
    name: string,
    value: string | null,
    check: () => void,
  ): Promise<void> {
    await this.#hostSecret(binding, name, value === null ? "delete" : { set: value }, check);
  }
  #hostSecret(
    binding: InstalledBinding,
    name: string,
    operation: "get" | "delete" | { set: string },
    check: () => void,
  ): Promise<string | null> {
    if (
      !KEY.test(name) ||
      (typeof operation === "object" && Buffer.byteLength(operation.set) > MAX_SECRET_BYTES)
    )
      return Promise.reject(new PluginRpcError("INVALID_ARGUMENT"));
    return this.#secret(binding, name, operation, () => {
      check();
      if (!this.#policy.current(binding)) throw denied();
      this.#present(binding);
      return "";
    });
  }
  /** `check` returns the chat the key belongs to, "" for none. It is asked again right before and after the store is used. */
  #secret(
    binding: InstalledBinding,
    name: string,
    operation: "get" | "delete" | { set: string },
    check: () => string,
  ): Promise<string | null> {
    return this.#serial(async () => {
      const chat = check();
      const backend = this.#secrets;
      if (!backend) throw unavailable();
      const key = this.#secureKey(binding, chat, name);
      const reads = operation === "get";
      // Register before sending a write to the secure backend. If the reply is interrupted, a later host purge can still find it.
      if (typeof operation === "object") this.#register(binding, chat, key);
      // What the person or the plugin writes now replaces a key that could not be moved, which must not come back.
      const old = reads ? undefined : this.#unmoved.get(key);
      let began = false;
      const boundary = () => {
        check();
        // A removal settles it before the store is used, so it can't come back. A new key does it only once it is saved.
        if (old && operation === "delete") this.#settle(old);
        else if (old) this.#replacing(old);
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
        if (typeof operation === "object") await backend.set(key, operation.set, boundary);
        else await backend.delete(key, boundary);
        if (!began) throw unavailable();
        if (old) {
          this.#settle(old);
          this.#unmoved.delete(key);
          await this.#dropOld(old).catch(() => {});
        }
        // Loss of authority during a started mutation can leave an effect; never replay or claim success.
        check();
        if (operation === "delete") this.#forget(key);
        return null;
      } catch (error) {
        if (!reads && began) throw unknown();
        if (error instanceof PluginRpcError && error.code === "PERMISSION_DENIED") throw denied();
        throw unavailable(); // Backend errors can contain the raw credential; never return/log them.
      }
    });
  }
  #register({ id, principal }: Owner, chat: string, key: string): void {
    this.#db
      .prepare("INSERT OR IGNORE INTO plugin_protected_keys VALUES (?, ?, ?, ?)")
      .run(id, principal, chat, key);
  }
  #forget(key: string): void {
    this.#db.prepare("DELETE FROM plugin_protected_keys WHERE key=?").run(key);
  }

  /**
   * Moves keys an older JAI kept at an address of its own to the plugin's: copied, read back, and only then deleted there. Every
   * other key operation waits for it. One that fails stays where it is, Delete Data still finds it, and the next start tries again.
   * `plugin_moved_keys` says what happened to an old address since:
   * - no row: nothing, so the key there is the one to use, whatever a stopped copy left at the plugin's address;
   * - replacing: a new key was being saved. It is the one to use if it is there, else the old one;
   * - settled: copied, replaced or removed. The old one only has to go.
   */
  moveKeys(keys: readonly { owner: Owner; name: string; from: string }[]): Promise<void> {
    for (const { owner, name, from } of keys)
      if (!this.#settled(from)) this.#unmoved.set(this.#secureKey(owner, "", name), from);
    return this.#serial(async () => {
      const backend = this.#secrets;
      if (!backend) return;
      const nothing = () => {};
      for (const { owner, name, from } of keys) {
        const to = this.#secureKey(owner, "", name);
        try {
          if (!this.#settled(from)) {
            this.#register(owner, "", from);
            const newer =
              this.#state(from) === "replacing" && (await backend.get(to, nothing)) !== null;
            const old = newer ? null : await backend.get(from, nothing);
            if (old !== null) {
              this.#register(owner, "", to);
              await backend.set(to, old, nothing);
              if ((await backend.get(to, nothing)) !== old) {
                await backend.delete(to, nothing);
                continue;
              }
            }
            this.#settle(from);
            this.#unmoved.delete(to);
          }
          await this.#dropOld(from);
        } catch {} // The error can hold the key.
      }
    });
  }
  #settled(from: string): boolean {
    return this.#state(from) === "settled";
  }
  #settle(from: string): void {
    this.#db.prepare("INSERT OR REPLACE INTO plugin_moved_keys VALUES (?, 'settled')").run(from);
  }
  /** Never undoes "settled". */
  #replacing(from: string): void {
    this.#db.prepare("INSERT OR IGNORE INTO plugin_moved_keys VALUES (?, 'replacing')").run(from);
  }
  #state(from: string): unknown {
    return this.#db.prepare("SELECT state FROM plugin_moved_keys WHERE key=?").get(from)?.state;
  }
  /** Deletes a settled old address, which stays registered until that worked. */
  async #dropOld(from: string): Promise<void> {
    if (!this.#db.prepare("SELECT 1 FROM plugin_protected_keys WHERE key=?").get(from)) return;
    await this.#secrets!.delete(from, () => {});
    this.#forget(from);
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
    this.#db
      .prepare("DELETE FROM plugin_signed_out WHERE plugin=? AND principal=?")
      .run(plugin, principal);
    return this.#purgeSecrets("plugin=? AND principal=?", [plugin, principal]);
  }
  /** The person signed this account out: its keys go, whatever the plugin did. */
  deleteAccount({ id, principal }: Owner, account: string): Promise<void> {
    const fields = [id, principal, accountScope(account)];
    // First, so a key that is being saved now is refused or is deleted with the others.
    this.#db.prepare("INSERT OR IGNORE INTO plugin_signed_out VALUES (?, ?, ?)").run(...fields);
    return this.#purgeSecrets("plugin=? AND principal=? AND chat=?", fields);
  }
  /** Whether the plugin keeps a key for any account. */
  hasAccount({ id, principal }: Owner): boolean {
    return Boolean(
      this.#db
        .prepare(
          "SELECT 1 FROM plugin_protected_keys WHERE plugin=? AND principal=? AND chat LIKE 'account:%'",
        )
        .get(id, principal),
    );
  }
  #purgeSecrets(
    where: "chat=?" | "plugin=? AND principal=?" | "plugin=? AND principal=? AND chat=?",
    fields: string[],
  ): Promise<void> {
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
