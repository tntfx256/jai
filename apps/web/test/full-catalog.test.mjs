import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { artifactPath, metadataPath, publisherProofPath } from "@jai/plugin-api/marketplace-paths";
import { digest } from "@jai/plugin-store/json";
import { signPublisherArtifact } from "@jai/plugin-store/publisher";
import { keyId, signDocument } from "@jai/plugin-store/trust";
import { buildPublicPlugins } from "../../../plugins/jai/build-public-plugins.mjs";
import { officialPacks } from "../../../plugins/jai/official-packs.mjs";
import { buildCatalog } from "../src/catalog.ts";

const json = (value) => Buffer.from(JSON.stringify(value));

test("all fifteen launch packages and both official packs build a fully signed fixture Marketplace", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "jai-full-marketplace-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, "signed");
  const output = join(directory, "site");
  const root = generateKeyPairSync("ed25519"),
    delegate = generateKeyPairSync("ed25519"),
    publisher = generateKeyPairSync("ed25519");
  const rootId = keyId(root.publicKey);
  const now = Date.now();
  const dates = {
    issuedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  };
  const identity = {
    publisherId: "jai",
    lineageId: "fixture",
    policy: "ed25519",
    keyId: keyId(publisher.publicKey),
    publicKey: publisher.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const write = async (path, bytes) => {
    const filename = join(input, path.slice(1));
    await mkdir(dirname(filename), { recursive: true });
    await writeFile(filename, bytes);
  };
  const signEntry = async (kind, id, version, bytes, manifestSha256) => {
    const entry = {
      kind,
      id,
      version,
      sha256: digest(bytes),
      size: bytes.length,
      manifestSha256,
      publisher: "JAI",
      identity,
      proof: { policy: "ed25519", sha256: "0".repeat(64) },
    };
    const proof = signPublisherArtifact(entry, publisher.privateKey);
    entry.proof.sha256 = digest(proof);
    await write(artifactPath(entry), bytes);
    await write(publisherProofPath(entry), proof);
    return entry;
  };
  const admission = { apiVersion: "1.0.0" };
  const artifacts = await buildPublicPlugins(admission);
  const members = [];
  const entries = [];
  const reproducible = await buildPublicPlugins(admission);
  for (const [i, { bytes, inspected }] of artifacts.entries()) {
    assert.deepEqual(bytes, reproducible[i].bytes);
    const manifest = inspected.manifest;
    const entry = await signEntry(
      "plugin",
      manifest.id,
      manifest.version,
      bytes,
      inspected.manifestSha256,
    );
    members.push({ entry, manifest });
    entries.push(entry);
  }
  for (const { pack, bytes } of officialPacks(members))
    entries.push(await signEntry("pack", pack.id, pack.version, bytes, digest(bytes)));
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
  const index = signDocument(
    "index",
    json({
      format: 1,
      root: rootId,
      epoch: 1,
      sequence: 1,
      revocations: { epoch: 1, sequence: 1, sha256: digest(revocations.bytes) },
      entries,
      ...dates,
    }),
    delegate.privateKey,
  );
  for (const [kind, value] of Object.entries({ delegation, revocations, index })) {
    await write(metadataPath(kind, "json"), value.bytes);
    await write(metadataPath(kind, "sig"), value.signature);
  }
  const listings = await buildCatalog({
    input,
    output,
    root: root.publicKey,
    now,
    admission,
    mode: "fixture",
  });
  assert.equal(listings.filter(({ kind }) => kind === "plugin").length, 15);
  assert.deepEqual(
    listings.filter(({ kind }) => kind === "pack").map(({ pack }) => pack.members.length),
    [7, 12],
  );
  assert.ok(listings.every(({ entry }) => !["jai/claude", "jai/antigravity"].includes(entry.id)));
  for (const entry of entries)
    assert.equal(digest(await readFile(join(output, artifactPath(entry).slice(1)))), entry.sha256);
});
