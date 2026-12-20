import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import {
  ARCHIVE_LIMIT,
  buildPlugin,
  inspectPlugin,
  readPluginFolder,
  stagePlugin,
} from "./archive.ts";
import type { AdmissionOptions } from "./manifest.ts";
import {
  InstalledLedger,
  referencedVersions,
  retiredVersions,
  type DurableSettings,
  type InstalledState,
  type InstallJournal,
  type SettingsChange,
  type StagedVersion,
} from "./ledger.ts";
import { ManagedFiles } from "./managed-files.ts";
import { assertKnownArtifact, assertLocalArtifact, trustRevision } from "./trust.ts";
import { ed25519PublisherVerifier } from "./publisher.ts";
import { approvalDigest, assertManifestClaims } from "./planner.ts";
import { sameIdentity } from "./pack.ts";

export interface SettingsCommit {
  snapshot: DurableSettings;
  effects: string[];
  status: "applied" | "reverted";
}
/**
 * The host owns the settings database and admission barrier. Operation IDs must be durable and
 * retries must return the original result. Apply computes deferred effects; it never runs them.
 */
export interface InstallerHost {
  holdAdmission(): Promise<void>;
  releaseAdmission(): Promise<void>;
  settings(): Promise<DurableSettings>;
  applySettings(
    operation: string,
    expectedRevision: string,
    changes: readonly SettingsChange[],
  ): Promise<SettingsCommit>;
  settingsCommit(operation: string): Promise<SettingsCommit | null>;
  revertSettings(
    operation: string,
    expectedRevision: string,
    old: DurableSettings,
  ): Promise<SettingsCommit>;
  runEffect(operation: string, effect: string): Promise<void>;
  publish(operation: string, installed: InstalledState): Promise<void>;
  /** Close affected turns, processes and registrations before any version switch/removal. */
  deactivate(operation: string, lineages: readonly string[]): Promise<void>;
}

export interface InstallPlan {
  oldRevision: number;
  trustRevision: string;
  oldSettings: DurableSettings;
  next: InstalledState;
  settings: SettingsChange[];
  artifacts: { lineage: string; bytes: Uint8Array; sha256: string }[];
  retire: { lineage: string; sha256: string }[];
}

type AuthorizationCheck = (journal: InstallJournal) => Promise<void>;
type FaultPoint = (phase: string) => void;

/** Durable, serialized transaction coordinator. Policy and user consent are provided by the verified plan builder. */
export class InstallerLifecycle {
  private busy = false;
  private readonly files: ManagedFiles;
  private readonly ledger: InstalledLedger;
  private readonly host: InstallerHost;
  private readonly admission: AdmissionOptions;
  private readonly authorize: AuthorizationCheck;
  private readonly fault?: FaultPoint;
  private readonly now: () => number;

  constructor(
    ledger: InstalledLedger,
    host: InstallerHost,
    admission: AdmissionOptions,
    authorize: AuthorizationCheck,
    fault?: FaultPoint,
    now: () => number = Date.now,
  ) {
    this.ledger = ledger;
    this.host = host;
    this.admission = admission;
    this.authorize = authorize;
    this.fault = fault;
    this.now = now;
    this.files = new ManagedFiles(ledger.profile);
  }

  async initialize() {
    await this.files.initialize();
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (this.busy) throw new Error("Another installer operation is running");
    this.busy = true;
    try {
      return await operation();
    } finally {
      this.busy = false;
    }
  }

  private assertTrust(journal: InstallJournal) {
    if (trustRevision(this.ledger.trust()) !== journal.trustRevision)
      throw new Error("Trust changed since install preparation");
  }

  private async checkAuthorization(journal: InstallJournal) {
    const trust = this.ledger.trust();
    assertManifestClaims(journal.next);
    for (const lineage of journal.next.lineages) {
      const version = lineage.current;
      if (
        !version ||
        lineage.desired !== "on" ||
        ["revoked", "quarantined", "unavailable", "recovery"].includes(lineage.status)
      )
        continue;
      const prior = journal.old.lineages.find((old) => old.lineage === lineage.lineage);
      const changed =
        prior?.current?.sha256 !== version.sha256 || prior.approvalHash !== lineage.approvalHash;
      if (version.source === "marketplace") {
        if (
          !version.entry ||
          !version.publisherProof ||
          !lineage.identity ||
          !sameIdentity(lineage.identity, version.entry.identity) ||
          version.entry.id !== lineage.id ||
          version.entry.version !== version.version ||
          version.entry.sha256 !== version.sha256
        )
          throw new Error("Marketplace proof or lineage binding is missing from installed version");
        assertKnownArtifact(trust, version.entry, changed ? this.now() : undefined);
        await ed25519PublisherVerifier.verify(
          version.entry,
          Buffer.from(version.publisherProof, "base64"),
        );
      } else {
        assertLocalArtifact(trust, lineage.id, version.version, version.sha256);
      }
    }
    for (const pack of journal.next.packs) {
      if (pack.status === "withdrawn" || !pack.entry) continue;
      if (!pack.publisherProof) throw new Error("Marketplace pack proof missing");
      const changed =
        journal.old.packs.find((old) => old.key === pack.key)?.entry?.sha256 !== pack.entry.sha256;
      assertKnownArtifact(trust, pack.entry, changed ? this.now() : undefined);
      await ed25519PublisherVerifier.verify(pack.entry, Buffer.from(pack.publisherProof, "base64"));
    }
    await this.authorize(journal);
  }

  private async checkpoint(journal: InstallJournal, phase: InstallJournal["phase"]) {
    journal.phase = phase;
    this.ledger.writeJournal(journal);
    this.fault?.(phase);
  }

  async execute(plan: InstallPlan, approvedDigest: string): Promise<void> {
    return this.exclusive(async () => {
      if (plan.artifacts.some((artifact) => artifact.bytes.length > ARCHIVE_LIMIT))
        throw new Error("Artifact exceeds size limit");
      plan = structuredClone(plan);
      if (approvalDigest(plan) !== approvedDigest)
        throw new Error("Installation consent no longer matches plan");
      const old = this.ledger.read();
      if (
        old.revision !== plan.oldRevision ||
        plan.next.revision !== old.revision + 1 ||
        trustRevision(this.ledger.trust()) !== plan.trustRevision
      )
        throw new Error("Install plan no longer matches installed state");
      assertManifestClaims(plan.next);
      const oldReferences = referencedVersions(old);
      const retire = retiredVersions(old, plan.next);
      if (JSON.stringify(retire) !== JSON.stringify(plan.retire))
        throw new Error("Retirement does not match referenced versions");
      for (const [key, reference] of referencedVersions(plan.next)) {
        const prior = oldReferences.get(key);
        if (prior && JSON.stringify(prior.version) !== JSON.stringify(reference.version))
          throw new Error("Retained version metadata changed");
      }
      const staged: StagedVersion[] = [];
      // Snapshot mutable input bytes now. Both inspection and extraction use these exact bytes.
      const inputs = plan.artifacts.map(({ lineage, bytes, sha256 }) => ({
        lineage,
        bytes: Buffer.from(bytes),
        sha256,
      }));
      for (const [key] of referencedVersions(plan.next)) {
        if (
          !oldReferences.has(key) &&
          !inputs.some((input) => `${input.lineage}:${input.sha256}` === key)
        )
          throw new Error("New referenced version was not prepared from an artifact");
      }
      for (const input of inputs) {
        const inspected = await inspectPlugin(input.bytes, this.admission);
        if (!inspected.compatible || inspected.sha256 !== input.sha256)
          throw new Error("Prepared artifact is unavailable or its hash changed");
        const target = plan.next.lineages.find((lineage) => lineage.lineage === input.lineage);
        if (
          !target?.current ||
          target.current.sha256 !== inspected.sha256 ||
          target.current.manifest.id !== inspected.manifest.id ||
          target.current.version !== inspected.manifest.version ||
          JSON.stringify(target.current.manifest) !== JSON.stringify(inspected.manifest)
        )
          throw new Error("Prepared artifact does not match ledger install");
        const created = !oldReferences.has(`${input.lineage}:${input.sha256}`);
        if (created && (await this.files.hasVersion(input.lineage, input.sha256)))
          throw new Error("Unreferenced version blocks installation; preserve its files");
        if (JSON.stringify(target.current.inventory) !== JSON.stringify(inspected.inventory))
          throw new Error("Prepared inventory does not match ledger install");
        staged.push({
          lineage: input.lineage,
          sha256: input.sha256,
          manifest: inspected.manifest,
          inventory: inspected.inventory,
          incoming: "",
          created,
        });
      }
      const journal: InstallJournal = {
        id: randomUUID(),
        phase: "intent",
        trustRevision: plan.trustRevision,
        old,
        next: structuredClone(plan.next),
        oldSettings: structuredClone(plan.oldSettings),
        settings: structuredClone(plan.settings),
        staged,
        retire,
      };
      this.ledger.begin(journal);
      try {
        this.fault?.("intent");
        const opDir = await this.files.operation(journal.id);
        for (let i = 0; i < inputs.length; i++) {
          const stage = await stagePlugin(inputs[i].bytes, this.admission, opDir);
          staged[i].incoming = basename(stage.directory);
          this.ledger.writeJournal(journal);
          this.fault?.("member-staged");
        }
        await this.checkpoint(journal, "staged");
        await this.host.holdAdmission();
        await this.finishPrepared(journal);
        await this.host.releaseAdmission();
      } catch (error) {
        // Real process death bypasses this handler. Normal failures reconcile immediately.
        try {
          await this.recoverInternal();
        } catch (recoveryError) {
          throw new AggregateError(
            [error, recoveryError],
            "Install failed and recovery requires attention",
          );
        }
        throw error;
      }
    });
  }

  private async finishPrepared(journal: InstallJournal): Promise<void> {
    this.assertTrust(journal);
    await this.checkAuthorization(journal);
    const settings = await this.host.settings();
    if (settings.revision !== journal.oldSettings.revision)
      throw new Error("User settings changed since install preparation");
    for (const staged of journal.staged) {
      await this.files.finalize(journal.id, staged);
      this.fault?.("member-renamed");
    }
    await this.checkpoint(journal, "renamed");
    await this.verifyReferences(journal.next);
    await this.host.deactivate(journal.id, this.affected(journal));
    const commit = await this.host.applySettings(
      journal.id,
      journal.oldSettings.revision,
      journal.settings,
    );
    if (commit.status !== "applied") throw new Error("Host settings transaction is not applied");
    this.fault?.("host-settings");
    journal.committedSettings = commit.snapshot;
    journal.effects = commit.effects;
    await this.checkpoint(journal, "settings");
    // No async work between the final trust CAS and durable commit.
    this.assertTrust(journal);
    await this.checkAuthorization(journal);
    await this.verifyReferences(journal.next);
    this.assertTrust(journal);
    this.ledger.commit(journal);
    this.fault?.("committed");
    await this.finishCommitted(this.ledger.journal()!);
  }

  private affected(journal: InstallJournal): string[] {
    return [
      ...new Set(
        [...journal.old.lineages, ...journal.next.lineages]
          .filter((lineage) => {
            const previous = journal.old.lineages.find((old) => old.lineage === lineage.lineage);
            const next = journal.next.lineages.find((next) => next.lineage === lineage.lineage);
            return (
              previous?.current?.sha256 !== next?.current?.sha256 ||
              previous?.desired !== next?.desired ||
              previous?.status !== next?.status
            );
          })
          .map((lineage) => lineage.lineage),
      ),
    ];
  }

  private async verifyReferences(state: InstalledState) {
    for (const { lineage, version } of referencedVersions(state).values()) {
      await this.files.verify(this.files.version(lineage, version.sha256), version);
    }
  }
  private async finishCommitted(journal: InstallJournal): Promise<void> {
    if (
      this.ledger.read().revision !== journal.next.revision ||
      !journal.committedSettings ||
      (await this.host.settings()).revision !== journal.committedSettings.revision
    )
      throw new Error("Committed transaction settings or ledger changed");
    this.assertTrust(journal);
    await this.checkAuthorization(journal);
    await this.verifyReferences(journal.next);
    journal.completedEffects ??= [];
    for (const effect of journal.effects ?? []) {
      if (journal.completedEffects.includes(effect)) continue;
      await this.host.runEffect(journal.id, effect);
      this.fault?.("effect");
      journal.completedEffects.push(effect);
      this.ledger.writeJournal(journal);
    }
    await this.checkpoint(journal, "effects");
    for (const retired of journal.retire) {
      // Never delete a version still referenced in the committed ledger.
      if (referencedVersions(journal.next).has(`${retired.lineage}:${retired.sha256}`)) continue;
      await this.files.removeVersion(retired.lineage, retired.sha256);
      this.fault?.("retired");
    }
    await this.files.discardOperation(journal.id);
    this.assertTrust(journal);
    await this.checkAuthorization(journal);
    if (!journal.notified) {
      await this.host.publish(journal.id, journal.next);
      journal.notified = true;
      this.ledger.writeJournal(journal);
      this.fault?.("published");
    }
    this.ledger.clear(journal.id);
  }

  /** Caller activates only the verified managed copy while retaining its host lifecycle barrier. */
  async verifyForActivation(lineageId: string) {
    if (this.ledger.journal()) throw new Error("Recovery must complete before activation");
    const state = this.ledger.read();
    const lineage = state.lineages.find((item) => item.lineage === lineageId);
    const version = lineage?.current;
    if (
      !lineage ||
      !version ||
      lineage.desired !== "on" ||
      !["active", "inactive"].includes(lineage.status) ||
      lineage.approvalHash !== version.sha256
    )
      throw new Error("Plugin is not authorized for activation");
    const trust = this.ledger.trust();
    const revision = trustRevision(trust);
    if (version.source === "marketplace") {
      if (
        !version.entry ||
        !version.publisherProof ||
        !lineage.identity ||
        !sameIdentity(lineage.identity, version.entry.identity) ||
        version.entry.sha256 !== version.sha256 ||
        version.entry.id !== lineage.id ||
        version.entry.version !== version.version
      )
        throw new Error("Marketplace binding missing");
      assertKnownArtifact(trust, version.entry);
      await ed25519PublisherVerifier.verify(
        version.entry,
        Buffer.from(version.publisherProof, "base64"),
      );
    } else {
      assertLocalArtifact(trust, lineage.id, version.version, version.sha256);
    }
    if (version.source === "local-link") {
      if (!version.linkedSource) throw new Error("Linked folder missing");
      const bytes = await buildPlugin(await readPluginFolder(version.linkedSource), this.admission);
      const observed = await inspectPlugin(bytes, this.admission);
      if (observed.sha256 !== version.sha256)
        throw new Error("Linked plugin changed; new approval required");
    }
    const path = this.files.version(lineage.lineage, version.sha256);
    await this.files.verify(path, version);
    if (
      trustRevision(this.ledger.trust()) !== revision ||
      this.ledger.read().revision !== state.revision ||
      this.ledger.journal() !== null
    )
      throw new Error("Trust or installed revision changed during activation preparation");
    return {
      path,
      manifest: version.manifest,
      sha256: version.sha256,
      trustRevision: revision,
      installedRevision: state.revision,
      metadataStale:
        version.source === "marketplace" &&
        (!trust.revocations ||
          !trust.index ||
          !trust.delegationExpiresAt ||
          Date.parse(trust.delegationExpiresAt) <= this.now() ||
          Date.parse(trust.revocations.expiresAt) <= this.now() ||
          Date.parse(trust.index.expiresAt) <= this.now()),
    };
  }

  /** Recovery is idempotent and holds admission until a proven state is reconciled. */
  async recover(): Promise<void> {
    return this.exclusive(() => this.recoverInternal());
  }

  private async recoverInternal(): Promise<void> {
    await this.host.holdAdmission();
    const journal = this.ledger.journal();
    if (!journal) {
      await this.host.releaseAdmission();
      return;
    }
    try {
      if (journal.phase === "committed" || journal.phase === "effects") {
        await this.finishCommitted(journal);
      } else {
        // For a precommit crash, roll back only a proven applied batch and only files owned by this operation.
        const applied = await this.host.settingsCommit(journal.id);
        if (applied) {
          if ((await this.host.settings()).revision !== applied.snapshot.revision)
            throw new Error("Cannot restore settings over a later edit");
          if (applied.status === "applied") {
            const reverted = await this.host.revertSettings(
              journal.id,
              applied.snapshot.revision,
              journal.oldSettings,
            );
            if (reverted.status !== "reverted")
              throw new Error("Host could not prove settings restore");
          }
        } else if ((await this.host.settings()).revision !== journal.oldSettings.revision) {
          throw new Error("Cannot prove settings state during recovery");
        }
        if (this.ledger.read().revision !== journal.old.revision)
          throw new Error("Cannot prove prior installed state");
        for (const staged of journal.staged) {
          if (staged.created) await this.files.removeVersion(staged.lineage, staged.sha256);
        }
        await this.files.discardOperation(journal.id);
        this.ledger.clear(journal.id);
      }
      await this.host.releaseAdmission();
    } catch (error) {
      journal.recoveryError = error instanceof Error ? error.message : "Unknown recovery failure";
      if (this.ledger.journal()?.id === journal.id) this.ledger.writeJournal(journal);
      throw error;
    }
  }
}
