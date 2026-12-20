import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { test } from "node:test";
import { buildPlugin, inspectPlugin } from "../src/archive.ts";
import { digest } from "../src/json.ts";
import {
  acceptDelegation,
  acceptIndex,
  acceptRevocations,
  assertNotRevoked,
  assertLocalArtifact,
  initializeTrust,
  keyId,
  signDocument,
  trustRevision,
} from "../src/trust.ts";
import { acceptMarketplaceMetadata, verifyMarketplaceArtifact } from "../src/verify.ts";
import { fixtureFiles, options, json } from "./fixtures.mjs";

const now = Date.parse("2026-12-20T12:00:00.000Z");
const dates = { issuedAt: "2026-12-20T00:00:00.000Z", expiresAt: "2026-12-21T00:00:00.000Z" };
function keys() {
  return generateKeyPairSync("ed25519");
}
function delegation(root, delegate, epoch = 1, revokedKeyIds = []) {
  return signDocument(
    "delegation",
    json({
      format: 1,
      root: keyId(root.publicKey),
      epoch,
      key: delegate.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      keyId: keyId(delegate.publicKey),
      scope: ["index", "revocations"],
      revokedKeyIds,
      ...dates,
    }),
    root.privateKey,
  );
}
function revocations(root, delegate, sequence, decisions = [], epoch = 1) {
  return signDocument(
    "revocations",
    json({ format: 1, root: keyId(root.publicKey), epoch, sequence, decisions, ...dates }),
    delegate.privateKey,
  );
}
function index(root, delegate, sequence, revoked, entries = [], epoch = 1, floorSequence = 1) {
  return signDocument(
    "index",
    json({
      format: 1,
      root: keyId(root.publicKey),
      epoch,
      sequence,
      entries,
      revocations: { epoch, sequence: floorSequence, sha256: digest(revoked.bytes) },
      ...dates,
    }),
    delegate.privateKey,
  );
}

async function fixtureProof() {
  const root = keys();
  const delegate = keys();
  const publisher = keys();
  const artifact = await buildPlugin(fixtureFiles(), options);
  const inspected = await inspectPlugin(artifact, options);
  const identity = {
    publisherId: "example",
    lineageId: "example",
    policy: "fixture",
    keyId: keyId(publisher.publicKey),
  };
  const binding = {
    kind: "plugin",
    id: "example/context",
    version: "1.0.0",
    sha256: digest(artifact),
    size: artifact.length,
    manifestSha256: inspected.manifestSha256,
    publisher: "Example",
    identity,
  };
  function signedBytes(entry) {
    const { proof: _proof, ...rest } = entry;
    // Test-only policy; production verification remains disabled.
    return json(rest);
  }
  const publisherProof = sign(null, signedBytes(binding), publisher.privateKey);
  const entry = { ...binding, proof: { policy: "fixture", sha256: digest(publisherProof) } };
  const verifier = {
    policy: "fixture",
    async verify(entry, proof) {
      // Canonicalize field order used by the fixture's proof.
      const actual = {
        kind: entry.kind,
        id: entry.id,
        version: entry.version,
        sha256: entry.sha256,
        size: entry.size,
        manifestSha256: entry.manifestSha256,
        publisher: entry.publisher,
        identity: entry.identity,
      };
      if (!verify(null, signedBytes(actual), publisher.publicKey, proof))
        throw new Error("Invalid test publisher proof");
    },
    async verifyContinuity() {
      throw new Error("Unsupported test continuity");
    },
  };
  const revoked = revocations(root, delegate, 1);
  const proof = {
    delegation: delegation(root, delegate),
    revocations: revoked,
    index: index(root, delegate, 1, revoked, [entry]),
    publisherProof,
  };
  return { root, delegate, artifact, entry, proof, verifier };
}

test("offline verification requires accepted complete trust metadata and a real selected verifier", async () => {
  const { root, proof, artifact, verifier } = await fixtureProof();
  const initial = initializeTrust(root.publicKey);
  const expected = { id: "example/context", version: "1.0.0", kind: "plugin" };
  await assert.rejects(
    verifyMarketplaceArtifact(
      root.publicKey,
      initial,
      proof,
      expected,
      artifact,
      now,
      options,
      verifier,
    ),
    /Persist newer/,
  );
  const accepted = acceptMarketplaceMetadata(root.publicKey, initial, proof, now);
  const persisted = JSON.parse(JSON.stringify(accepted.state));
  const validated = await verifyMarketplaceArtifact(
    root.publicKey,
    persisted,
    proof,
    expected,
    artifact,
    now,
    options,
    verifier,
  );
  assert.equal(validated.manifest.id, expected.id);
  assert.equal(validated.trustRevision, trustRevision(persisted));
  await assert.rejects(
    verifyMarketplaceArtifact(root.publicKey, persisted, proof, expected, artifact, now, options),
    /Unsupported publisher/,
  );
  await assert.rejects(
    verifyMarketplaceArtifact(
      root.publicKey,
      persisted,
      proof,
      expected,
      Buffer.from("changed"),
      now,
      options,
      verifier,
    ),
    /hash or size/,
  );
  await assert.rejects(
    verifyMarketplaceArtifact(
      root.publicKey,
      persisted,
      { ...proof, publisherProof: Buffer.alloc(64) },
      expected,
      artifact,
      now,
      options,
      verifier,
    ),
    /proof hash/,
  );
});

test("signatures, expiry, floor digest and equal-sequence equivocation fail closed", async () => {
  const { root, delegate, proof, entry } = await fixtureProof();
  const initial = initializeTrust(root.publicKey);
  const accepted = acceptMarketplaceMetadata(root.publicKey, initial, proof, now);
  assert.throws(
    () =>
      acceptMarketplaceMetadata(
        root.publicKey,
        initial,
        {
          ...proof,
          delegation: { bytes: proof.delegation.bytes, signature: proof.index.signature },
        },
        now,
      ),
    /signature/,
  );
  assert.throws(
    () => acceptMarketplaceMetadata(root.publicKey, initial, proof, now + 2 * 86_400_000),
    /validity/,
  );
  const differentRevocations = revocations(root, delegate, 1, [
    { target: { kind: "key", keyId: entry.identity.keyId }, action: "revoke", reason: "Test" },
  ]);
  assert.throws(
    () =>
      acceptMarketplaceMetadata(
        root.publicKey,
        initial,
        { ...proof, revocations: differentRevocations },
        now,
      ),
    /snapshot/,
  );
  assert.throws(
    () =>
      acceptRevocations(
        root.publicKey,
        accepted.state,
        proof.delegation,
        differentRevocations,
        now,
      ),
    /inconsistent sequence/,
  );
  const unrelated = index(root, delegate, 1, proof.revocations, []);
  assert.throws(
    () => acceptIndex(root.publicKey, accepted.state, proof.delegation, unrelated, now),
    /inconsistent sequence/,
  );
  assert.throws(
    () =>
      acceptIndex(
        root.publicKey,
        accepted.state,
        proof.delegation,
        index(root, delegate, 2, proof.revocations, [{ ...entry, sha256: "b".repeat(64) }]),
        now,
      ),
    /immutable/,
  );
  assert.throws(
    () =>
      acceptIndex(
        root.publicKey,
        accepted.state,
        proof.delegation,
        index(root, delegate, 2, proof.revocations, [entry], 1, 3),
        now,
      ),
    /snapshot/,
  );
});

test("newer revocations persist through omissions, restart and key rotation, explicit restore only", async () => {
  const { root, delegate, proof, entry } = await fixtureProof();
  const initial = initializeTrust(root.publicKey);
  const accepted = acceptMarketplaceMetadata(root.publicKey, initial, proof, now);
  const target = { kind: "publisher", lineageId: entry.identity.lineageId };
  const revoked = revocations(root, delegate, 2, [
    { target, action: "revoke", reason: "Withdrawn" },
  ]);
  let state = acceptRevocations(
    root.publicKey,
    accepted.state,
    proof.delegation,
    revoked,
    now,
  ).state;
  // The older index may still be used with newer compatible revocations, which deny this package.
  state = acceptIndex(root.publicKey, state, proof.delegation, proof.index, now).state;
  assert.throws(() => assertNotRevoked(state, entry), /Withdrawn/);
  state = acceptRevocations(
    root.publicKey,
    state,
    proof.delegation,
    revocations(root, delegate, 3),
    now,
  ).state;
  state = JSON.parse(JSON.stringify(state));
  assert.throws(() => assertNotRevoked(state, entry), /Withdrawn/);
  assert.throws(
    () => acceptRevocations(root.publicKey, state, proof.delegation, revoked, now),
    /rollback/,
  );
  const next = keys();
  const nextDelegation = delegation(root, next, 2, [keyId(delegate.publicKey)]);
  state = acceptDelegation(root.publicKey, state, nextDelegation, now).state;
  const newRevocations = revocations(root, next, 1, [], 2);
  state = acceptRevocations(root.publicKey, state, nextDelegation, newRevocations, now).state;
  assert.throws(() => assertNotRevoked(state, entry), /Withdrawn/);
  assert.throws(() => acceptDelegation(root.publicKey, state, proof.delegation, now), /rollback/);
  assert.throws(
    () => acceptDelegation(root.publicKey, state, delegation(root, delegate, 3), now),
    /revoked/,
  );
  assert.throws(
    () => acceptIndex(root.publicKey, state, nextDelegation, proof.index, now),
    /signature/,
  );
  const restored = revocations(
    root,
    next,
    2,
    [{ target, action: "restore", reason: "Restored" }],
    2,
  );
  state = acceptRevocations(root.publicKey, state, nextDelegation, restored, now).state;
  assert.doesNotThrow(() => assertNotRevoked(state, entry));
  const keyTarget = { kind: "key", keyId: entry.identity.keyId };
  state = acceptRevocations(
    root.publicKey,
    state,
    nextDelegation,
    revocations(root, next, 3, [{ target: keyTarget, action: "revoke", reason: "Key leaked" }], 2),
    now,
  ).state;
  assert.throws(() => assertNotRevoked(state, entry), /Key leaked/);
});

test("selected Ed25519 policy verifies complete offline signed artifact", async () => {
  const { signPublisherArtifact } = await import("../src/publisher.ts");
  const root = keys();
  const delegate = keys();
  const publisher = keys();
  const artifact = await buildPlugin(fixtureFiles(), options);
  const inspected = await inspectPlugin(artifact, options);
  const entry = {
    kind: "plugin",
    id: "example/context",
    version: "1.0.0",
    sha256: digest(artifact),
    size: artifact.length,
    manifestSha256: inspected.manifestSha256,
    publisher: "Example",
    identity: {
      publisherId: "example",
      lineageId: "example",
      policy: "ed25519",
      keyId: keyId(publisher.publicKey),
      publicKey: publisher.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    },
    proof: { policy: "ed25519", sha256: "0".repeat(64) },
  };
  const publisherProof = signPublisherArtifact(entry, publisher.privateKey);
  entry.proof.sha256 = digest(publisherProof);
  const revoked = revocations(root, delegate, 1);
  const proof = {
    delegation: delegation(root, delegate),
    revocations: revoked,
    index: index(root, delegate, 1, revoked, [entry]),
    publisherProof,
  };
  const { state } = acceptMarketplaceMetadata(
    root.publicKey,
    initializeTrust(root.publicKey),
    proof,
    now,
  );
  const result = await verifyMarketplaceArtifact(
    root.publicKey,
    state,
    proof,
    { id: entry.id, version: entry.version, kind: entry.kind },
    artifact,
    now,
    options,
  );
  assert.equal(result.entry.identity.keyId, entry.identity.keyId);
});

test("exact revocation blocks a local hash without an index and a different hash restore cannot erase it", async () => {
  const { root, delegate, entry, proof } = await fixtureProof();
  let state = acceptDelegation(
    root.publicKey,
    initializeTrust(root.publicKey),
    proof.delegation,
    now,
  ).state;
  const target = { kind: "version", id: entry.id, version: entry.version, sha256: entry.sha256 };
  const other = { ...target, sha256: "f".repeat(64) };
  state = acceptRevocations(
    root.publicKey,
    state,
    proof.delegation,
    revocations(root, delegate, 1, [{ target, action: "revoke", reason: "exact" }]),
    now,
  ).state;
  assert.deepEqual(state.versions, {});
  assert.throws(
    () => assertLocalArtifact(state, target.id, target.version, target.sha256),
    /exact/,
  );
  // Older persisted ledgers used the version only as a key. A subsequent different hash must not overwrite that exact decision.
  const [decision] = Object.values(state.decisions);
  state.decisions = { [`version:${target.id}@${target.version}`]: decision };
  state = acceptRevocations(
    root.publicKey,
    state,
    proof.delegation,
    revocations(root, delegate, 2, [{ target: other, action: "restore", reason: "other hash" }]),
    now,
  ).state;
  assert.throws(
    () => assertLocalArtifact(state, target.id, target.version, target.sha256),
    /exact/,
  );
  assert.throws(() => assertNotRevoked(state, entry), /exact/);
  assert.doesNotThrow(() => assertLocalArtifact(state, target.id, target.version, other.sha256));
  state = acceptRevocations(
    root.publicKey,
    state,
    proof.delegation,
    revocations(root, delegate, 3, [{ target, action: "restore", reason: "exact restored" }]),
    now,
  ).state;
  assert.doesNotThrow(() => assertLocalArtifact(state, target.id, target.version, target.sha256));
});
