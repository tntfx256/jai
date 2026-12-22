import { createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import type {
  CatalogEntry,
  Delegation,
  MarketplaceIndex,
  RevocationDecision,
  Revocations,
  RevocationTarget,
  SignedDocument,
  Validity,
} from "@jai/plugin-api/marketplace";
import {
  digest,
  fields,
  integer,
  list,
  object,
  oneOf,
  parseJson,
  sha256,
  string,
  unique,
} from "./json.ts";
import { identifier, pluginId, version } from "./manifest.ts";
import { publisherIdentity } from "./pack.ts";

type DocumentKind = "delegation" | "index" | "revocations";
const DAY = 86_400_000;
const CLOCK_SKEW = 60_000;
const MAX_DOCUMENT = 4 * 1024 * 1024;

export function signedMessage(kind: DocumentKind, bytes: Uint8Array): Buffer {
  if (bytes.length > MAX_DOCUMENT) throw new Error("Signed document too large");
  return Buffer.concat([Buffer.from("JAI Marketplace v1\0" + kind + "\0"), bytes]);
}

export function keyId(key: KeyObject): string {
  const publicKey = key.type === "public" ? key : createPublicKey(key);
  if (publicKey.asymmetricKeyType !== "ed25519") throw new Error("Expected Ed25519 key");
  return digest(publicKey.export({ type: "spki", format: "der" }));
}

export function publicKey(value: unknown): KeyObject {
  const text = string(value, 128);
  const der = Buffer.from(text, "base64");
  if (der.toString("base64") !== text) throw new Error("Noncanonical public key");
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  if (
    key.asymmetricKeyType !== "ed25519" ||
    !key.export({ format: "der", type: "spki" }).equals(der)
  )
    throw new Error("Invalid Ed25519 public key");
  return key;
}

export function signDocument(
  kind: DocumentKind,
  bytes: Uint8Array,
  key: KeyObject,
): SignedDocument {
  keyId(key);
  return { bytes: Buffer.from(bytes), signature: sign(null, signedMessage(kind, bytes), key) };
}

function verifyDocument(kind: DocumentKind, document: SignedDocument, key: KeyObject): unknown {
  keyId(key);
  if (
    document.signature.length !== 64 ||
    !verify(null, signedMessage(kind, document.bytes), key, document.signature)
  )
    throw new Error("Invalid " + kind + " signature");
  return parseJson(document.bytes, MAX_DOCUMENT);
}

function timestamp(value: unknown): string {
  const time = string(value, 24);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(time) ||
    new Date(time).toISOString() !== time
  )
    throw new Error("Invalid timestamp");
  return time;
}

function validity(raw: Record<string, unknown>, now: number, maxAge: number): Validity {
  const issuedAt = timestamp(raw.issuedAt);
  const expiresAt = timestamp(raw.expiresAt);
  const issued = Date.parse(issuedAt);
  const expires = Date.parse(expiresAt);
  if (
    !Number.isFinite(now) ||
    issued > now + CLOCK_SKEW ||
    expires <= now ||
    expires <= issued ||
    expires - issued > maxAge
  )
    throw new Error("Signed metadata expired or outside validity");
  return { issuedAt, expiresAt };
}

/**
 * A signed document with one optional `extensions` object, for data a later app can read.
 * It is checked and then dropped, so it never reaches a returned value or the trust state.
 */
function documentFields(raw: unknown, required: readonly string[]) {
  const data = fields(raw, required, ["extensions"]);
  if (Object.hasOwn(data, "extensions")) object(data.extensions);
  return data;
}

function parseDelegation(raw: unknown, now: number): Delegation {
  const data = documentFields(raw, [
    "format",
    "root",
    "epoch",
    "key",
    "keyId",
    "scope",
    "revokedKeyIds",
    "issuedAt",
    "expiresAt",
  ]);
  if (data.format !== 1) throw new Error("Unsupported delegation format");
  const key = string(data.key, 128);
  const id = sha256(data.keyId);
  if (keyId(publicKey(key)) !== id) throw new Error("Delegation key identity mismatch");
  const scope = unique(list(data.scope, (item) => oneOf(item, ["index", "revocations"] as const)));
  const revokedKeyIds = unique(list(data.revokedKeyIds, sha256));
  if (scope.length !== 2 || revokedKeyIds.includes(id))
    throw new Error("Invalid delegation scope or revoked key");
  return {
    format: 1,
    root: sha256(data.root),
    epoch: integer(data.epoch),
    key,
    keyId: id,
    scope,
    revokedKeyIds,
    ...validity(data, now, 366 * DAY),
  };
}

export function catalogEntry(raw: unknown): CatalogEntry {
  const data = fields(raw, [
    "kind",
    "id",
    "version",
    "sha256",
    "identity",
    "size",
    "manifestSha256",
    "publisher",
    "proof",
  ]);
  const identity = publisherIdentity(data.identity);
  const proof = fields(data.proof, ["policy", "sha256"], ["continuitySha256"]);
  if (proof.policy !== identity.policy) throw new Error("Publisher policy mismatch");
  const id = pluginId(data.id);
  if (id.split("/")[0] !== identity.publisherId) throw new Error("Publisher ID mismatch");
  return {
    kind: oneOf(data.kind, ["plugin", "pack"]),
    id,
    version: version(data.version),
    sha256: sha256(data.sha256),
    identity,
    size: integer(data.size, 1, 25 * 1024 * 1024),
    manifestSha256: sha256(data.manifestSha256),
    publisher: string(data.publisher, 128),
    proof: {
      policy: identifier(proof.policy),
      sha256: sha256(proof.sha256),
      ...(proof.continuitySha256 !== undefined
        ? { continuitySha256: sha256(proof.continuitySha256) }
        : {}),
    },
  };
}

function parseIndex(raw: unknown, now: number): MarketplaceIndex {
  const data = documentFields(raw, [
    "format",
    "root",
    "epoch",
    "sequence",
    "revocations",
    "entries",
    "issuedAt",
    "expiresAt",
  ]);
  if (data.format !== 1) throw new Error("Unsupported index format");
  const floor = fields(data.revocations, ["epoch", "sequence", "sha256"]);
  return {
    format: 1,
    root: sha256(data.root),
    epoch: integer(data.epoch),
    sequence: integer(data.sequence),
    revocations: {
      epoch: integer(floor.epoch),
      sequence: integer(floor.sequence),
      sha256: sha256(floor.sha256),
    },
    entries: unique(list(data.entries, catalogEntry, 10000), versionKey),
    ...validity(data, now, 7 * DAY),
  };
}

function parseTarget(raw: unknown): RevocationTarget {
  const kind = oneOf(
    fields(raw, ["kind"], ["id", "version", "sha256", "lineageId", "keyId"]).kind,
    ["key", "publisher", "version"],
  );
  if (kind === "key") return { kind, keyId: sha256(fields(raw, ["kind", "keyId"]).keyId) };
  if (kind === "publisher")
    return { kind, lineageId: identifier(fields(raw, ["kind", "lineageId"]).lineageId) };
  const data = fields(raw, ["kind", "id", "version", "sha256"]);
  return {
    kind,
    id: pluginId(data.id),
    version: version(data.version),
    sha256: sha256(data.sha256),
  };
}
function targetKey(target: RevocationTarget): string {
  if (target.kind === "key") return "key:" + target.keyId;
  if (target.kind === "publisher") return "publisher:" + target.lineageId;
  return "version:" + versionKey(target) + ":" + target.sha256;
}
function versionKey(entry: { id: string; version: string }): string {
  return entry.id + "@" + entry.version;
}
function parseRevocations(raw: unknown, now: number): Revocations {
  const data = documentFields(raw, [
    "format",
    "root",
    "epoch",
    "sequence",
    "decisions",
    "issuedAt",
    "expiresAt",
  ]);
  if (data.format !== 1) throw new Error("Unsupported revocations format");
  return {
    format: 1,
    root: sha256(data.root),
    epoch: integer(data.epoch),
    sequence: integer(data.sequence),
    decisions: unique(
      list(
        data.decisions,
        (item) => {
          const decision = fields(item, ["target", "action", "reason"]);
          return {
            target: parseTarget(decision.target),
            action: oneOf(decision.action, ["revoke", "restore"] as const),
            reason: string(decision.reason, 2048),
          };
        },
        10000,
      ),
      (decision) => targetKey(decision.target),
    ),
    ...validity(data, now, 7 * DAY),
  };
}

export function validateMetadata(kind: DocumentKind, bytes: Uint8Array, now: number): void {
  const raw = parseJson(bytes, MAX_DOCUMENT);
  if (kind === "delegation") parseDelegation(raw, now);
  if (kind === "index") parseIndex(raw, now);
  if (kind === "revocations") parseRevocations(raw, now);
}

interface Mark {
  sequence: number;
  sha256: string;
  expiresAt: string;
}
interface SeenVersion {
  sha256: string;
  manifestSha256: string;
  identitySha256: string;
  identity: CatalogEntry["identity"];
}
/** Persist separately from any installer journal. Only an explicitly initialized profile may start empty. */
export interface TrustState {
  root: string;
  epoch: number;
  delegationSha256: string | null;
  delegationKeyId: string | null;
  delegationExpiresAt: string | null;
  revokedKeyIds: string[];
  index: Mark | null;
  revocations: Mark | null;
  decisions: Record<string, RevocationDecision>;
  versions: Record<string, SeenVersion>;
}

export function initializeTrust(root: KeyObject): TrustState {
  return {
    root: keyId(root),
    epoch: 0,
    delegationSha256: null,
    delegationKeyId: null,
    delegationExpiresAt: null,
    revokedKeyIds: [],
    index: null,
    revocations: null,
    decisions: {},
    versions: {},
  };
}

function advanceMark(
  previous: Mark | null,
  sequence: number,
  sha256: string,
  expiresAt: string,
): Mark {
  if (
    previous &&
    (sequence < previous.sequence || (sequence === previous.sequence && sha256 !== previous.sha256))
  )
    throw new Error("Signed metadata rollback or inconsistent sequence");
  return { sequence, sha256, expiresAt };
}

/** Accept an independently signed delegation; preserve prior revocations and immutable package hashes. */
export function acceptDelegation(
  root: KeyObject,
  state: TrustState,
  document: SignedDocument,
  now: number,
) {
  const delegation = parseDelegation(verifyDocument("delegation", document, root), now);
  const sha256 = digest(document.bytes);
  if (
    state.root !== keyId(root) ||
    delegation.root !== state.root ||
    delegation.epoch < state.epoch ||
    (delegation.epoch === state.epoch && sha256 !== state.delegationSha256)
  )
    throw new Error("Delegation rollback or root mismatch");
  const revokedKeyIds = [...new Set([...state.revokedKeyIds, ...delegation.revokedKeyIds])].sort();
  if (revokedKeyIds.includes(delegation.keyId)) throw new Error("Delegate key is revoked");
  const rotated = delegation.epoch > state.epoch;
  if (rotated && state.delegationKeyId && state.delegationKeyId === delegation.keyId)
    throw new Error("Rotation requires a new delegated key");
  const next: TrustState = {
    ...state,
    epoch: delegation.epoch,
    delegationSha256: sha256,
    delegationKeyId: delegation.keyId,
    delegationExpiresAt: delegation.expiresAt,
    revokedKeyIds,
    index: rotated ? null : state.index,
    revocations: rotated ? null : state.revocations,
  };
  return { state: next, delegation };
}

function delegatedKey(root: KeyObject, state: TrustState, document: SignedDocument, now: number) {
  // Reverify the exact delegation at each use, including restart and recovery.
  const accepted = acceptDelegation(root, state, document, now);
  if (accepted.state.epoch !== state.epoch)
    throw new Error("New delegation must first be accepted");
  return { delegation: accepted.delegation, key: publicKey(accepted.delegation.key) };
}

function checkEpoch(state: TrustState, data: { root: string; epoch: number }) {
  if (data.root !== state.root || data.epoch !== state.epoch)
    throw new Error("Signed metadata epoch mismatch");
}

/** Independently accept newer revocation state even when an index is stale or unavailable. */
export function acceptRevocations(
  root: KeyObject,
  state: TrustState,
  delegationDocument: SignedDocument,
  document: SignedDocument,
  now: number,
) {
  const { key } = delegatedKey(root, state, delegationDocument, now);
  const revocations = parseRevocations(verifyDocument("revocations", document, key), now);
  checkEpoch(state, revocations);
  const mark = advanceMark(
    state.revocations,
    revocations.sequence,
    digest(document.bytes),
    revocations.expiresAt,
  );
  // Normalize older ledgers that keyed version decisions without their hash. Retain every known exact decision.
  const decisions = Object.fromEntries(
    Object.values(state.decisions).map((decision) => [targetKey(decision.target), decision]),
  );
  if (state.revocations?.sha256 !== mark.sha256) {
    for (const decision of revocations.decisions) decisions[targetKey(decision.target)] = decision;
  }
  return { state: { ...state, revocations: mark, decisions }, revocations };
}

export function acceptIndex(
  root: KeyObject,
  state: TrustState,
  delegationDocument: SignedDocument,
  document: SignedDocument,
  now: number,
) {
  const { key } = delegatedKey(root, state, delegationDocument, now);
  const index = parseIndex(verifyDocument("index", document, key), now);
  checkEpoch(state, index);
  if (
    index.revocations.epoch !== state.epoch ||
    !state.revocations ||
    Date.parse(state.revocations.expiresAt) <= now ||
    state.revocations.sequence < index.revocations.sequence ||
    (state.revocations.sequence === index.revocations.sequence &&
      state.revocations.sha256 !== index.revocations.sha256)
  )
    throw new Error("Required revocation snapshot missing or inconsistent");
  const mark = advanceMark(state.index, index.sequence, digest(document.bytes), index.expiresAt);
  const versions = { ...state.versions };
  for (const entry of index.entries) {
    const version = versionKey(entry);
    const seen = versions[version];
    const identitySha256 = digest(Buffer.from(JSON.stringify(entry.identity)));
    if (
      seen &&
      (seen.sha256 !== entry.sha256 ||
        seen.manifestSha256 !== entry.manifestSha256 ||
        seen.identitySha256 !== identitySha256)
    )
      throw new Error("Catalog version changed immutable hash");
    versions[version] = {
      sha256: entry.sha256,
      manifestSha256: entry.manifestSha256,
      identitySha256,
      identity: entry.identity,
    };
  }
  return { state: { ...state, index: mark, versions }, index };
}

export function assertNotRevoked(
  state: TrustState,
  entry: Pick<CatalogEntry, "identity" | "id" | "version" | "sha256">,
) {
  if (state.revokedKeyIds.includes(entry.identity.keyId)) throw new Error("Publisher key revoked");
  const targets: RevocationTarget[] = [
    { kind: "key", keyId: entry.identity.keyId },
    { kind: "publisher", lineageId: entry.identity.lineageId },
    { kind: "version", id: entry.id, version: entry.version, sha256: entry.sha256 },
  ];
  const revoked = targets
    .map((target) => decisionFor(state, target))
    .find((decision) => decision?.action === "revoke");
  if (revoked) throw new Error("Package revoked: " + revoked.reason);
}

/** CAS token for the durable trust state used by an installation preparation. */
export function trustRevision(state: TrustState): string {
  return digest(Buffer.from(JSON.stringify(state)));
}

export function assertRememberedArtifact(state: TrustState, entry: CatalogEntry) {
  const remembered = state.versions[versionKey(entry)];
  if (
    !remembered ||
    remembered.sha256 !== entry.sha256 ||
    remembered.manifestSha256 !== entry.manifestSha256 ||
    remembered.identitySha256 !== digest(Buffer.from(JSON.stringify(entry.identity)))
  )
    throw new Error("Artifact identity or immutable catalog hash is not remembered");
}

export function assertKnownArtifact(state: TrustState, entry: CatalogEntry, now?: number) {
  assertRememberedArtifact(state, entry);
  if (
    now !== undefined &&
    (!state.delegationExpiresAt ||
      !state.index ||
      !state.revocations ||
      Date.parse(state.delegationExpiresAt) <= now ||
      Date.parse(state.index.expiresAt) <= now ||
      Date.parse(state.revocations.expiresAt) <= now)
  )
    throw new Error("Marketplace authorization metadata expired");
  assertNotRevoked(state, entry);
}

function decisionFor(state: TrustState, target: RevocationTarget) {
  const exact = state.decisions[targetKey(target)];
  if (exact || target.kind !== "version") return exact;
  const legacy = state.decisions["version:" + versionKey(target)];
  return legacy?.target.kind === "version" && legacy.target.sha256 === target.sha256
    ? legacy
    : undefined;
}

export function assertLocalArtifact(state: TrustState, id: string, version: string, hash: string) {
  const exact = decisionFor(state, { kind: "version", id, version, sha256: hash });
  if (exact?.action === "revoke") throw new Error("Package revoked: " + exact.reason);
  const known = state.versions[versionKey({ id, version })];
  if (known?.sha256 === hash)
    assertNotRevoked(state, { id, version, sha256: hash, identity: known.identity });
}
