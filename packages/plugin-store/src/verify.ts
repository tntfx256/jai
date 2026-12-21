import type { KeyObject } from "node:crypto";
import type {
  CatalogEntry,
  MarketplaceIndex,
  OfflineMarketplaceProof,
  PublisherIdentity,
} from "@jai/plugin-api/marketplace";
import { inspectPlugin } from "./archive.ts";
import { digest } from "./json.ts";
import type { AdmissionOptions } from "./manifest.ts";
import { parsePack } from "./pack.ts";
import { ed25519PublisherVerifier } from "./publisher.ts";
import {
  acceptDelegation,
  acceptIndex,
  acceptRevocations,
  assertNotRevoked,
  trustRevision,
  type TrustState,
} from "./trust.ts";

export interface PublisherVerifier {
  readonly policy: string;
  /** Verify a detached publisher proof tied to every field in this entry, including id/version/hash/identity. */
  verify(entry: Readonly<CatalogEntry>, proof: Uint8Array): Promise<void>;
  /** Prove continuity under the actual supported policies with explicit scoped authorization. */
  verifyContinuity(
    previous: Readonly<PublisherIdentity>,
    next: Readonly<PublisherIdentity>,
    entry: Readonly<CatalogEntry>,
    proof: Uint8Array,
  ): Promise<void>;
}

type MetadataProof = Omit<OfflineMarketplaceProof, "publisherProof">;

export function acceptMarketplaceMetadata(
  root: KeyObject,
  previous: TrustState,
  proof: MetadataProof,
  now: number,
): { state: TrustState; index: MarketplaceIndex } {
  const delegation = acceptDelegation(root, previous, proof.delegation, now);
  const revocations = acceptRevocations(
    root,
    delegation.state,
    proof.delegation,
    proof.revocations,
    now,
  );
  return acceptIndex(root, revocations.state, proof.delegation, proof.index, now);
}

/** Offline and online entry verification share the same full signed metadata path. */
export async function verifyMarketplaceArtifact(
  root: KeyObject,
  state: TrustState,
  proof: OfflineMarketplaceProof,
  expected: { id: string; version: string; kind: "plugin" | "pack" },
  payload: Uint8Array,
  now: number,
  admission: AdmissionOptions,
  verifier: PublisherVerifier = ed25519PublisherVerifier,
) {
  if (payload.length > 25 * 1024 * 1024) throw new Error("Artifact exceeds size limit");
  payload = Buffer.from(payload);
  state = structuredClone(state);
  // Require the caller to have accepted and persisted current metadata first. No silent reset on failure.
  const accepted = acceptMarketplaceMetadata(root, state, proof, now);
  if (trustRevision(accepted.state) !== trustRevision(state))
    throw new Error("Persist newer signed trust state before artifact verification");
  const entry = accepted.index.entries.find(
    (item) =>
      item.id === expected.id && item.version === expected.version && item.kind === expected.kind,
  );
  if (!entry) throw new Error("Artifact absent from signed catalog");
  assertNotRevoked(state, entry);
  if (payload.length !== entry.size || digest(payload) !== entry.sha256)
    throw new Error("Artifact hash or size mismatch");
  if (
    proof.publisherProof.length > 1024 * 1024 ||
    digest(proof.publisherProof) !== entry.proof.sha256
  )
    throw new Error("Publisher proof hash mismatch");
  if (!verifier || verifier.policy !== entry.identity.policy)
    throw new Error("Unsupported publisher verification policy");
  await verifier.verify(structuredClone(entry), Buffer.from(proof.publisherProof));
  if (entry.kind === "plugin") {
    const inspected = await inspectPlugin(payload, admission);
    if (
      inspected.manifestSha256 !== entry.manifestSha256 ||
      inspected.manifest.id !== entry.id ||
      inspected.manifest.version !== entry.version ||
      inspected.manifest.publisher !== entry.publisher
    )
      throw new Error("Plugin manifest does not match signed catalog");
    if (!inspected.compatible) throw new Error("Plugin is unavailable for this API version");
    return {
      kind: "plugin" as const,
      entry,
      manifest: inspected.manifest,
      inventory: inspected.inventory,
      trustRevision: trustRevision(state),
    };
  }
  const pack = parsePack(payload);
  if (
    pack.source !== "marketplace" ||
    digest(payload) !== entry.manifestSha256 ||
    pack.id !== entry.id ||
    pack.version !== entry.version
  )
    throw new Error("Pack does not match signed catalog");
  return { kind: "pack" as const, entry, pack, trustRevision: trustRevision(state) };
}
