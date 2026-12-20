import { randomUUID, type KeyObject } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import type {
  CatalogEntry,
  OfflineMarketplaceProof,
  PluginPack,
} from "@jai/plugin-api/marketplace";
import type { InstalledLedger } from "@jai/plugin-store/ledger";
import { type InstallPlan } from "@jai/plugin-store/lifecycle";
import type { AdmissionOptions } from "@jai/plugin-store/manifest";
import {
  approvalDigest,
  prepareDesiredState,
  prepareInstallation,
  prepareLocalFolder,
  preparePackRemoval,
  prepareRemoval,
  prepareRevocationReconciliation,
  prepareRollback,
} from "@jai/plugin-store/planner";
import { MarketplaceRefresh } from "@jai/plugin-store/refresh";
import { downloadCatalogEntry } from "@jai/plugin-store/catalog-download";
import { acceptMarketplaceMetadata, verifyMarketplaceArtifact } from "@jai/plugin-store/verify";
import { trustRevision } from "@jai/plugin-store/trust";
import { digest } from "@jai/plugin-store/json";
import { parsePack } from "@jai/plugin-store/pack";
import type { InstalledRuntime } from "@jai/plugin-host/installed-runtime";
import {
  readOfflineMarketplaceFiles,
  MAX_OFFLINE_BYTES,
  MAX_OFFLINE_MEMBERS,
  type OfflineBatch,
  type OfflineMember,
} from "./offline-marketplace-input.ts";

interface Options {
  ledger: InstalledLedger;
  runtime: InstalledRuntime;
  root: KeyObject;
  origin: URL;
  admission: AdmissionOptions;
  fetch: typeof fetch;
  now?: () => number;
}
const MAX_ARCHIVE = 25 * 1024 * 1024;
const APPROVAL_MS = 5 * 60_000;
const MAX_BATCH_BYTES = 256 * 1024 * 1024;
const PREPARE_MS = 60_000;

/** Trusted main-process controller. Renderer requests identify catalog entries, never download URLs or executable paths. */
export class PluginMarketplace {
  readonly #options: Options;
  readonly #refresh: MarketplaceRefresh;
  readonly #now: () => number;
  #catalog: CatalogEntry[] = [];
  #catalogMetadata?: Omit<OfflineMarketplaceProof, "publisherProof">;
  #catalogTrustRevision?: string;
  #generation = 0;
  #preparingRenderer: string | undefined;
  #preparation: AbortController | undefined;
  #pending?: {
    renderer: string;
    token: string;
    digest: string;
    plan: InstallPlan;
    timer: ReturnType<typeof setTimeout>;
    expiresAt: number;
  };
  constructor(options: Options) {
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
    return {
      catalog: structuredClone(this.#catalog),
      updates: result.updates,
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
  listInstalled() {
    const state = this.#options.ledger.read();
    const trust = this.#options.ledger.trust();
    const expiry = [
      trust.delegationExpiresAt,
      trust.index?.expiresAt,
      trust.revocations?.expiresAt,
    ];
    const stale = expiry.some((value) => !value || Date.parse(value) <= this.#now());
    return {
      revision: state.revision,
      lineages: state.lineages
        .filter((item) => item.current)
        .map((item) => ({
          lineage: item.lineage,
          id: item.id,
          desired: item.desired,
          status: item.status === "revoked" ? "revoked" : this.#options.runtime.status(item),
          owners: [...item.owners],
          version: item.current!.version,
          manifest: structuredClone(item.current!.manifest),
          source: item.current!.source,
          metadataStale: item.current!.source === "marketplace" && stale,
          hash: item.current!.sha256,
        })),
      packs: state.packs.map(({ key, pack, status }) => ({ key, pack, status })),
    };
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
      const plan = await prepareInstallation(
        await this.#context(),
        [{ source: "marketplace", id: entry.id, version: entry.version, ...downloaded }],
        undefined,
        replacements,
      );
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
    const plan = await prepareInstallation(
      await this.#context(),
      members,
      { bytes: downloaded.bytes, proof: downloaded.proof },
      replacements,
    );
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
        await prepareInstallation(await this.#context(), members, { bytes }, new Set(replacements)),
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
      await prepareInstallation(await this.#context(), [input], undefined, new Set(replacements)),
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
    const proofs = [...members.map((member) => member.proof), ...(pack ? [pack.proof] : [])];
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
    const inputs = members.map((member) => ({ source: "marketplace" as const, ...member }));
    // Verify every archive and publisher proof, exact pack membership, and install constraints before
    // advancing durable trust. Invalid or incomplete downloads cannot partially accept metadata.
    let plan = await prepareInstallation(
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
      plan = await prepareInstallation(await this.#context(), inputs, pack, new Set(replacements));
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
  async prepareLifecycle(
    renderer: string,
    operation:
      | { kind: "off" | "on" | "remove" | "remove-pack"; target: string }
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
      case "remove-pack":
        plan = preparePackRemoval(context, operation.target);
        break;
      case "rollback":
        plan = prepareRollback(context);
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
    await this.#options.runtime.apply(pending.plan, pending.digest);
    return this.listInstalled();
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
  #remember(renderer: string, generation: number, plan: InstallPlan) {
    if (generation !== this.#generation || this.#preparingRenderer !== renderer)
      throw new Error("Installation review was replaced or cancelled");
    this.#preparingRenderer = undefined;
    this.#preparation = undefined;
    this.#clear();
    const before = this.#options.ledger.read();
    if (before.revision !== plan.oldRevision)
      throw new Error("Installed plugins changed. Review the installation again.");
    const token = randomUUID();
    const digest = approvalDigest(plan);
    const timer = setTimeout(() => {
      if (this.#pending?.token === token) this.#clear();
    }, APPROVAL_MS);
    timer.unref();
    this.#pending = { renderer, token, digest, plan, timer, expiresAt: this.#now() + APPROVAL_MS };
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
          owners: [...lineage.owners],
        },
      ];
    });
    return {
      token,
      expiresAt: this.#pending.expiresAt,
      changes: structuredClone(plan.settings),
      plugins: structuredClone(details),
      packs: plan.next.packs.map(({ key, pack, status }) => ({ key, pack, status })),
    };
  }
}
