import { randomUUID } from "node:crypto";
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
  /** The turn answers a message the person sent in this chat. Sending it is their permission for the model requests it needs. */
  userTurn?: boolean;
  /** These identifiers originate only in trusted Core call scopes. */
  callId?: string;
  turnId?: string;
  invocationId?: string;
  activationGeneration?: number;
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
  artifactHash: string | null;
  callId: string | null;
  lifecycleEpoch: string | null;
  policyEpoch: string | null;
  activationGeneration: number | null;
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

/** A Planner-specific override wins; otherwise evaluation uses the active host mode. */
export function resolveOperationDecision(
  declaration: OperationDeclaration | undefined,
  mode: PermissionMode,
  planner: boolean,
): { decision: PermissionDecision; override: PermissionMode | "planner" | null } {
  const override =
    planner && declaration?.overrides.planner !== undefined
      ? "planner"
      : declaration?.overrides[mode] !== undefined
        ? mode
        : null;
  const decision = (override && declaration?.overrides[override]) || declaration?.default || "deny";
  return { decision, override };
}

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
  "nativeModel.discover",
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
  #skillsGeneration = 0;
  readonly #session = randomUUID();
  readonly #chatGenerations = new Map<string, string>();
  readonly #lineageGenerations = new Map<string, string>();
  readonly #skillSaves = new Map<
    string,
    { chatId: string; binding: OperationBinding; mode: PermissionMode }
  >();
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
      if (version !== 0 && version !== 1 && version !== 2)
        throw new Error("Unsupported permissions database");
      this.#db.exec(`PRAGMA synchronous=FULL;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS modes(chat TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('ask','auto','bypass')));
        CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, chat TEXT, lineage TEXT NOT NULL,
          pluginId TEXT NOT NULL, operation TEXT NOT NULL, mode TEXT NOT NULL, decision TEXT NOT NULL,
          override TEXT, outcome TEXT NOT NULL, reason TEXT NOT NULL);
        UPDATE audit SET outcome='failed',reason='Interrupted' WHERE outcome IN ('pending','allowed');
        DROP TABLE IF EXISTS skill_save`);
      if (version < 2)
        this.#db.exec(`
        ALTER TABLE audit ADD COLUMN artifactHash TEXT;
        ALTER TABLE audit ADD COLUMN callId TEXT;
        ALTER TABLE audit ADD COLUMN turnId TEXT;
        ALTER TABLE audit ADD COLUMN invocationId TEXT;
        ALTER TABLE audit ADD COLUMN lifecycleEpoch TEXT;
        ALTER TABLE audit ADD COLUMN policyEpoch TEXT;
        ALTER TABLE audit ADD COLUMN activationGeneration INTEGER;
        PRAGMA user_version=2`);
      this.#db.exec("COMMIT");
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
    this.invalidateSkillSaves();
    this.#db
      .prepare(
        "INSERT INTO modes(chat,mode) VALUES (?,?) ON CONFLICT(chat) DO UPDATE SET mode=excluded.mode",
      )
      .run(chatId ?? "", mode);
  }
  deleteChat(chatId: string) {
    if (!chatId || this.#closed) return;
    this.#chatGenerations.delete(chatId);
    this.#db.prepare("DELETE FROM modes WHERE chat=?").run(chatId);
    this.#db.prepare("DELETE FROM audit WHERE chat=?").run(chatId);
    for (const [id, ticket] of this.#skillSaves)
      if (ticket.chatId === chatId) this.#skillSaves.delete(id);
  }
  /** A withdrawn generation cannot authorize a pending Save, even when the same hash returns. */
  invalidateLineage(lineage: string) {
    if (this.#closed) return;
    this.#lineageGenerations.delete(lineage);
    for (const [id, ticket] of this.#skillSaves)
      if (ticket.binding.principal === lineage) this.#skillSaves.delete(id);
  }
  /** A changed Skills choice requires a fresh proposal, even if the old choice is later restored. */
  invalidateSkillSaves() {
    if (this.#closed) return;
    this.#skillsGeneration++;
    this.#skillSaves.clear();
  }
  #generationFor(generations: Map<string, string>, key: string) {
    const current = generations.get(key);
    if (current) return current;
    const next = randomUUID();
    generations.set(key, next);
    return next;
  }
  activity(): PermissionActivity[] {
    return this.#db
      .prepare(
        "SELECT id,time,lineage,pluginId,operation,artifactHash,callId,lifecycleEpoch,policyEpoch,activationGeneration,mode,decision,override,outcome,reason FROM audit ORDER BY id DESC LIMIT ?",
      )
      .all(maxActivity) as unknown as PermissionActivity[];
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#skillSaves.clear();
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
    const chatGeneration =
      context.chatId === null
        ? undefined
        : this.#generationFor(this.#chatGenerations, context.chatId);
    const lineageGeneration = this.#generationFor(this.#lineageGenerations, binding.principal);
    const skillsGeneration = this.#skillsGeneration;
    const { decision, override } = resolveOperationDecision(declaration, mode, context.planner);
    const id = this.#db
      .prepare(
        "INSERT INTO audit(time,chat,lineage,pluginId,operation,mode,decision,override,outcome,reason,artifactHash,callId,turnId,invocationId,lifecycleEpoch,policyEpoch,activationGeneration) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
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
        binding.sha256,
        context.callId ?? randomUUID(),
        context.turnId ?? null,
        context.invocationId ?? null,
        lineageGeneration,
        `${this.#session}:${generation}`,
        context.activationGeneration ?? null,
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
        (context.chatId !== null && this.#chatGenerations.get(context.chatId) !== chatGeneration) ||
        this.#lineageGenerations.get(binding.principal) !== lineageGeneration ||
        (operation.startsWith("skill.") && this.#skillsGeneration !== skillsGeneration) ||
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
    const sent = decision === "ask" && operation === "provider.send" && context.userTurn === true;
    const approval = sent ? "Sent by the user" : "Approved once";
    if (decision === "ask" && !sent) {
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
      update("allowed", decision === "ask" ? approval : "Plugin declaration allowed");
    } catch (error) {
      update("denied", "Authority changed");
      throw error;
    }
    return {
      check,
      finish: (ok) =>
        update(
          ok ? "completed" : "failed",
          ok ? (decision === "ask" ? approval : "Allowed") : "Operation refused or interrupted",
        ),
      ...(operation === "skill.write" && context.chatId
        ? {
            rememberSkillSave: (proposalId: string) => {
              check();
              // Save cards outlive the proposing turn, but an approval must never survive a
              // lifecycle or process restart. Keep only host-owned one-shot in-memory tickets.
              this.#skillSaves.set(proposalId, {
                chatId: context.chatId!,
                binding: { ...binding },
                mode,
              });
              if (this.#skillSaves.size > maxActivity)
                this.#skillSaves.delete(this.#skillSaves.keys().next().value!);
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
    const ticket = this.#skillSaves.get(proposalId);
    if (!ticket || ticket.chatId !== chatId) return false;
    this.#skillSaves.delete(proposalId);
    if (!save) return false;
    try {
      const { binding, mode } = ticket;
      if (this.mode(chatId) !== mode || !current(binding)) return false;
      // Manifest lookup rechecks the exact current approved artifact and revocation.
      return this.#manifest(binding).operations.some((entry) => entry.id === "skill.write");
    } catch {
      return false;
    }
  }
}
