import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { keyId } from "@jai/plugin-store/trust";
import { readMarketplaceConfig, isOfficialPublisher } from "../src/marketplace-config.ts";

test("packaged Marketplace pins an explicit Ed25519 root and official publisher, local loopback stays source-only", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "jai-public-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "marketplace.json");
  const root = generateKeyPairSync("ed25519").publicKey,
    publisher = generateKeyPairSync("ed25519").publicKey;
  const valid = {
    origin: "https://jai.example",
    rootPublicKey: root.export({ format: "der", type: "spki" }).toString("base64"),
    officialPublisher: { id: "jai", lineage: "release", keyIds: [keyId(publisher)] },
  };
  const write = (value) => writeFile(file, JSON.stringify(value));
  await write(valid);
  const config = readMarketplaceConfig(file, false);
  assert.equal(config.origin.origin, valid.origin);
  assert.equal(keyId(config.root), keyId(root));
  const identity = {
    policy: "ed25519",
    publisherId: "jai",
    lineageId: "release",
    keyId: keyId(publisher),
  };
  assert.equal(isOfficialPublisher(config, identity), true);
  assert.equal(isOfficialPublisher(config, { ...identity, publisherId: "other" }), false);
  assert.equal(isOfficialPublisher(config, { ...identity, keyId: keyId(root) }), false);
  assert.equal(
    isOfficialPublisher(config, { ...identity, keyId: keyId(root) }, [keyId(publisher)]),
    true,
  );
  assert.equal(
    isOfficialPublisher(config, { ...identity, lineageId: "other", keyId: keyId(root) }, [
      keyId(publisher),
    ]),
    false,
  );
  await write({ ...valid, origin: "http://127.0.0.1:3210" });
  assert.throws(() => readMarketplaceConfig(file, false), /Invalid Marketplace origin/);
  assert.ok(readMarketplaceConfig(file, true));
  await write({ ...valid, origin: "https://example.test/path" });
  assert.throws(() => readMarketplaceConfig(file, true), /Invalid Marketplace origin/);
  await write({
    ...valid,
    rootPublicKey: generateKeyPairSync("x25519")
      .publicKey.export({ type: "spki", format: "der" })
      .toString("base64"),
  });
  assert.throws(() => readMarketplaceConfig(file, false), /Ed25519/);
});
