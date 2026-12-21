import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { digest } from "../src/json.ts";
import {
  ed25519PublisherVerifier,
  signPublisherArtifact,
  signPublisherContinuity,
} from "../src/publisher.ts";
import { keyId, catalogEntry } from "../src/trust.ts";

function identity(keys, lineageId = "example-lineage") {
  return {
    publisherId: "example",
    lineageId,
    policy: "ed25519",
    keyId: keyId(keys.publicKey),
    publicKey: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}
function entry(keys, version) {
  const value = {
    id: "example/context",
    kind: "plugin",
    version,
    sha256: "a".repeat(64),
    size: 100,
    manifestSha256: "b".repeat(64),
    publisher: "Example",
    identity: identity(keys),
    proof: { policy: "ed25519", sha256: "0".repeat(64) },
  };
  const proof = signPublisherArtifact(value, keys.privateKey);
  value.proof.sha256 = digest(proof);
  return { entry: catalogEntry(value), proof };
}

test("Ed25519 publisher proof binds exact artifact and registered key", async () => {
  const keys = generateKeyPairSync("ed25519");
  const signed = entry(keys, "1.0.0");
  await ed25519PublisherVerifier.verify(signed.entry, signed.proof);
  assert.deepEqual(signed.proof, signPublisherArtifact(signed.entry, keys.privateKey));
  for (const changed of [
    { ...signed.entry, version: "1.0.1" },
    { ...signed.entry, sha256: "c".repeat(64) },
    { ...signed.entry, publisher: "Other" },
    { ...signed.entry, identity: identity(generateKeyPairSync("ed25519")) },
  ])
    await assert.rejects(ed25519PublisherVerifier.verify(changed, signed.proof));
  assert.throws(() =>
    catalogEntry({ ...signed.entry, identity: { ...signed.entry.identity, publicKey: "AAAA" } }),
  );
});

test("rotation must be signed by both identities and scoped to the immutable target", async () => {
  const old = generateKeyPairSync("ed25519");
  const next = generateKeyPairSync("ed25519");
  const previous = identity(old);
  const updated = entry(next, "2.0.0");
  const proof = signPublisherContinuity(previous, updated.entry, old.privateKey, next.privateKey);
  updated.entry.proof.continuitySha256 = digest(proof);
  await ed25519PublisherVerifier.verifyContinuity(
    previous,
    updated.entry.identity,
    updated.entry,
    proof,
  );
  assert.deepEqual(
    proof,
    signPublisherContinuity(previous, updated.entry, old.privateKey, next.privateKey),
  );
  await assert.rejects(
    ed25519PublisherVerifier.verifyContinuity(
      previous,
      updated.entry.identity,
      { ...updated.entry, version: "2.0.1" },
      proof,
    ),
  );
  const wrong = Buffer.from(proof);
  wrong[80] ^= 1;
  await assert.rejects(
    ed25519PublisherVerifier.verifyContinuity(
      previous,
      updated.entry.identity,
      { ...updated.entry, proof: { ...updated.entry.proof, continuitySha256: digest(wrong) } },
      wrong,
    ),
  );
  assert.throws(() =>
    signPublisherContinuity(
      identity(old, "another-lineage"),
      updated.entry,
      old.privateKey,
      next.privateKey,
    ),
  );
  await assert.rejects(
    ed25519PublisherVerifier.verifyContinuity(
      { ...previous, policy: "sigstore" },
      updated.entry.identity,
      updated.entry,
      proof,
    ),
  );
});
