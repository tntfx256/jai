import { sign, verify, type KeyObject } from "node:crypto";
import type { CatalogEntry, PublisherIdentity } from "@jai/plugin-api/marketplace";
import { digest } from "./json.ts";
import { sameIdentity } from "./pack.ts";
import { keyId, publicKey } from "./trust.ts";
import type { PublisherVerifier } from "./verify.ts";

function identityFields(identity: Readonly<PublisherIdentity>) {
  return [
    identity.publisherId,
    identity.lineageId,
    identity.policy,
    identity.keyId,
    identity.publicKey,
  ];
}
function identityKey(identity: Readonly<PublisherIdentity>) {
  if (identity.policy !== "ed25519" || !identity.publicKey)
    throw new Error("Unsupported publisher identity");
  const key = publicKey(identity.publicKey);
  if (keyId(key) !== identity.keyId) throw new Error("Publisher key identity mismatch");
  return key;
}
function binding(entry: Readonly<CatalogEntry>) {
  if (entry.id.split("/")[0] !== entry.identity.publisherId)
    throw new Error("Publisher ID mismatch");
  return [
    entry.kind,
    entry.id,
    entry.version,
    entry.sha256,
    entry.size,
    entry.manifestSha256,
    entry.publisher,
    identityFields(entry.identity),
  ];
}
function message(kind: "artifact" | "continuity", value: unknown): Buffer {
  return Buffer.from("JAI Marketplace v1\0publisher-" + kind + "\0" + JSON.stringify(value));
}
function artifactMessage(entry: Readonly<CatalogEntry>) {
  return message("artifact", binding(entry));
}
function continuityMessage(previous: Readonly<PublisherIdentity>, entry: Readonly<CatalogEntry>) {
  const next = entry.identity;
  if (
    sameIdentity(previous, next) ||
    previous.publisherId !== next.publisherId ||
    previous.lineageId !== next.lineageId ||
    previous.policy !== next.policy
  )
    throw new Error("Publisher transition changes identity lineage or verification policy");
  return message("continuity", [identityFields(previous), binding(entry)]);
}

function matchingKey(identity: Readonly<PublisherIdentity>, privateKey: KeyObject) {
  if (keyId(identityKey(identity)) !== keyId(privateKey))
    throw new Error("Signing key does not match publisher");
}

/** The catalog binds the proof hash; the proof signs the immutable artifact declaration and identity. */
export function signPublisherArtifact(
  entry: Readonly<CatalogEntry>,
  privateKey: KeyObject,
): Buffer {
  matchingKey(entry.identity, privateKey);
  return sign(null, artifactMessage(entry), privateKey);
}

/** Scope rotation to the exact target artifact. Both the previous and next keys authorize it. */
export function signPublisherContinuity(
  previous: Readonly<PublisherIdentity>,
  entry: Readonly<CatalogEntry>,
  previousKey: KeyObject,
  nextKey: KeyObject,
): Buffer {
  matchingKey(previous, previousKey);
  matchingKey(entry.identity, nextKey);
  const bytes = continuityMessage(previous, entry);
  return Buffer.concat([sign(null, bytes, previousKey), sign(null, bytes, nextKey)]);
}

export const ed25519PublisherVerifier: PublisherVerifier = {
  policy: "ed25519",
  async verify(entry, proof) {
    if (
      entry.proof.policy !== "ed25519" ||
      proof.length !== 64 ||
      digest(proof) !== entry.proof.sha256 ||
      !verify(null, artifactMessage(entry), identityKey(entry.identity), proof)
    )
      throw new Error("Invalid Ed25519 publisher proof");
  },
  async verifyContinuity(previous, next, entry, proof) {
    if (
      !sameIdentity(next, entry.identity) ||
      proof.length !== 128 ||
      !entry.proof.continuitySha256 ||
      digest(proof) !== entry.proof.continuitySha256
    )
      throw new Error("Missing or inconsistent publisher continuity proof");
    const bytes = continuityMessage(previous, entry);
    if (
      !verify(null, bytes, identityKey(previous), proof.subarray(0, 64)) ||
      !verify(null, bytes, identityKey(next), proof.subarray(64))
    )
      throw new Error("Invalid publisher continuity signatures");
  },
};
