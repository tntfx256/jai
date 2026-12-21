import { chmodSync, closeSync, existsSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  JaiPluginManifest,
  OperationDeclaration,
  PermissionDecision,
} from "@jai/plugin-api/marketplace";
import type { InstalledBinding } from "./supervisor.ts";
type OperationBinding = Pick<InstalledBinding, "id" | "principal" | "sha256">;
import { PluginRpcError, type Value } from "./wire.ts";

export type PermissionMode = "ask" | "auto" | "bypass";
export interface PermissionContext {
  chatId: string | null;
  planner: boolean;
  present: boolean;
}
export interface OperationPrompt {
  pluginId: string;
  label: string;
  operation: string;
  effect: OperationDeclaration["effect"];
  context: PermissionContext;
  signal: AbortSignal;
}
export interface PermissionActivity {
  id: number;
  time: number;
  lineage: string;
  pluginId: string;
  operation: string;
  mode: PermissionMode;
  decision: PermissionDecision;
  override: PermissionMode | "planner" | null;
  outcome: "allowed" | "denied" | "pending" | "completed" | "failed";
  reason: string;
}
export interface OperationGrant {
  check(): void;
  finish(ok: boolean): void;
  rememberSkillSave?(proposalId: string): void;
}
const denied = () => new PluginRpcError("PERMISSION_DENIED");
const MODES = ["ask", "auto", "bypass"] as const;
const maxActivity = 2000;

const nativeOperations = new Set([
  "native.webKey",
  "native.webRequest",
  "native.browser",
  "native.browserPaths",
  "native.browserPicture",
  "native.fileAuthorize",
  "native.image",
  "native.shell",
  "nativeModel.describe",
  "nativeModel.start",
  "nativeModel.read",
  "nativeModel.write",
  "nativeModel.close",
  "nativeModel.permission",
  "chatgpt.list",
  "chatgpt.accounts",
  "chatgpt.token",
  "chatgpt.signIn",
  "chatgpt.use",
  "chatgpt.signOut",
  "secrets.get",
  "secrets.set",
  "secrets.delete",
  "instructions.read",
  "instructions.size",
  "instructions.subfolderFiles",
  "instructions.markdownUnder",
  "instructions.gitRoot",
]);
const tools: Record<string, string> = {
  web_search: "search",
  web_fetch: "read",
  read_file: "native.fileAuthorize",
  edit_file: "native.fileAuthorize",
  search_files: "native.fileAuthorize",
  view_image: "native.image",
  browser: "native.browser",
  browser_screenshot: "native.browser",
  bash: "native.shell",
};
const plannerReads = new Set([
  "planner.accounts",
  "planner.accountRead",
  "planner.defaults",
  "planner.reminders",
]);

/** Explicit semantic mapping. Typed slot protocols retain their own separate capability checks. */
export function operationForCall(
  method: string,
  args: Value,
  direction: "in" | "out",
): string | null {
  if (direction === "out") {
    if (method === "provider.send" || method === "provider.managed") return "provider.send";
    if (method === "tool.search") return "search";
    if (method === "tool.read") return "read";
    if (method === "tool.execute") {
      const name = args && typeof args === "object" && !Array.isArray(args) ? args.name : null;
      if (typeof name !== "string" || !Object.hasOwn(tools, name)) throw denied();
      return tools[name];
    }
    if (method === "planner.commit") return "planner.change";
    return null;
  }
  if (nativeOperations.has(method)) return method;
  if (plannerReads.has(method)) return "planner.read";
  if (method === "planner.approved") return "planner.change";
  if (/^(native\.|nativeModel\.|chatgpt\.|secrets\.|instructions\.|planner\.)/.test(method))
    throw denied();
  return null;
}

/** Local host-owned mode and bounded redacted audit; opening a plugin or pack cannot set it. */
export class OperationPermissions {
  readonly #db: DatabaseSync;
  readonly #manifest: (binding: OperationBinding) => JaiPluginManifest;
  readonly #prompt?: (request: OperationPrompt) => Promise<boolean>;
  #closed = false;
  #generation = 0;
  constructor(options: {
    profile: string;
    manifest(binding: OperationBinding): JaiPluginManifest;
    prompt?: (request: OperationPrompt) => Promise<boolean>;
  }) {
    this.#manifest = options.manifest;
    this.#prompt = options.prompt;
    const path = join(options.profile, "permissions.sqlite");
    if (!existsSync(path)) closeSync(openSync(path, "wx", 0o600));
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.mode & 0o077)
      throw new Error("Unsafe permissions database");
    this.#db = new DatabaseSync(path);
    try {
      const version = this.#db.prepare("PRAGMA user_version").get()?.user_version;
      if (version !== 0 && version !== 1) throw new Error("Unsupported permissions database");
      this.#db.exec(`PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS modes(chat TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('ask','auto','bypass')));
        CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, chat TEXT, lineage TEXT NOT NULL,
          pluginId TEXT NOT NULL, operation TEXT NOT NULL, mode TEXT NOT NULL, decision TEXT NOT NULL,
          override TEXT, outcome TEXT NOT NULL, reason TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS skill_save(proposal TEXT PRIMARY KEY, chat TEXT NOT NULL, plugin TEXT NOT NULL,
          lineage TEXT NOT NULL, hash TEXT NOT NULL, mode TEXT NOT NULL, audit INTEGER NOT NULL);
        PRAGMA user_version=1;
        UPDATE audit SET outcome='failed',reason='Interrupted' WHERE outcome IN ('pending','allowed')`);
      chmodSync(path, 0o600);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }
  mode(chatId: string | null): PermissionMode {
    const row =
      this.#db.prepare("SELECT mode FROM modes WHERE chat=?").get(chatId ?? "") ??
      this.#db.prepare("SELECT mode FROM modes WHERE chat=''").get();
    return (row?.mode as PermissionMode | undefined) ?? "ask";
  }
  /** Host policy API only. The production UI currently leaves the root at Ask. */
  setMode(mode: PermissionMode, chatId: string | null = null) {
    if (!MODES.includes(mode) || chatId === "") throw new Error("Invalid permission mode");
    this.#generation++;
    this.#db
      .prepare(
        "INSERT INTO modes(chat,mode) VALUES (?,?) ON CONFLICT(chat) DO UPDATE SET mode=excluded.mode",
      )
      .run(chatId ?? "", mode);
  }
  deleteChat(chatId: string) {
    if (!chatId || this.#closed) return;
    this.#db.prepare("DELETE FROM modes WHERE chat=?").run(chatId);
    this.#db.prepare("DELETE FROM audit WHERE chat=?").run(chatId);
    this.#db.prepare("DELETE FROM skill_save WHERE chat=?").run(chatId);
  }
  activity(): PermissionActivity[] {
    return this.#db
      .prepare(
        "SELECT id,time,lineage,pluginId,operation,mode,decision,override,outcome,reason FROM audit ORDER BY id DESC LIMIT ?",
      )
      .all(maxActivity) as unknown as PermissionActivity[];
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
  async authorize(
    binding: OperationBinding,
    operation: string,
    context: PermissionContext,
    signal: AbortSignal,
  ): Promise<OperationGrant> {
    signal.throwIfAborted();
    const manifest = this.#manifest(binding);
    const declaration = manifest.operations.find((entry) => entry.id === operation);
    const mode = this.mode(context.chatId);
    const generation = this.#generation;
    const override =
      context.planner && declaration?.overrides.planner !== undefined
        ? "planner"
        : declaration?.overrides[mode] !== undefined
          ? mode
          : null;
    const decision =
      (override && declaration?.overrides[override]) || declaration?.default || "deny";
    const id = this.#db
      .prepare(
        "INSERT INTO audit(time,chat,lineage,pluginId,operation,mode,decision,override,outcome,reason) VALUES(?,?,?,?,?,?,?,?,?,?)",
      )
      .run(
        Date.now(),
        context.chatId,
        binding.principal,
        binding.id,
        operation,
        mode,
        decision,
        override,
        "pending",
        "Evaluated",
      ).lastInsertRowid;
    this.#db
      .prepare(
        "DELETE FROM audit WHERE id IN (SELECT id FROM audit ORDER BY id DESC LIMIT -1 OFFSET ?)",
      )
      .run(maxActivity);
    const update = (outcome: PermissionActivity["outcome"], reason: string) => {
      if (!this.#closed)
        this.#db.prepare("UPDATE audit SET outcome=?,reason=? WHERE id=?").run(outcome, reason, id);
    };
    const check = () => {
      signal.throwIfAborted();
      if (
        this.#closed ||
        generation !== this.#generation ||
        this.mode(context.chatId) !== mode ||
        !declaration ||
        JSON.stringify(
          this.#manifest(binding).operations.find((entry) => entry.id === operation),
        ) !== JSON.stringify(declaration)
      )
        throw denied();
    };
    if (!declaration || decision === "deny") {
      update("denied", declaration ? "Plugin declaration denied" : "Undeclared operation");
      throw denied();
    }
    if (decision === "ask") {
      if (!context.present || !this.#prompt) {
        update("denied", "User approval unavailable");
        throw denied();
      }
      const promptSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
      let abort: (() => void) | undefined;
      try {
        const answer = await Promise.race([
          this.#prompt({
            pluginId: binding.id,
            label: manifest.label,
            operation,
            effect: declaration.effect,
            context,
            signal: promptSignal,
          }),
          new Promise<false>((resolve) => {
            abort = () => resolve(false);
            if (promptSignal.aborted) abort();
            else promptSignal.addEventListener("abort", abort, { once: true });
          }),
        ]);
        if (answer !== true || promptSignal.aborted) throw denied();
        check();
      } catch {
        update("denied", "Approval declined, expired or cancelled");
        throw denied();
      } finally {
        if (abort) promptSignal.removeEventListener("abort", abort);
      }
    }
    try {
      check();
      update("allowed", decision === "ask" ? "Approved once" : "Plugin declaration allowed");
    } catch (error) {
      update("denied", "Authority changed");
      throw error;
    }
    return {
      check,
      finish: (ok) =>
        update(
          ok ? "completed" : "failed",
          ok
            ? decision === "ask"
              ? "Approved once"
              : "Allowed"
            : "Operation refused or interrupted",
        ),
      ...(operation === "skill.write" && context.chatId
        ? {
            rememberSkillSave: (proposalId: string) => {
              check();
              this.#db
                .prepare("INSERT INTO skill_save VALUES(?,?,?,?,?,?,?)")
                .run(
                  proposalId,
                  context.chatId,
                  binding.id,
                  binding.principal,
                  binding.sha256,
                  mode,
                  id,
                );
              this.#db
                .prepare(
                  "DELETE FROM skill_save WHERE proposal IN (SELECT proposal FROM skill_save ORDER BY rowid DESC LIMIT -1 OFFSET ?)",
                )
                .run(maxActivity);
            },
          }
        : {}),
    };
  }
  /** The actual Save card is consumed only by the engine's trusted answer transaction. */
  takeSkillSave(
    proposalId: string,
    chatId: string,
    save: boolean,
    current: (binding: OperationBinding) => boolean,
  ): boolean {
    const row = this.#db
      .prepare("SELECT * FROM skill_save WHERE proposal=? AND chat=?")
      .get(proposalId, chatId);
    if (!row) return false;
    this.#db.prepare("DELETE FROM skill_save WHERE proposal=?").run(proposalId);
    if (!save) return false;
    try {
      const binding = {
        id: String(row.plugin),
        principal: String(row.lineage),
        sha256: String(row.hash),
      };
      if (this.mode(chatId) !== row.mode || !current(binding)) return false;
      // Manifest lookup rechecks the exact current approved artifact and revocation.
      return this.#manifest(binding).operations.some((entry) => entry.id === "skill.write");
    } catch {
      return false;
    }
  }
}
