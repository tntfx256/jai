import { randomUUID, type KeyObject } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import type {
  CatalogEntry,
  JaiPluginManifest,
  SettingDeclaration,
  SettingValue,
  OfflineMarketplaceProof,
  PluginPack,
  PublisherIdentity,
} from "@jai/plugin-api/marketplace";
import { declaredNames, sourceNames } from "@jai/plugin-api/marketplace";
import type {
  InstalledLedger,
  InstalledPack,
  InstalledVersion,
  PluginLineage,
} from "@jai/plugin-store/ledger";
import { type InstallPlan, type ReviewReadinessCheck } from "@jai/plugin-store/lifecycle";
import type { AdmissionOptions } from "@jai/plugin-store/manifest";
import {
  approvalDigest,
  prepareDesiredState,
  prepareDataDeletion,
  prepareReapproval,
  prepareInstallation,
  prepareLocalFolder,
  preparePackRemoval,
  prepareRemoval,
  prepareRevocationReconciliation,
  prepareRollback,
  ReplacementRequired,
} from "@jai/plugin-store/planner";
import { MarketplaceRefresh } from "@jai/plugin-store/refresh";
import { downloadCatalogEntry } from "@jai/plugin-store/catalog-download";
import { acceptMarketplaceMetadata, verifyMarketplaceArtifact } from "@jai/plugin-store/verify";
import {
  assertNotRevoked,
  assertLocalArtifact,
  trustRevision,
  type TrustState,
} from "@jai/plugin-store/trust";
import { digest } from "@jai/plugin-store/json";
import { parsePack } from "@jai/plugin-store/pack";
import { reservedName, unservedReason } from "@jai/plugin-host/served-claims";
import {
  resolveOperationDecision,
  type PermissionActivity,
} from "@jai/plugin-host/operation-permissions";
import { savedSettings } from "@jai/plugin-host/plugin-settings";
import type { InstalledBinding } from "@jai/plugin-host/supervisor";
import type { DeveloperLog, DeveloperLogLine } from "@jai/plugin-host/developer-log";
import type { InstalledRuntime } from "@jai/plugin-host/installed-runtime";
import {
  readOfflineMarketplaceFiles,
  MAX_OFFLINE_BYTES,
  MAX_OFFLINE_MEMBERS,
  type OfflineBatch,
  type OfflineMember,
} from "./offline-marketplace-input.ts";

/** A route is connected only for the exact currently approved installed binding. */
export interface ConnectedProvider {
  lineage: string;
  hash: string;
  provider: string;
}
interface ProviderReadinessReview {
  before: ReadonlySet<string>;
  survivors: ReadonlySet<string>;
  connected: string[] | null;
}
export interface PluginMarketplaceOptions {
  ledger: InstalledLedger;
  runtime: InstalledRuntime;
  root: KeyObject;
  origin: URL;
  admission: AdmissionOptions;
  fetch: typeof fetch;
  now?: () => number;
  permissionActivity?: () => PermissionActivity[];
  /** Usable connections resolved by the trusted host to exact installed bindings. */
  connectedProviders?: () => Promise<readonly ConnectedProvider[]>;
  /** Whether a signed identity is the pinned official publisher: the label the renderer shows, and who may use a `jai/` name. */
  official?: OfficialCheck;
  /** Whether the person saved this key of an installed plugin. */
  hasKey?(binding: InstalledBinding, name: string): Promise<boolean>;
  /** Whether an installed plugin keeps keys for any account. */
  hasAccount?(binding: InstalledBinding): boolean;
  /** What local plugins printed since JAI started. */
  developerLog?: DeveloperLog;
  /** Only JAI run from source: contributors test their own unsigned builds of JAI's plugins. */
  unsignedJaiNames?: boolean;
}
export type OfficialCheck = (
  identity: PublisherIdentity,
  verifiedPredecessors?: readonly string[],
) => boolean;
/** A catalogue row is judged on its current key. Verified predecessor keys count only for installed copies. */
function officialEntry(
  official: OfficialCheck | undefined,
  entry: CatalogEntry,
  trust: TrustState,
  verifiedPredecessors: readonly string[] = [],
): boolean {
  // A revoked key counts for nothing, whether it signs this package or signed an earlier one. It also breaks the chain: whoever
  // holds it could have handed the package on, so only the keys after the last revoked one vouch for a successor.
  const stands = (keyId: string) => {
    try {
      assertNotRevoked(trust, { ...entry, identity: { ...entry.identity, keyId } });
      return true;
    } catch {
      return false;
    }
  };
  return (
    stands(entry.identity.keyId) &&
    official?.(
      entry.identity,
      verifiedPredecessors.slice(verifiedPredecessors.findLastIndex((keyId) => !stands(keyId)) + 1),
    ) === true
  );
}
/** A local copy stays unverified, even when its bytes are those of an official archive. */
export function officialVersion(
  official: OfficialCheck | undefined,
  version: InstalledVersion | null | undefined,
  trust: TrustState,
): boolean {
  return version?.source === "marketplace" && version.entry
    ? officialEntry(official, version.entry, trust, version.publisherAnchors)
    : false;
}
const MAX_ARCHIVE = 25 * 1024 * 1024;
const APPROVAL_MS = 5 * 60_000;
const MAX_BATCH_BYTES = 256 * 1024 * 1024;
const PREPARE_MS = 60_000;

/** Trusted main-process controller. Renderer requests identify catalog entries, never download URLs or executable paths. */
export class PluginMarketplace {
  readonly #options: PluginMarketplaceOptions;
  readonly #refresh: MarketplaceRefresh;
  readonly #now: () => number;
  #catalog: CatalogEntry[] = [];
  #catalogMetadata?: Omit<OfflineMarketplaceProof, "publisherProof">;
  #catalogTrustRevision?: string;
  #generation = 0;
  #settingTail: Promise<void> = Promise.resolve();
  #preparingRenderer: string | undefined;
  #preparation: AbortController | undefined;
  #pending?: {
    renderer: string;
    token: string;
    digest: string;
    plan: InstallPlan;
    timer: ReturnType<typeof setTimeout>;
    expiresAt: number;
    providerReadiness?: ProviderReadinessReview;
  };
  constructor(options: PluginMarketplaceOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#refresh = new MarketplaceRefresh(options.ledger, {
      origin: options.origin,
      root: options.root,
      fetch: options.fetch,
      now: this.#now,
      underAdmissionBarrier: (operation) => options.runtime.underAdmissionBarrier(operation),
      reconcileTrust: () => options.runtime.reconcileTrust(),
    });
  }
  async refresh(manual = false) {
    const result = await this.#refresh.refresh(manual);
    const metadata = result.index ? this.#refresh.currentProof() : null;
    const trust = this.#options.ledger.trust();
    if (metadata && result.index) {
      // A concurrently imported newer snapshot may have advanced the ledger after network refresh.
      try {
        const accepted = acceptMarketplaceMetadata(
          this.#options.root,
          trust,
          metadata,
          this.#now(),
        );
        if (trustRevision(accepted.state) === trustRevision(trust)) {
          this.#catalog = accepted.index.entries;
          this.#catalogMetadata = metadata;
          this.#catalogTrustRevision = trustRevision(trust);
        }
      } catch {
        /* Retain any still-current offline snapshot. */
      }
    }
    if (!this.catalogReady()) {
      this.#catalog = [];
      this.#catalogMetadata = undefined;
      this.#catalogTrustRevision = undefined;
    }
    const plan = prepareRevocationReconciliation(await this.#context());
    if (plan) await this.#options.runtime.apply(plan, approvalDigest(plan));
    const current = this.#options.ledger.trust();
    return {
      // The label goes on the returned copy. The signed catalogue itself is what installs are prepared from.
      catalog: this.#catalog.map((entry) => ({
        ...structuredClone(entry),
        official: this.#officialEntry(entry, current),
      })),
      updates: this.#updates(),
      indexError: result.indexError ?? null,
    };
  }
  catalogReady(): boolean {
    const trust = this.#options.ledger.trust();
    return Boolean(
      this.#catalogMetadata &&
      this.#catalogTrustRevision === trustRevision(trust) &&
      [trust.delegationExpiresAt, trust.index?.expiresAt, trust.revocations?.expiresAt].every(
        (value) => value && Date.parse(value) > this.#now(),
      ),
    );
  }
  known(kind: "plugin" | "pack", id: string): boolean {
    return this.#catalog.some((entry) => entry.kind === kind && entry.id === id);
  }
  #updates() {
    if (!this.catalogReady()) return [];
    const incompatible = this.#options.ledger.pollState().incompatible;
    const known =
      incompatible?.apiVersion === this.#options.admission.apiVersion
        ? new Set(incompatible.hashes)
        : new Set<string>();
    const trust = this.#options.ledger.trust();
    return this.#refresh
      .updatesFor(this.#catalog)
      .filter((update) => !known.has(update.entry.sha256))
      .map((update) => ({
        ...update,
        entry: { ...update.entry, official: this.#officialEntry(update.entry, trust) },
      }));
  }
  #officialEntry(entry: CatalogEntry, trust: TrustState, verifiedPredecessors?: readonly string[]) {
    return officialEntry(this.#options.official, entry, trust, verifiedPredecessors);
  }
  #officialVersion(version: InstalledVersion | null | undefined, trust: TrustState) {
    return officialVersion(this.#options.official, version, trust);
  }
  #officialPack(pack: InstalledPack, trust: TrustState): boolean {
    if (pack.pack.source !== "marketplace" || !pack.entry || pack.status === "withdrawn")
      return false;
    try {
      for (const member of pack.pack.members) assertNotRevoked(trust, member);
    } catch {
      return false;
    }
    return this.#officialEntry(pack.entry, trust, pack.publisherAnchors);
  }
  #prepareReviewed(
    context: Parameters<typeof prepareInstallation>[0],
    inputs: Parameters<typeof prepareInstallation>[1],
    pack?: Parameters<typeof prepareInstallation>[2],
    replacements: ReadonlySet<string> = new Set(),
  ) {
    return prepareReviewedInstallation(
      context,
      inputs,
      pack,
      replacements,
      (version) =>
        this.#options.unsignedJaiNames === true || this.#officialVersion(version, context.trust),
    );
  }
  #markIncompatible(sha256: string) {
    const poll = this.#options.ledger.pollState();
    const apiVersion = this.#options.admission.apiVersion;
    const hashes = poll.incompatible?.apiVersion === apiVersion ? poll.incompatible.hashes : [];
    poll.incompatible = { apiVersion, hashes: [...new Set([...hashes, sha256])].slice(-256) };
    this.#options.ledger.writePollState(poll);
  }
  listInstalled() {
    const state = this.#options.ledger.read();
    const settingValues = this.#options.runtime.settingsSnapshot().values;
    const trust = this.#options.ledger.trust();
    const expiry = [
      trust.delegationExpiresAt,
      trust.index?.expiresAt,
      trust.revocations?.expiresAt,
    ];
    const stale = expiry.some((value) => !value || Date.parse(value) <= this.#now());
    const ownerLabels = (owners: string[]) =>
      owners.map((id) => ({
        id,
        label:
          id === "user"
            ? "You"
            : (state.packs.find((pack) => pack.key === id)?.pack.label ?? "Pack"),
      }));
    const withdrawalReason = (item: (typeof state.lineages)[number]) => {
      try {
        const current = item.current!;
        if (current.entry) assertNotRevoked(trust, current.entry);
        else assertLocalArtifact(trust, item.id, current.version, current.sha256);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : "Withdrawn by Marketplace";
      }
    };
    const lifecycleActivity = this.#options.ledger
      .activity()
      .map((row) => ({ ...row, detail: row.detail ?? undefined, id: `install:${row.id}` }));
    const permissionActivity = (this.#options.permissionActivity?.() ?? []).map((row) => ({
      id: `permission:${row.id}`,
      at: row.time,
      action: `${row.operation}: ${row.outcome}`,
      label: row.pluginId,
      detail: `Mode: ${row.mode} · Decision: ${row.decision}${row.override ? ` · Override: ${row.override}` : ""} · ${row.reason} · Result: ${row.outcome}`,
    }));
    const rollback = this.#options.runtime.rollbackStatus();
    return {
      revision: state.revision,
      updates: this.#updates(),
      activity: [...lifecycleActivity, ...permissionActivity]
        .sort((a, b) => b.at - a.at)
        .slice(0, 200),
      rollbackAvailable: rollback.available,
      rollbackReason: rollback.reason,
      retained: state.lineages
        .filter((item) => !item.current && item.retained && !item.owners.length)
        .map(({ lineage, id, identity }) => ({ lineage, id, local: identity === null })),
      lineages: state.lineages
        .filter((item) => item.current)
        .map((item) => ({
          lineage: item.lineage,
          id: item.id,
          official: item.status !== "revoked" && this.#officialVersion(item.current, trust),
          desired: item.desired,
          status:
            item.status === "revoked" || withdrawalReason(item)
              ? "revoked"
              : this.#options.runtime.status(item),
          owners: [...item.owners],
          ownerLabels: ownerLabels(item.owners),
          reapprovalRequired:
            item.status === "inactive" && item.approvalHash !== item.current!.sha256,
          withdrawalReason: withdrawalReason(item),
          failure: this.#options.runtime.failure(item),
          linkedChanged:
            item.current!.source === "local-link" &&
            this.#options.runtime.status(item) === "unavailable" &&
            this.#options.runtime.failure(item) !== "reserved-name",
          version: item.current!.version,
          manifest: structuredClone(item.current!.manifest),
          source: item.current!.source,
          metadataStale: item.current!.source === "marketplace" && stale,
          hash: item.current!.sha256,
        })),
      packs: state.packs.map((installed) => {
        const { key, pack, status, entry, manual, baseline } = installed;
        let withdrawalReason: string | null = null;
        try {
          if (entry) assertNotRevoked(trust, entry);
          for (const member of pack.members) assertNotRevoked(trust, member);
        } catch (error) {
          withdrawalReason = error instanceof Error ? error.message : "Withdrawn by Marketplace";
        }
        const provenance = Object.entries(baseline).flatMap(([key, chosen]) => {
          const actual = settingValues[key] ?? null;
          const label = key.startsWith("choice:")
            ? key.split(":")[1]
            : `${state.lineages.find((item) => item.lineage === key.split(":")[1])?.current?.manifest.label ?? "Plugin"} · ${key.split(":")[2]}`;
          return chosen === actual && !manual?.includes(key)
            ? []
            : [
                {
                  label,
                  chosen: settingLabel(chosen, state.lineages),
                  actual: settingLabel(actual, state.lineages),
                },
              ];
        });
        return {
          key,
          pack,
          status: withdrawalReason ? "withdrawn" : status,
          official: !withdrawalReason && this.#officialPack(installed, trust),
          withdrawalReason,
          manual: manual ?? [],
          provenance,
        };
      }),
    };
  }
  /** What a plugin that is not from the Marketplace printed since JAI started, or null when JAI keeps nothing for it. */
  readDeveloperLog(lineage: string, clear = false): DeveloperLogLine[] | null {
    const log = this.#options.developerLog;
    const plugin = this.#options.ledger.read().lineages.find((item) => item.lineage === lineage);
    if (!log || !plugin?.current || plugin.current.source === "marketplace") return null;
    if (clear) log.clear(lineage);
    return log.read(lineage);
  }
  /** The renderer sees verified migration rollback availability. Internal callers may use the synchronous snapshot. */
  async listInstalledForReview() {
    const list = await this.#listWithRollback();
    const lineages = await Promise.all(
      list.lineages.map(async (item) => ({ ...item, needs: await this.#needs(item) })),
    );
    return { ...list, lineages };
  }
  /** What a running plugin still waits for from the person. */
  async #needs(item: {
    lineage: string;
    manifest: JaiPluginManifest;
  }): Promise<"sign-in" | "key" | "setting" | null> {
    const needed = item.manifest.settings.filter((setting) => setting.needed);
    const signIn = item.manifest.signIn?.needed;
    const binding =
      needed.length || signIn ? this.#options.runtime.bindingFor(item.lineage) : undefined;
    if (!binding) return null;
    if (signIn && this.#options.hasAccount?.(binding) === false) return "sign-in";
    try {
      for (const { id, type } of needed)
        if (type === "secret" && (await this.#options.hasKey?.(binding, id)) === false)
          return "key";
    } catch {} // Secure storage can't be read now, which does not mean that the key is missing.
    const { values } = this.#options.runtime.settingsSnapshot();
    const saved = savedSettings(item.manifest, item.lineage, values);
    return needed.some(({ id, type }) => type !== "secret" && saved[id] === null)
      ? "setting"
      : null;
  }
  async #listWithRollback() {
    const snapshot = this.listInstalled();
    if (!snapshot.rollbackAvailable || !this.#options.ledger.read().rollback?.migrations?.length)
      return snapshot;
    try {
      const plan = prepareRollback(await this.#context());
      await this.#options.runtime.validateRollbackMigrations(plan);
      return this.listInstalled();
    } catch {
      return {
        ...this.listInstalled(),
        rollbackAvailable: false,
        rollbackReason:
          "Plugin data or its migration backup changed. Go Back is unavailable. Keep the new data or turn off pending plugins.",
      };
    }
  }

  async prepareCatalog(
    renderer: string,
    request: {
      kind: "plugin" | "pack";
      id: string;
      version: string;
      sha256: string;
      replacements?: readonly string[];
    },
  ) {
    const { generation, signal } = this.#begin(renderer);
    const entry = this.#catalog.find(
      (candidate) =>
        candidate.kind === request.kind &&
        candidate.id === request.id &&
        candidate.version === request.version &&
        candidate.sha256 === request.sha256,
    );
    const metadata = this.catalogReady() ? this.#catalogMetadata : undefined;
    if (!entry || !metadata)
      throw new Error("Verified catalogue entry is unavailable. Check for updates.");
    const use = (candidate: CatalogEntry) =>
      downloadCatalogEntry(this.#options.origin, candidate, metadata, this.#options.fetch, signal);
    const downloaded = await use(entry);
    const replacements = new Set(request.replacements ?? []);
    if (entry.kind === "plugin") {
      const plan = await this.#prepareReviewed(
        await this.#context(),
        [{ source: "marketplace", id: entry.id, version: entry.version, ...downloaded }],
        undefined,
        replacements,
      ).catch((error: unknown) => {
        if (error instanceof Error && /incompatible/i.test(error.message))
          this.#markIncompatible(entry.sha256);
        throw error;
      });
      return this.#remember(renderer, generation, plan);
    }
    const verified = await verifyMarketplaceArtifact(
      this.#options.root,
      this.#options.ledger.trust(),
      downloaded.proof,
      entry,
      downloaded.bytes,
      this.#now(),
      this.#options.admission,
    );
    if (verified.kind !== "pack") throw new Error("Expected a verified pack");
    const pack: PluginPack = verified.pack;
    const members = await this.#downloadMembers(pack, metadata, signal);
    const plan = await this.#prepareReviewed(
      await this.#context(),
      members,
      { bytes: downloaded.bytes, proof: downloaded.proof, continuity: downloaded.continuity },
      replacements,
    ).catch((error: unknown) => {
      if (error instanceof Error && /incompatible/i.test(error.message))
        this.#markIncompatible(entry.sha256);
      throw error;
    });
    return this.#remember(renderer, generation, plan);
  }
  /** Native file dialog results only. Calling code must never forward a renderer-supplied path. */
  async prepareLocalSelection(
    renderer: string,
    selected: string,
    linked: boolean,
    reuseLineage?: string,
    replacements: readonly string[] = [],
  ) {
    const { generation, signal } = this.#begin(renderer);
    const info = await lstat(selected);
    if (info.isSymbolicLink()) throw new Error("Choose a real plugin archive or folder");
    if (linked && !info.isDirectory()) throw new Error("Only a folder may be linked");
    if (info.isFile() && selected.endsWith(".jaipack")) {
      if (info.size < 1 || info.size > MAX_ARCHIVE) throw new Error("Pack exceeds size limit");
      const bytes = await readFile(selected, { signal });
      if (bytes.length !== info.size) throw new Error("Pack changed during import");
      const pack = parsePack(bytes);
      if (pack.source !== "personal")
        throw new Error("Signed Marketplace packs require verified publisher proof");
      const metadata = this.catalogReady() ? this.#catalogMetadata : undefined;
      if (!metadata) throw new Error("Verified catalogue is unavailable. Check for updates.");
      const members = await this.#downloadMembers(pack, metadata, signal);
      return this.#remember(
        renderer,
        generation,
        await this.#prepareReviewed(
          await this.#context(),
          members,
          { bytes },
          new Set(replacements),
        ),
      );
    }
    const input = info.isDirectory()
      ? await prepareLocalFolder(selected, linked, this.#options.admission, reuseLineage)
      : await (async () => {
          if (
            !info.isFile() ||
            info.size < 1 ||
            info.size > MAX_ARCHIVE ||
            !selected.endsWith(".jaiplugin")
          )
            throw new Error("Choose a supported plugin archive");
          const bytes = await readFile(selected, { signal });
          if (bytes.length !== info.size) throw new Error("Plugin archive changed during import");
          return { source: "local-copy" as const, bytes, reuseLineage };
        })();
    return this.#remember(
      renderer,
      generation,
      await this.#prepareReviewed(await this.#context(), [input], undefined, new Set(replacements)),
    );
  }
  /** Native multi-file dialog only. Neither archive paths nor proof contents originate from the renderer. */
  async prepareOfflineSelection(
    renderer: string,
    files: readonly string[],
    replacements: readonly string[] = [],
  ) {
    const { generation, signal } = this.#begin(renderer);
    const batch = await readOfflineMarketplaceFiles(
      files,
      this.#options.root,
      this.#options.ledger.trust(),
      this.#now(),
      signal,
    );
    return this.#prepareOfflineBatch(renderer, generation, signal, batch, replacements);
  }

  /** An offline batch uses the same immutable signed metadata for every archive and proof. */
  async prepareOffline(
    renderer: string,
    members: readonly OfflineMember[],
    pack?: OfflineBatch["pack"],
    replacements: readonly string[] = [],
  ) {
    const { generation, signal } = this.#begin(renderer);
    return this.#prepareOfflineBatch(
      renderer,
      generation,
      signal,
      { members: [...members], pack },
      replacements,
    );
  }
  async #prepareOfflineBatch(
    renderer: string,
    generation: number,
    signal: AbortSignal,
    batch: OfflineBatch,
    replacements: readonly string[],
  ) {
    const { members, pack } = batch;
    if (
      !members.length ||
      members.length > MAX_OFFLINE_MEMBERS ||
      members.some((member) => member.bytes.length < 1 || member.bytes.length > MAX_ARCHIVE) ||
      (pack && (pack.bytes.length < 1 || pack.bytes.length > MAX_ARCHIVE)) ||
      members.reduce((size, member) => size + member.bytes.length, pack?.bytes.length ?? 0) >
        MAX_OFFLINE_BYTES
    )
      throw new Error("Invalid offline package batch");
    const first = members[0].proof;
    const metadata = {
      delegation: first.delegation,
      index: first.index,
      revocations: first.revocations,
    };
    const proofs = [...members.map((member) => member.proof), ...(pack?.proof ? [pack.proof] : [])];
    for (const proof of proofs) {
      for (const kind of ["delegation", "index", "revocations"] as const) {
        if (proof[kind] === metadata[kind]) continue;
        if (
          !Buffer.from(proof[kind].bytes).equals(metadata[kind].bytes) ||
          !Buffer.from(proof[kind].signature).equals(metadata[kind].signature)
        )
          throw new Error("Offline files must share one signed Marketplace metadata snapshot.");
      }
    }
    const { ledger, runtime, root } = this.#options;
    const before = await this.#context();
    const accepted = acceptMarketplaceMetadata(root, before.trust, metadata, before.now);
    for (const member of members) {
      const entry = accepted.index.entries.find(
        (item) =>
          item.kind === "plugin" && item.id === member.id && item.version === member.version,
      );
      if (
        !entry ||
        (entry.proof.continuitySha256 &&
          (!member.continuity || digest(member.continuity) !== entry.proof.continuitySha256))
      )
        throw new Error("Matching Marketplace continuity proof is missing.");
    }
    if (pack?.proof) {
      const declared = parsePack(pack.bytes);
      const entry = accepted.index.entries.find(
        (item) =>
          item.kind === "pack" && item.id === declared.id && item.version === declared.version,
      );
      if (
        !entry ||
        (entry.proof.continuitySha256 &&
          (!pack.continuity || digest(pack.continuity) !== entry.proof.continuitySha256))
      )
        throw new Error("Matching pack continuity proof is missing.");
    }
    const inputs = members.map((member) => ({ source: "marketplace" as const, ...member }));
    // Verify every archive and publisher proof, exact pack membership, and install constraints before
    // advancing durable trust. Invalid or incomplete downloads cannot partially accept metadata.
    let plan = await this.#prepareReviewed(
      { ...before, trust: accepted.state },
      inputs,
      pack,
      new Set(replacements),
    );
    signal.throwIfAborted();
    const previousTrust = trustRevision(before.trust);
    const acceptedTrust = trustRevision(accepted.state);
    if (previousTrust !== acceptedTrust) {
      await runtime.underAdmissionBarrier(async () => {
        signal.throwIfAborted();
        if (
          ledger.read().revision !== before.installed.revision ||
          (await runtime.settings()).revision !== before.settings.revision
        )
          throw new Error("Installed plugins changed. Review the installation again.");
        // Check validity again at commit, and compare-and-set against the exact trust state verified above.
        const current = ledger.trust();
        if (
          trustRevision(current) !== previousTrust ||
          trustRevision(acceptMarketplaceMetadata(root, current, metadata, this.#now()).state) !==
            acceptedTrust
        )
          throw new Error("Marketplace metadata changed. Choose current signed files.");
        ledger.acceptMarketplace(root, metadata, this.#now(), previousTrust);
        await runtime.reconcileTrust();
      });
    }
    // A valid new revocation snapshot takes effect independently of the package installation review.
    const reconciliation = prepareRevocationReconciliation(await this.#context());
    if (reconciliation) {
      await runtime.apply(reconciliation, approvalDigest(reconciliation));
      plan = await this.#prepareReviewed(
        await this.#context(),
        inputs,
        pack,
        new Set(replacements),
      );
    }
    signal.throwIfAborted();
    const finalTrust = ledger.trust();
    if (
      trustRevision(finalTrust) !== acceptedTrust ||
      trustRevision(acceptMarketplaceMetadata(root, finalTrust, metadata, this.#now()).state) !==
        acceptedTrust
    )
      throw new Error("Marketplace metadata changed. Choose current signed files.");
    this.#catalog = accepted.index.entries;
    this.#catalogMetadata = metadata;
    this.#catalogTrustRevision = acceptedTrust;
    return this.#remember(renderer, generation, plan);
  }
  async changeChoice(request: {
    revision?: string;
    lineage: string;
    kind: string;
    tag: string | null;
  }) {
    if (
      !["context", "memory", "router", "skills", "instructions", "logs", "tool"].includes(
        request.kind,
      )
    )
      throw new Error("Invalid plugin choice kind");
    const settings = await this.#options.runtime.settings();
    if (request.revision !== undefined && request.revision !== settings.revision)
      throw new Error("Plugin settings changed. Review again.");
    const key = `choice:${request.kind}${request.kind === "tool" && request.tag ? ":" + request.tag : ""}`;
    return this.#options.runtime.changeSetting(settings.revision, {
      key,
      before: settings.values[key] ?? null,
      after: request.tag === null ? null : `${request.lineage}:${request.tag}`,
    });
  }
  /** The form's values and which keys are saved. A key itself never leaves the host. */
  async pluginSettings(lineage: string) {
    const { binding, manifest } = this.#configurable(lineage);
    const keys: Record<string, "saved" | "missing" | "unreadable"> = {};
    for (const { id, type } of manifest.settings)
      if (type === "secret")
        // One that can't be read is still shown, so the person can replace or remove it.
        keys[id] = await Promise.resolve(this.#options.hasKey?.(binding, id)).then(
          (saved) => (saved ? "saved" : "missing"),
          () => "unreadable",
        );
    const { values } = this.#options.runtime.settingsSnapshot();
    return { values: savedSettings(manifest, lineage, values), keys };
  }
  /** Saves one value that is not a key. Null goes back to the default. */
  changePluginSetting(lineage: string, id: string, value: SettingValue | null): Promise<void> {
    // One after the other: each reads the revision that the one before it left.
    const change = this.#settingTail.then(() => this.#changeSetting(lineage, id, value));
    this.#settingTail = change.catch(() => {});
    return change;
  }
  async #changeSetting(lineage: string, id: string, value: SettingValue | null) {
    this.#configurable(lineage);
    const settings = await this.#options.runtime.settings();
    const key = `plugin:${lineage}:${id}`;
    const before = settings.values[key] ?? null;
    // An empty text is no value, so a needed one still counts as missing.
    const after = value === "" ? null : value;
    if (before !== after)
      await this.#options.runtime.changeSetting(settings.revision, { key, before, after });
  }
  #configurable(lineage: string) {
    const binding = this.#options.runtime.bindingFor(lineage);
    const manifest = this.#options.ledger.read().lineages.find((item) => item.lineage === lineage)
      ?.current?.manifest;
    if (!binding || !manifest) throw new Error("Turn the plugin on to change its settings");
    return { binding, manifest };
  }
  async prepareLifecycle(
    renderer: string,
    operation:
      | {
          kind:
            | "off"
            | "on"
            | "remove"
            | "remove-direct"
            | "remove-pack"
            | "delete-data"
            | "reapprove"
            | "refresh-link";
          target: string;
        }
      | { kind: "rollback" },
  ) {
    const { generation } = this.#begin(renderer);
    const context = await this.#context();
    let plan: InstallPlan;
    switch (operation.kind) {
      case "off":
      case "on":
        plan = prepareDesiredState(context, operation.target, operation.kind);
        break;
      case "remove":
        plan = prepareRemoval(context, operation.target);
        break;
      case "remove-direct":
        plan = prepareRemoval(context, operation.target, true);
        break;
      case "delete-data":
        plan = prepareDataDeletion(context, operation.target);
        break;
      case "reapprove":
        plan = prepareReapproval(context, operation.target);
        break;
      case "refresh-link": {
        const lineage = context.installed.lineages.find(
          (item) => item.lineage === operation.target,
        );
        const path = lineage?.current?.linkedSource;
        if (!path || lineage.current!.source !== "local-link")
          throw new Error("Linked plugin not found");
        const input = await prepareLocalFolder(
          path,
          true,
          this.#options.admission,
          lineage.lineage,
        );
        plan = await this.#prepareReviewed(context, [input]);
        break;
      }
      case "remove-pack":
        plan = preparePackRemoval(context, operation.target);
        break;
      case "rollback":
        plan = prepareRollback(context);
        try {
          await this.#options.runtime.validateRollbackMigrations(plan);
        } catch {
          throw new Error(
            "Plugin data or its migration backup changed. Go Back is unavailable. Keep the new data or turn off pending plugins.",
          );
        }
        break;
      default:
        throw new Error("Unknown plugin operation");
    }
    return this.#remember(renderer, generation, plan);
  }
  async approve(renderer: string, token: string) {
    const pending = this.#pending;
    if (
      !pending ||
      pending.renderer !== renderer ||
      pending.token !== token ||
      pending.expiresAt <= this.#now()
    )
      throw new Error("Installation review expired");
    this.#generation++;
    this.#clear();
    const review = pending.providerReadiness;
    const check: ReviewReadinessCheck | undefined =
      review &&
      (async (phase) => {
        const eligible = phase === "before-deactivation" ? review.before : review.survivors;
        if (!eligible.size) return;
        const expected = review.connected?.filter((key) => eligible.has(key)) ?? null;
        const current = await this.#connectedSnapshot(eligible);
        if (JSON.stringify(current) !== JSON.stringify(expected))
          throw new Error("Model connections changed since review. Review the installation again.");
      });
    await this.#options.runtime.apply(pending.plan, pending.digest, check);
    return this.listInstalledForReview();
  }
  cancel(renderer: string, token?: string) {
    if (
      (this.#pending?.renderer === renderer && (!token || token === this.#pending.token)) ||
      (!token && this.#preparingRenderer === renderer)
    ) {
      this.#generation++;
      this.#clear();
      this.#preparation?.abort();
      this.#preparation = undefined;
      this.#preparingRenderer = undefined;
    }
  }
  close() {
    this.#generation++;
    this.#clear();
    this.#preparation?.abort();
    this.#preparation = undefined;
    this.#preparingRenderer = undefined;
  }
  #clear() {
    if (this.#pending) clearTimeout(this.#pending.timer);
    this.#pending = undefined;
  }
  async #context() {
    return {
      installed: this.#options.ledger.read(),
      trust: this.#options.ledger.trust(),
      settings: await this.#options.runtime.settings(),
      root: this.#options.root,
      now: this.#now(),
      admission: this.#options.admission,
    };
  }
  async #downloadMembers(
    pack: PluginPack,
    metadata: Omit<OfflineMarketplaceProof, "publisherProof">,
    signal: AbortSignal,
  ) {
    const entries = pack.members.map((pin) => {
      const member = this.#catalog.find(
        (candidate) =>
          candidate.kind === "plugin" &&
          candidate.id === pin.id &&
          candidate.version === pin.version &&
          candidate.sha256 === pin.sha256,
      );
      if (!member) throw new Error("A pack member is unavailable");
      return member;
    });
    if (
      entries.length > 128 ||
      entries.reduce((total, entry) => total + entry.size, 0) > MAX_BATCH_BYTES
    )
      throw new Error("Pack exceeds download limits");
    const members: Parameters<typeof prepareInstallation>[1][number][] = [];
    for (const member of entries) {
      signal.throwIfAborted();
      members.push({
        source: "marketplace",
        id: member.id,
        version: member.version,
        ...(await downloadCatalogEntry(
          this.#options.origin,
          member,
          metadata,
          this.#options.fetch,
          signal,
        )),
      });
    }
    return members;
  }
  #begin(renderer: string) {
    if (!renderer || renderer.length > 128) throw new Error("Invalid renderer session");
    this.#clear();
    this.#preparation?.abort();
    this.#preparation = new AbortController();
    this.#preparingRenderer = renderer;
    return {
      generation: ++this.#generation,
      signal: AbortSignal.any([this.#preparation.signal, AbortSignal.timeout(PREPARE_MS)]),
    };
  }
  async #connectedSnapshot(eligible: ReadonlySet<string>): Promise<string[] | null> {
    if (!eligible.size) return [];
    try {
      const connected = await this.#options.connectedProviders?.();
      return connected
        ? [...new Set(connected.map(connectionKey).filter((key) => eligible.has(key)))].sort()
        : null;
    } catch {
      return null;
    }
  }
  async #remember(renderer: string, generation: number, plan: InstallPlan) {
    const before = this.#options.ledger.read();
    if (before.revision !== plan.oldRevision)
      throw new Error("Installed plugins changed. Review the installation again.");
    const oldProviders = providerKeys(before.lineages);
    const nextProviders = providerKeys(plan.next.lineages);
    const stable = plan.next.lineages.filter((lineage) => {
      const previous = before.lineages.find((item) => item.lineage === lineage.lineage);
      return (
        previous?.current?.sha256 === lineage.current?.sha256 &&
        previous?.status === lineage.status &&
        previous?.desired === lineage.desired &&
        previous?.approvalHash === lineage.approvalHash
      );
    });
    const survivors = providerKeys(stable);
    const affectedProvider = [...oldProviders].some((key) => !survivors.has(key));
    const providerReadiness: ProviderReadinessReview | undefined = affectedProvider
      ? {
          before: oldProviders,
          survivors,
          connected: await this.#options.runtime.withProviderReview(() =>
            this.#connectedSnapshot(oldProviders),
          ),
        }
      : undefined;
    if (generation !== this.#generation || this.#preparingRenderer !== renderer)
      throw new Error("Installation review was replaced or cancelled");
    if (this.#options.ledger.read().revision !== plan.oldRevision)
      throw new Error("Installed plugins changed. Review the installation again.");
    this.#preparingRenderer = undefined;
    this.#preparation = undefined;
    this.#clear();
    const token = randomUUID();
    const digest = approvalDigest(plan);
    const timer = setTimeout(() => {
      if (this.#pending?.token === token) this.#clear();
    }, APPROVAL_MS);
    timer.unref();
    this.#pending = {
      renderer,
      token,
      digest,
      plan,
      timer,
      expiresAt: this.#now() + APPROVAL_MS,
      providerReadiness,
    };
    const trust = this.#options.ledger.trust();
    const details = plan.next.lineages.flatMap((lineage) => {
      const prior = before.lineages.find((item) => item.lineage === lineage.lineage);
      if (!lineage.current && !prior?.current) return [];
      if (
        prior?.current?.sha256 === lineage.current?.sha256 &&
        prior?.desired === lineage.desired &&
        prior?.approvalHash === lineage.approvalHash &&
        prior?.status === lineage.status &&
        JSON.stringify(prior?.owners) === JSON.stringify(lineage.owners)
      )
        return [];
      return [
        {
          id: lineage.id,
          lineage: lineage.lineage,
          previous: prior?.current?.manifest ?? null,
          current: lineage.current?.manifest ?? null,
          hash: lineage.current?.sha256 ?? prior?.current?.sha256,
          desired: lineage.desired,
          source: lineage.current?.source ?? prior?.current?.source,
          // Judged on the same version the sheet shows.
          official:
            (lineage.current ? lineage : prior)?.status !== "revoked" &&
            this.#officialVersion(lineage.current ?? prior?.current, trust),
          owners: [...lineage.owners],
          previousOwners: [...(prior?.owners ?? [])],
          ownerLabels: [...new Set([...(prior?.owners ?? []), ...lineage.owners])].map((id) => ({
            id,
            label:
              id === "user"
                ? "You"
                : ([...plan.next.packs, ...before.packs].find((pack) => pack.key === id)?.pack
                    .label ?? "Pack"),
          })),
          previousArtifact: pluginArtifact(prior?.current),
          currentArtifact: pluginArtifact(lineage.current),
          rotated: Boolean(
            prior?.current?.entry &&
            lineage.current?.entry &&
            prior.current.entry.identity.keyId !== lineage.current.entry.identity.keyId &&
            lineage.current.publisherAnchors?.includes(prior.current.entry.identity.keyId) &&
            lineage.current.entry.proof.continuitySha256,
          ),
          previousHash: prior?.current?.sha256 ?? null,
          previousSource: prior?.current?.source ?? null,
          approvalReset: Boolean(
            prior?.current &&
            lineage.current &&
            (prior.approvalHash !== lineage.approvalHash ||
              prior.current.sha256 !== lineage.current.sha256),
          ),
          firstPublisher: Boolean(
            lineage.identity &&
            !before.lineages.some((item) => item.identity?.keyId === lineage.identity?.keyId),
          ),
          declarationChanges: declarationChanges(
            prior?.current?.manifest,
            lineage.current?.manifest,
          ),
        },
      ];
    });
    const packKeys = new Set([...before.packs, ...plan.next.packs].map((pack) => pack.key));
    const packs = [...packKeys].flatMap((key) => {
      const prior = before.packs.find((pack) => pack.key === key);
      const next = plan.next.packs.find((pack) => pack.key === key);
      const memberVersionChanged = details.some(
        (member) =>
          (member.owners.includes(key) || member.previousOwners.includes(key)) &&
          member.previousHash !== (member.currentArtifact?.sha256 ?? null),
      );
      if (JSON.stringify(prior) === JSON.stringify(next) && !memberVersionChanged) return [];
      const item = (next ?? prior)!;
      const members = item.pack.members.map((pin) => {
        const member = (next ? plan.next.lineages : before.lineages).find(
          (lineage) => lineage.id === pin.id && lineage.current && lineage.owners.includes(key),
        );
        const version = member?.current;
        return {
          id: pin.id,
          label: version?.manifest.label ?? pin.id,
          version: version?.version ?? pin.version,
          publisher: version?.manifest.publisher ?? pin.identity.publisherId,
          source: version?.source ?? "marketplace",
          official: member?.status !== "revoked" && this.#officialVersion(version, trust),
          status: !next
            ? plan.next.lineages.some((lineage) => lineage.id === pin.id && lineage.current)
              ? "Kept by other owners"
              : "Removed"
            : !version ||
                version.sha256 !== pin.sha256 ||
                member?.desired !== "on" ||
                member?.approvalHash !== version.sha256
              ? "Changed by you"
              : "Included",
        };
      });
      const publisher = item.entry?.publisher ?? null;
      const firstPublisher = Boolean(
        next?.entry &&
        !before.packs.some((pack) => pack.entry?.identity.keyId === next.entry!.identity.keyId) &&
        !before.lineages.some((lineage) => lineage.identity?.keyId === next.entry!.identity.keyId),
      );
      return [
        {
          key,
          pack: item.pack,
          status: next?.status ?? "removed",
          official: this.#officialPack(item, trust),
          previous: prior?.pack ?? null,
          current: next?.pack ?? null,
          publisher,
          firstPublisher,
          members,
          previousArtifact: packArtifact(prior),
          currentArtifact: packArtifact(next),
          rotated: Boolean(
            prior?.entry &&
            next?.entry &&
            prior.entry.identity.keyId !== next.entry.identity.keyId &&
            next.publisherAnchors?.includes(prior.entry.identity.keyId) &&
            next.entry.proof.continuitySha256,
          ),
          pins: [
            ...new Set(
              [...(prior?.pack.members ?? []), ...(next?.pack.members ?? [])].map((pin) => pin.id),
            ),
          ].map((id) => ({
            id,
            before: prior?.pack.members.find((pin) => pin.id === id) ?? null,
            after: next?.pack.members.find((pin) => pin.id === id) ?? null,
          })),
        },
      ];
    });
    const setupChanges = plan.settings.map((setting) => ({
      label: setting.key.startsWith("choice:")
        ? `Selected ${setting.key.split(":")[1]}`
        : `${[...plan.next.lineages, ...before.lineages].find((item) => item.lineage === setting.key.split(":")[1])?.current?.manifest.label ?? "Plugin"} · ${setting.key.split(":")[2]}`,
      before: settingLabel(setting.before, [...plan.next.lineages, ...before.lineages]),
      after: settingLabel(setting.after, [...plan.next.lineages, ...before.lineages]),
    }));
    const warnings: string[] = [...(plan.warnings ?? [])];
    const afterSettings = {
      ...plan.oldSettings.values,
      ...Object.fromEntries(plan.settings.map((setting) => [setting.key, setting.after])),
    };
    if (plan.oldSettings.values["choice:context"] && !afterSettings["choice:context"])
      warnings.push("Context is required to start a chat. Choose another Context before sending.");
    const connected = providerReadiness?.connected;
    const lastConnected = Boolean(
      connected?.length && !connected.some((key) => survivors.has(key)),
    );
    if (lastConnected)
      warnings.push(
        "This change removes the last connected model provider. Sending pauses until another model is connected.",
      );
    else if (oldProviders.size && !nextProviders.size)
      warnings.push(
        "Removing the last model provider prevents sending until another model is connected.",
      );
    else if (affectedProvider)
      warnings.push(
        "A connected model may become unavailable. Sending may pause until another model is connected.",
      );
    if (
      details.some(
        (item) =>
          !item.current && plan.next.lineages.some((next) => next.id === item.id && next.current),
      )
    )
      warnings.push(
        "Replacing a plugin with a different source or publisher retains the old data in a separate lineage. The replacement cannot access it.",
      );
    if (plan.deleteData?.length)
      warnings.push(
        "Permanently delete the retained private data and credentials for this plugin. Linked source files and chat history are kept.",
      );
    return {
      token,
      expiresAt: this.#pending.expiresAt,
      setupChanges,
      warnings,
      personalList: packs.some((item) => item.current?.source === "personal"),
      deleteData: plan.deleteData?.map((item) => item.id) ?? [],
      deletionTargets: structuredClone(plan.deleteData ?? []),
      changes: structuredClone(plan.settings),
      plugins: structuredClone(details),
      packs,
    };
  }
}

function connectionKey(value: ConnectedProvider): string {
  return JSON.stringify([value.lineage, value.hash, value.provider]);
}
function providerKeys(lineages: readonly PluginLineage[]): Set<string> {
  return new Set(
    lineages.flatMap((item) => {
      const current = item.current;
      return current &&
        item.desired === "on" &&
        ["active", "inactive"].includes(item.status) &&
        item.approvalHash === current.sha256 &&
        current.manifest.kinds.includes("provider")
        ? sourceNames(current.manifest).providers.map((provider) =>
            connectionKey({ lineage: item.lineage, hash: current.sha256, provider }),
          )
        : [];
    }),
  );
}

function artifactIdentity(
  id: string,
  version: string,
  sha256: string | null,
  source: string,
  publisher: string,
  entry?: CatalogEntry,
) {
  return {
    id,
    version,
    sha256,
    source,
    publisher,
    publisherId: entry?.identity.publisherId ?? null,
    publisherLineageId: entry?.identity.lineageId ?? null,
    keyId: entry?.identity.keyId ?? null,
    policy: entry?.identity.policy ?? null,
    publisherProofSha256: entry?.proof.sha256 ?? null,
    continuityProofSha256: entry?.proof.continuitySha256 ?? null,
  };
}
function pluginArtifact(version?: InstalledVersion | null) {
  return version
    ? artifactIdentity(
        version.manifest.id,
        version.version,
        version.sha256,
        version.source,
        version.manifest.publisher,
        version.entry,
      )
    : null;
}
function packArtifact(pack?: InstalledPack) {
  return pack
    ? artifactIdentity(
        pack.pack.id,
        pack.pack.version,
        pack.entry?.sha256 ?? pack.sha256 ?? null,
        pack.pack.source,
        pack.entry?.publisher ?? "Personal list",
        pack.entry,
      )
    : null;
}

function settingLabel(value: unknown, lineages: readonly PluginLineage[]): string {
  if (value === null || value === undefined) return "None";
  if (typeof value !== "string" || !value.includes(":")) return String(value);
  const lineage = lineages.find((item) => value.startsWith(item.lineage + ":"));
  return lineage
    ? `${lineage.current?.manifest.label ?? lineage.id} · ${value.slice(lineage.lineage.length + 1)}`
    : String(value);
}

/** Everything a setting declares: a new default counts for everyone who never touched it, and a new help text can change its meaning. */
const settingLine = (item: SettingDeclaration) =>
  `${item.title ? `${item.title} [${item.id}]` : item.id} (${[
    item.type === "secret" ? "key" : item.type,
    ...(item.needed ? ["needed"] : []),
    ...(item.choices
      ? [item.choices.map((choice) => `${choice.label} [${choice.value}]`).join(" / ")]
      : []),
    ...(item.default === undefined ? [] : [`default ${item.default}`]),
    ...(item.packSettable ? ["pack settable"] : []),
    ...(item.help ? [`help: ${item.help}`] : []),
  ].join(", ")})`;
const paysWith = ({ model }: JaiPluginManifest) =>
  model ? [{ plan: "your plan", key: "your key", free: "nothing" }[model.pays]] : [];
const signInLine = ({ signIn }: JaiPluginManifest) =>
  signIn ? [[signIn.title, signIn.needed && "needed", signIn.help].filter(Boolean).join(", ")] : [];
export function declarationChanges(before?: JaiPluginManifest, after?: JaiPluginManifest) {
  if (!before || !after) return [];
  const display = (values: readonly string[]) => values.join(", ") || "None";
  const compare = (
    label: string,
    old: readonly string[],
    next: readonly string[],
    widened = next.some((item) => !old.includes(item)),
  ) =>
    JSON.stringify(old) === JSON.stringify(next)
      ? []
      : [{ label, before: display(old), after: display(next), widened }];
  const operations = (manifest: JaiPluginManifest) =>
    manifest.operations.map(
      (operation) =>
        `${operation.id} (${operation.effect}, ${operation.default}${Object.entries(
          operation.overrides,
        )
          .map(([mode, decision]) => `; ${mode}: ${decision}`)
          .join("")})`,
    );
  const rank = { deny: 0, ask: 1, allow: 2 };
  const modes = ["ask", "auto", "bypass"] as const;
  const widened = after.operations.some((operation) => {
    const old = before.operations.find((item) => item.id === operation.id);
    return (
      !old ||
      old.effect !== operation.effect ||
      modes.some((mode) =>
        [false, true].some(
          (planner) =>
            rank[resolveOperationDecision(operation, mode, planner).decision] >
            rank[resolveOperationDecision(old, mode, planner).decision],
        ),
      )
    );
  });
  return [
    ...compare("Operations", operations(before), operations(after), widened),
    ...compare("Network hosts", before.hosts, after.hosts),
    ...compare("Programs", before.programs, after.programs),
    ...compare("Data and capabilities", before.things, after.things),
    ...compare(
      "Settings",
      before.settings.map(settingLine),
      after.settings.map(settingLine),
      // New words or a new default are worth reading, and are no more access. A new setting is, and so is one that now takes a key
      // or that a pack may now set.
      after.settings.some(({ id, type, packSettable }) => {
        const old = before.settings.find((item) => item.id === id);
        return (
          !old ||
          (type === "secret" && old.type !== "secret") ||
          (packSettable && !old.packSettable)
        );
      }),
    ),
    ...compare(
      "Sign-in",
      signInLine(before),
      signInLine(after),
      !before.signIn && Boolean(after.signIn),
    ),
    // The plugin's own words, so a new one is worth reading and is no more access.
    ...compare("It says you pay with", paysWith(before), paysWith(after), false),
    ...compare(
      "Choices",
      before.choices.map((item) => `${item.kind}: ${item.tag}`),
      after.choices.map((item) => `${item.kind}: ${item.tag}`),
    ),
    ...compare("Provider routes", declaredNames(before).providers, declaredNames(after).providers),
    ...compare(
      "Account prefix",
      [declaredNames(before).account].filter((name) => name !== null),
      [declaredNames(after).account].filter((name) => name !== null),
    ),
  ];
}

/** A new or changed package must be one JAI can use in full. Packages already installed stay as they are. */
function refuseUnserved(
  before: Parameters<typeof prepareInstallation>[0]["installed"],
  next: Parameters<typeof prepareInstallation>[0]["installed"],
  jaiSigned: (version: InstalledVersion) => boolean,
) {
  const installed = new Set(before.lineages.map((item) => item.current?.sha256));
  for (const { id, lineage, current } of next.lineages) {
    if (!current) continue;
    const prior = before.lineages.find((item) => item.lineage === lineage)?.current;
    // The same bytes from a file are not the signed copy: a local import would replace it with one that may not run.
    const same = prior?.sha256 === current.sha256 && prior.source === current.source;
    const reason =
      !same && reservedName(id) && !jaiSigned(current)
        ? 'only plugins signed by JAI can have a name that starts with "jai/"'
        : installed.has(current.sha256)
          ? null
          : unservedReason(current.manifest);
    if (reason) throw new Error(`JAI cannot use this plugin: ${id}: ${reason}.`);
  }
}

/** Preparation discovers exact replacement conflicts; no mutation happens until the sheet's token is approved. */
async function prepareReviewedInstallation(
  context: Parameters<typeof prepareInstallation>[0],
  inputs: Parameters<typeof prepareInstallation>[1],
  pack: Parameters<typeof prepareInstallation>[2],
  replacements: ReadonlySet<string>,
  jaiSigned: (version: InstalledVersion) => boolean,
) {
  const targets = new Set(replacements);
  for (;;) {
    try {
      const plan = await prepareInstallation(context, inputs, pack, targets);
      refuseUnserved(context.installed, plan.next, jaiSigned);
      return plan;
    } catch (error) {
      if (
        !(error instanceof ReplacementRequired) ||
        targets.has(error.lineage) ||
        targets.size >= 128
      )
        throw error;
      targets.add(error.lineage);
    }
  }
}
