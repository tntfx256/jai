import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { stagePlugin } from "../../plugin-store/src/archive.ts";
import { digest } from "../../plugin-store/src/json.ts";
import { initializeTrust, keyId, signDocument } from "../../plugin-store/src/trust.ts";
import { signPublisherArtifact } from "../../plugin-store/src/publisher.ts";
import {
  acceptMarketplaceMetadata,
  verifyMarketplaceArtifact,
} from "../../plugin-store/src/verify.ts";

/** Build an isolated synthetic trust root, signed catalog, and detached proofs for exact archives. */
export function signedFixtureCatalog(artifacts, { lineageId = "fixture" } = {}) {
  const root = generateKeyPairSync("ed25519"),
    delegate = generateKeyPairSync("ed25519"),
    publisher = generateKeyPairSync("ed25519");
  const now = Date.now(),
    dates = {
      issuedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 180_000).toISOString(),
    };
  const json = (value) => Buffer.from(JSON.stringify(value));
  const rootId = keyId(root.publicKey);
  const delegation = signDocument(
    "delegation",
    json({
      format: 1,
      root: rootId,
      epoch: 1,
      key: delegate.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      keyId: keyId(delegate.publicKey),
      scope: ["index", "revocations"],
      revokedKeyIds: [],
      ...dates,
    }),
    root.privateKey,
  );
  const revocations = signDocument(
    "revocations",
    json({ format: 1, root: rootId, epoch: 1, sequence: 1, decisions: [], ...dates }),
    delegate.privateKey,
  );
  const members = artifacts.map((artifact) => {
    const entry = {
      kind: "plugin",
      id: artifact.inspected.manifest.id,
      version: artifact.inspected.manifest.version,
      sha256: artifact.inspected.sha256,
      manifestSha256: artifact.inspected.manifestSha256,
      size: artifact.bytes.length,
      publisher: artifact.inspected.manifest.publisher,
      identity: {
        publisherId: artifact.inspected.manifest.id.split("/")[0],
        lineageId,
        policy: "ed25519",
        keyId: keyId(publisher.publicKey),
        publicKey: publisher.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      },
      proof: { policy: "ed25519", sha256: "0".repeat(64) },
    };
    const publisherProof = signPublisherArtifact(entry, publisher.privateKey);
    entry.proof.sha256 = digest(publisherProof);
    return { artifact, entry, publisherProof };
  });
  const index = signDocument(
    "index",
    json({
      format: 1,
      root: rootId,
      epoch: 1,
      sequence: 1,
      revocations: { epoch: 1, sequence: 1, sha256: digest(revocations.bytes) },
      entries: members.map(({ entry }) => entry),
      ...dates,
    }),
    delegate.privateKey,
  );
  const metadata = { delegation, index, revocations };
  return {
    root: root.publicKey,
    now,
    metadata,
    members: members.map(({ artifact, entry, publisherProof }) => ({
      artifact,
      entry,
      proof: { ...metadata, publisherProof },
    })),
  };
}

/** Stage an actual archive only after exercising its Ed25519 delegation and publisher proof. */
export async function stageVerifiedFixture(artifact, admission, dir) {
  const {
    root,
    now,
    members: [{ entry, proof }],
  } = signedFixtureCatalog([artifact]);
  const accepted = acceptMarketplaceMetadata(root, initializeTrust(root), proof, now);
  const verified = await verifyMarketplaceArtifact(
    root,
    accepted.state,
    proof,
    entry,
    artifact.bytes,
    now,
    admission,
  );
  assert.equal(verified.kind, "plugin");
  const staged = await stagePlugin(artifact.bytes, admission, dir);
  const binding = {
    id: staged.manifest.id,
    version: staged.manifest.version,
    principal: "fixture-lineage",
    sha256: staged.sha256,
    cwd: dir,
    entry: join(staged.directory, staged.manifest.entry),
    environment: { HOME: dir, TMPDIR: dir },
  };
  return binding;
}
