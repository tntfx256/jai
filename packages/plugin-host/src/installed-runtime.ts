import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DeveloperLog, PluginOutput } from "./developer-log.ts";
import type { PluginFailure } from "./plugin-failure.ts";
import type {
  InstalledLedger,
  InstalledState,
  InstallJournal,
  DurableSettings,
  SettingsChange,
  PluginLineage,
} from "@jai/plugin-store/ledger";
import {
  InstallerLifecycle,
  affectedLineages,
  type InstallerHost,
  type InstallerFaultPoint,
  type ReviewReadinessCheck,
  type InstallPlan,
  type PluginMigrationRequest,
} from "@jai/plugin-store/lifecycle";
import type { AdmissionOptions } from "@jai/plugin-store/manifest";
import {
  approvalDigest,
  prepareManualSetting,
  preparePendingRollbackReconciliation,
  prepareRevocationReconciliation,
  prepareRollback,
  prepareSuccessfulTurn,
} from "@jai/plugin-store/planner";
import { assertKnownArtifact, assertLocalArtifact } from "@jai/plugin-store/trust";
import { settingAccepts } from "@jai/plugin-api/settings";
import { InstallSettings } from "./install-settings.ts";
import { runPluginMigration } from "./migration.ts";
import {
  type InstalledBinding,
  type PluginPolicy,
  type PluginStatus,
  PluginSupervisor,
} from "./supervisor.ts";
import type { PluginLauncher } from "./node-launcher.ts";

export interface InstalledRuntimeOptions {
  ledger: InstalledLedger;
  settings: InstallSettings;
  launcher: PluginLauncher;
  now?: () => number;
  installerFault?: InstallerFaultPoint;
  admission: AdmissionOptions;
  policy: Omit<PluginPolicy, "current"> & { current?(binding: InstalledBinding): boolean };
  /** Why an installed plugin may not run at all, whatever its approval says. Asked before it starts and before each call. */
  refusal?(lineage: PluginLineage): PluginFailure | null;
  environment(directory: string): InstalledBinding["environment"];
  /** Keeps what plugins print, except those from the Marketplace. Without it nothing is kept. */
  developerLog?: DeveloperLog;
  /** Holds Core sends, wakes and scheduled runs until the installed state has been published. */
  holdAdmission(held: boolean): void;
  /** Called once with a coherent ready registry. Consumers do not see a partially installed pack. */
  publish(
    state: InstalledState,
    settings: DurableSettings,
    ready: readonly InstalledBinding[],
  ): void | Promise<void>;
  /** Affected capabilities and pending approvals are withdrawn before closing the old generation. */
  withdraw(bindings: readonly InstalledBinding[]): void | Promise<void>;
  /** Durable source approvals are withdrawn even when no process is live. Must complete synchronously. */
  revokeGrants?(affected: readonly { lineage: string; sha256: string }[]): void;
  deleteLineageData?(lineage: { lineage: string; id: string }): Promise<void>;
  authorizeJournal(journal: InstallJournal): void | Promise<void>;
  onUnavailable(pluginId: string, status: PluginStatus): void;
}

/** Connects the durable installer, Core admission barrier, and verified process supervisor. */
export class InstalledRuntime implements InstallerHost {
  readonly #options: InstalledRuntimeOptions;
  readonly #lifecycle: InstallerLifecycle;
  readonly supervisor: PluginSupervisor;
  readonly #active = new Map<string, InstalledBinding>();
  readonly #unavailable = new Set<string>();
  readonly #refusals = new Map<string, PluginFailure>();
  #held = true;
  #tail: Promise<unknown> = Promise.resolve();
  #connectionActivity: "review" | "mutation" | undefined;

  constructor(options: InstalledRuntimeOptions) {
    this.#options = options;
    options.holdAdmission(true);
    this.supervisor = new PluginSupervisor(options.launcher, {
      ...options.policy,
      current: (binding) => this.#current(binding) && (options.policy.current?.(binding) ?? true),
    });
    this.#lifecycle = new InstallerLifecycle(
      options.ledger,
      this,
      options.admission,
      async (journal) => {
        await options.authorizeJournal(journal);
      },
      options.installerFault,
      options.now,
    );
  }
  initialize(): Promise<void> {
    return this.#serial(async () => {
      await this.#lifecycle.initialize();
      await this.#lifecycle.recover();
      const state = () => ({
        installed: this.#options.ledger.read(),
        trust: this.#options.ledger.trust(),
        settings: this.#options.settings.snapshot(),
      });
      const withdrawn = prepareRevocationReconciliation(state());
      if (withdrawn) await this.#lifecycle.execute(withdrawn, approvalDigest(withdrawn));
      const plan = preparePendingRollbackReconciliation(state());
      if (plan) await this.#lifecycle.execute(plan, approvalDigest(plan));
    });
  }
  async apply(
    plan: InstallPlan,
    approvedDigest: string,
    reviewReadiness?: ReviewReadinessCheck,
  ): Promise<void> {
    if (approvalDigest(plan) !== approvedDigest)
      throw new Error("Installation approval no longer matches this plan");
    const execute = () =>
      this.#serial(() => this.#lifecycle.execute(plan, approvedDigest, reviewReadiness));
    await (reviewReadiness ? this.withProviderReview(execute) : execute());
  }
  /** Retire predecessor files only after a qualifying completed Core turn used this exact binding. */
  confirmSuccessfulTurn(lineage: string, hash: string): Promise<void> {
    return this.#serial(async () => {
      const installed = this.#options.ledger.read();
      if (
        !installed.rollback?.waiting.includes(lineage) ||
        !installed.lineages.some(
          (item) => item.lineage === lineage && item.current?.sha256 === hash,
        )
      )
        return;
      const plan = prepareSuccessfulTurn(
        {
          installed,
          trust: this.#options.ledger.trust(),
          settings: this.#options.settings.snapshot(),
        },
        lineage,
        hash,
      );
      await this.#lifecycle.execute(plan, approvalDigest(plan));
    });
  }
  async holdAdmission(): Promise<void> {
    this.#held = true;
    this.#options.holdAdmission(true);
    // Both normal installation and journal recovery cross this barrier before activation.
    // A journal can describe an affected artifact that has never produced a live binding.
    const journal = this.#options.ledger.journal();
    if (journal) {
      const affected = new Set(affectedLineages(journal));
      const artifacts = [...journal.old.lineages, ...journal.next.lineages].flatMap((item) =>
        affected.has(item.lineage) && item.current
          ? [{ lineage: item.lineage, sha256: item.current.sha256 }]
          : [],
      );
      this.#options.revokeGrants?.(artifacts);
    }
  }
  async releaseAdmission(): Promise<void> {
    if (this.#options.ledger.journal()) throw new Error("Installation recovery is pending");
    await this.#activateInstalled();
    await this.#options.publish(
      this.#options.ledger.read(),
      this.#options.settings.snapshot(),
      [...this.#active.values()].filter(
        (binding) => this.supervisor.status(binding.id) === "ready",
      ),
    );
    this.#held = false;
    this.#options.holdAdmission(false);
  }
  /** An adapter admission failure retires only that verified process, while the coherent registry stays usable. */
  async markUnavailable(
    binding: InstalledBinding,
    reason: PluginFailure = "not-accepted",
  ): Promise<void> {
    if (!this.#held || this.#active.get(binding.principal) !== binding)
      throw new Error("Unavailable binding does not match held admission");
    await this.#options.withdraw([binding]);
    // What the process itself did wrong while JAI prepared it says more than the refusal that followed.
    const recorded = this.supervisor.failure(binding.id);
    await this.supervisor.stop(binding.id, 0);
    this.#active.delete(binding.principal);
    this.#unavailable.add(binding.principal);
    // An earlier failed call is older news than this refusal.
    this.#refusals.set(
      binding.principal,
      recorded && recorded !== "call-failed" ? recorded : reason,
    );
    this.#options.onUnavailable(binding.id, "unavailable");
  }
  status(lineage: { lineage: string; id: string; desired: "on" | "off" }): PluginStatus {
    if (lineage.desired === "off") return "off";
    if (this.#unavailable.has(lineage.lineage)) return "unavailable";
    return this.supervisor.status(lineage.id);
  }
  /** The recorded reason for a plugin that is turned on and not working, or null. Kept until the app closes. */
  failure(lineage: { lineage: string; id: string; desired: "on" | "off" }): PluginFailure | null {
    const status = this.status(lineage);
    if (status === "off" || status === "revoked") return null;
    return (
      this.#refusals.get(lineage.lineage) ??
      this.supervisor.failure(lineage.id) ??
      (status === "unavailable" ? "start-failed" : null)
    );
  }
  async deleteLineageData(lineage: { lineage: string; id: string }): Promise<void> {
    if (!this.#options.deleteLineageData || !this.#held)
      throw new Error("Plugin data deletion is unavailable");
    await this.#options.deleteLineageData(lineage);
  }
  async migrateData(request: PluginMigrationRequest): Promise<void> {
    const next = this.#options.ledger
      .journal()
      ?.next.lineages.find((item) => item.lineage === request.lineage);
    await runPluginMigration(this.#options.launcher, request, next && this.#output(next));
  }
  /** A plugin from the Marketplace gets none: its user is not its developer, and what it prints can hold secrets. */
  #output({ lineage, current }: PluginLineage): PluginOutput | undefined {
    const log = this.#options.developerLog;
    if (!log || !current || current.source === "marketplace") return undefined;
    return (line) => log.add(lineage, line);
  }
  rollbackStatus(): { available: boolean; reason: string | null } {
    const installed = this.#options.ledger.read();
    if (!installed.rollback?.waiting.length) return { available: false, reason: null };
    if (this.#options.ledger.journal())
      return { available: false, reason: "Finish recovering the current change first." };
    try {
      prepareRollback({
        installed,
        trust: this.#options.ledger.trust(),
        settings: this.#options.settings.snapshot(),
      });
      return { available: true, reason: null };
    } catch {
      return {
        available: false,
        reason:
          "A later edit or withdrawal prevents rollback. Finish a successful turn or turn off pending plugins.",
      };
    }
  }
  async validateRollbackMigrations(plan: InstallPlan): Promise<void> {
    await this.#lifecycle.validateRollbackMigrations(plan);
  }

  settingsSnapshot(): DurableSettings {
    return this.#options.settings.snapshot();
  }
  async settings() {
    return this.settingsSnapshot();
  }
  async applySettings(
    operation: string,
    expectedRevision: string,
    changes: readonly SettingsChange[],
  ) {
    return this.#options.settings.apply(operation, expectedRevision, changes);
  }
  async settingsCommit(operation: string) {
    return this.#options.settings.receipt(operation);
  }
  async revertSettings(operation: string, expectedRevision: string, old: DurableSettings) {
    return this.#options.settings.revert(operation, expectedRevision, old);
  }
  async runEffect(_operation: string, effect: string): Promise<void> {
    // This host publishes settings and registry together in releaseAdmission. There are no independent settings side effects.
    throw new Error(`Unknown installer effect: ${effect}`);
  }
  async publish(_operation: string, installed: InstalledState): Promise<void> {
    if (this.#options.ledger.read().revision !== installed.revision)
      throw new Error("Published installed revision changed");
  }
  async deactivate(_operation: string, lineages: readonly string[]): Promise<void> {
    const affected = lineages.flatMap((lineage) => {
      const binding = this.#active.get(lineage);
      return binding ? [binding] : [];
    });
    await this.#options.withdraw(affected);
    await Promise.all(
      affected.map(async (binding) => {
        await this.supervisor.stop(binding.id);
        this.#active.delete(binding.principal);
      }),
    );
  }
  /** A caller invokes this while holding the barrier immediately after accepting revocations. */
  async reconcileTrust(): Promise<void> {
    if (!this.#held) throw new Error("Revocation reconciliation requires held admission");
    const invalid = this.#options.ledger
      .read()
      .lineages.flatMap((lineage) =>
        lineage.current && !this.#authorized(lineage)
          ? [{ lineage: lineage.lineage, sha256: lineage.current.sha256 }]
          : [],
      );
    this.#options.revokeGrants?.(invalid);
    const revoked = [...this.#active.values()].filter((binding) => !this.#current(binding));
    // Close admission and abort before any await or external cleanup.
    const stops = revoked.map((binding) => this.supervisor.revoke(binding.id));
    await this.#options.withdraw(revoked);
    await Promise.all(stops);
    for (const binding of revoked) this.#active.delete(binding.principal);
  }
  /** Manual settings use the same revision and subsequent coherent registry publication as pack settings. */
  changeSetting(expectedRevision: string, change: SettingsChange): Promise<DurableSettings> {
    return this.#serial(async () => {
      if (this.#held || this.#options.ledger.journal()) throw new Error("Plugins are updating");
      this.#validateSetting(change);
      const settings = this.#options.settings.snapshot();
      if (settings.revision !== expectedRevision) throw new Error("Plugin settings changed");
      const plan = prepareManualSetting(
        { installed: this.#options.ledger.read(), trust: this.#options.ledger.trust(), settings },
        change,
      );
      await this.#lifecycle.execute(plan, approvalDigest(plan));
      return this.#options.settings.snapshot();
    });
  }
  /** Hold the connection snapshot stable through provider review and approval. */
  withProviderReview<T>(operation: () => Promise<T>): Promise<T> {
    return this.#withConnectionActivity("review", operation);
  }
  /** Never queue interactive sign-in ahead of trust reconciliation or plugin revocation. */
  withConnectionMutation<T>(operation: () => Promise<T>): Promise<T> {
    return this.#withConnectionActivity("mutation", operation);
  }
  async #withConnectionActivity<T>(
    kind: "review" | "mutation",
    operation: () => Promise<T>,
  ): Promise<T> {
    if (this.#connectionActivity)
      throw new Error(
        "Model connections or installation review are busy. Try again when finished.",
      );
    this.#connectionActivity = kind;
    try {
      return await operation();
    } finally {
      this.#connectionActivity = undefined;
    }
  }
  underAdmissionBarrier<T>(operation: () => Promise<T>): Promise<T> {
    return this.#serial(async () => {
      await this.holdAdmission();
      try {
        return await operation();
      } finally {
        if (!this.#options.ledger.journal()) await this.releaseAdmission();
      }
    });
  }
  close(): Promise<void> {
    return this.#serial(async () => {
      await this.holdAdmission();
      await this.supervisor.close();
      this.#active.clear();
      this.#options.ledger.close();
    });
  }
  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.catch(() => {}).then(operation);
    this.#tail = result;
    return result;
  }

  #validateSetting(change: SettingsChange) {
    const lineages = this.#options.ledger.read().lineages;
    const [prefix, name, suffix] = change.key.split(":");
    if (change.after === null) return;
    if (prefix === "choice" && typeof change.after === "string") {
      const [principal, tag] = change.after.split(":");
      const lineage = lineages.find((item) => item.lineage === principal && item.desired === "on");
      if (
        lineage?.current &&
        lineage.approvalHash === lineage.current.sha256 &&
        lineage.current.manifest.choices.some(
          (choice) =>
            choice.kind === name && choice.tag === tag && (name !== "tool" || tag === suffix),
        )
      )
        return;
    }
    if (prefix === "plugin") {
      const lineage = lineages.find((item) => item.lineage === name);
      const declaration = lineage?.current?.manifest.settings.find(
        (setting) => setting.id === suffix,
      );
      if (declaration && settingAccepts(declaration, change.after)) return;
    }
    throw new Error("Setting is not declared by an installed plugin");
  }

  bindingFor(lineage: string): InstalledBinding | undefined {
    const binding = this.#active.get(lineage);
    return binding && this.isApproved(binding) && this.supervisor.status(binding.id) === "ready"
      ? binding
      : undefined;
  }
  /** Host adapters may recheck the exact current approval before native effects. */
  isApproved(binding: InstalledBinding): boolean {
    return this.#current(binding) && (this.#options.policy.current?.(binding) ?? true);
  }
  #current(binding: InstalledBinding): boolean {
    const lineage = this.#options.ledger
      .read()
      .lineages.find((item) => item.lineage === binding.principal);
    const version = lineage?.current;
    if (
      !lineage ||
      !version ||
      lineage.id !== binding.id ||
      version.version !== binding.version ||
      version.sha256 !== binding.sha256
    )
      return false;
    return this.#authorized(lineage);
  }
  #authorized(lineage: PluginLineage): boolean {
    const version = lineage.current;
    if (
      !version ||
      lineage.approvalHash !== version.sha256 ||
      lineage.desired !== "on" ||
      !["active", "inactive"].includes(lineage.status) ||
      this.#options.refusal?.(lineage)
    )
      return false;
    try {
      const trust = this.#options.ledger.trust();
      if (version.source === "marketplace") {
        if (!version.entry) return false;
        assertKnownArtifact(trust, version.entry);
      } else assertLocalArtifact(trust, lineage.id, version.version, version.sha256);
      return true;
    } catch {
      return false;
    }
  }
  async #activateInstalled(): Promise<void> {
    await this.reconcileTrust();
    this.#options.developerLog?.keep(
      new Set(
        this.#options.ledger
          .read()
          .lineages.filter(({ current }) => current && current.source !== "marketplace")
          .map(({ lineage }) => lineage),
      ),
    );
    for (const lineage of this.#options.ledger.read().lineages) {
      if (
        !lineage.current ||
        lineage.desired !== "on" ||
        !["active", "inactive"].includes(lineage.status) ||
        this.#active.has(lineage.lineage)
      )
        continue;
      try {
        this.#unavailable.delete(lineage.lineage);
        this.#refusals.delete(lineage.lineage);
        const refusal = this.#options.refusal?.(lineage);
        if (refusal) this.#refusals.set(lineage.lineage, refusal);
        const verified = await this.#lifecycle.verifyForActivation(lineage.lineage);
        const data = join(this.#options.ledger.profile, "plugins-data");
        mkdirSync(data, { recursive: true, mode: 0o700 });
        const parent = lstatSync(data);
        if (!parent.isDirectory() || parent.isSymbolicLink() || parent.mode & 0o077)
          throw new Error("Unsafe plugin data root");
        const cwd = join(data, lineage.lineage);
        mkdirSync(cwd, { recursive: true, mode: 0o700 });
        const state = lstatSync(cwd);
        if (!state.isDirectory() || state.isSymbolicLink() || state.mode & 0o077)
          throw new Error("Unsafe plugin data directory");
        const binding: InstalledBinding = {
          id: lineage.id,
          version: verified.manifest.version,
          principal: lineage.lineage,
          sha256: verified.sha256,
          entry: join(verified.path, verified.manifest.entry),
          cwd,
          environment: this.#options.environment(cwd),
          output: this.#output(lineage),
        };
        binding.output?.(`— Starting ${binding.version} —`);
        await this.supervisor.activate(binding);
        this.#active.set(lineage.lineage, binding);
      } catch {
        const status = this.supervisor.status(lineage.id);
        if (status !== "quarantined") this.#unavailable.add(lineage.lineage);
        this.#options.onUnavailable(lineage.id, status === "quarantined" ? status : "unavailable");
      }
    }
  }
}
