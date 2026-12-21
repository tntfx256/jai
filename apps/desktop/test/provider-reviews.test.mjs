import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { providerReviews } from "../src/provider-reviews.ts";

test("explicit provider review binds artifact identity, claims and native mode without granting any official identity", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "jai-provider-review-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const sha256 = "1".repeat(64);
  const generic = {
    id: "example/provider",
    sha256,
    kind: "generic",
    billing: "api-key",
    accounts: [{ id: "example:account", identity: "example-identity" }],
    routes: [{ id: "example:model", model: "example-model", accountId: "example:account" }],
  };
  const native = {
    id: "jai/claude",
    sha256,
    kind: "native",
    mode: "api-key",
    accountId: "claude:fixture",
    command: "/usr/bin/false",
    home: "/synthetic/home",
    path: ["/usr/bin"],
    models: ["fixture-model"],
  };
  const config = join(profile, "provider-reviews.json");
  await writeFile(config, JSON.stringify([generic, native]), { mode: 0o600 });
  let keyReads = 0;
  const review = providerReviews(profile, async () => {
    keyReads++;
    return "fixture-key";
  });
  const binding = { id: generic.id, principal: "fixture-lineage", sha256 };
  const version = { source: "marketplace", manifest: { routes: ["example"] } };
  const result = review.review(binding, version);
  assert.equal(result.kind, "generic");
  assert.equal(result.policy.explicitOnly, true);
  assert.equal(result.policy.background, "never");
  assert.equal(result.routes[0].free, false);
  assert.equal(review.review({ ...binding, sha256: "2".repeat(64) }, version), undefined);
  assert.throws(
    () => review.review(binding, { ...version, manifest: { routes: ["openrouter"] } }),
    /Invalid generic/,
  );
  const nativeBinding = { ...binding, id: native.id };
  const nativeVersion = { source: "local-copy", manifest: { routes: ["claude"] } };
  const approved = review.review(nativeBinding, nativeVersion);
  assert.equal(approved.kind, "native");
  assert.equal(approved.configuration.billing, "api-key");
  assert.notEqual(approved.configuration.home, native.home);
  assert.equal(review.configuration(nativeBinding), approved.configuration);
  assert.equal(keyReads, 0);
  assert.equal(await approved.configuration.readKey(), "fixture-key");
  assert.equal(keyReads, 1);
  assert.throws(
    () => review.review(nativeBinding, { ...nativeVersion, source: "marketplace" }),
    /Invalid native/,
  );
});
