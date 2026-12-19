import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { artifactInventory } from "../scripts/artifact-inventory.mjs";

test("artifact inventory requires the copied dependency license", async (t) => {
  const app = await mkdtemp(path.join(tmpdir(), "jai-inventory-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  const resources = path.join(app, "Contents", "Resources");
  const dep = path.join(resources, "app", "node_modules", "fixture");
  await mkdir(dep, { recursive: true });
  await writeFile(path.join(resources, "THIRD_PARTY_NOTICES.md"), "notice");
  await writeFile(
    path.join(dep, "package.json"),
    JSON.stringify({ name: "fixture", version: "1", license: "MIT" }),
  );
  await assert.rejects(artifactInventory(app), /Missing package license/);
  await writeFile(path.join(dep, "LICENSE"), "fixture license");
  const inventory = await artifactInventory(app);
  assert.equal(inventory.packages[0].name, "fixture");
  assert.equal(inventory.licenses.length, 2);
  assert.equal(inventory.licenses[0].sha256.length, 64);
  await writeFile(
    path.join(dep, "package.json"),
    JSON.stringify({ name: "fixture", version: "1", license: "UNLICENSED" }),
  );
  await assert.rejects(artifactInventory(app), /Unreviewed license/);

  // First-party @tntfx/jai-* packages are covered by the app-level JAI license.
  await writeFile(
    path.join(dep, "package.json"),
    JSON.stringify({ name: "fixture", version: "1", license: "MIT" }),
  );
  const firstParty = path.join(resources, "app", "node_modules", "@tntfx", "jai-core");
  await mkdir(firstParty, { recursive: true });
  await writeFile(
    path.join(firstParty, "package.json"),
    JSON.stringify({ name: "@tntfx/jai-core", version: "0.1.0", license: "Apache-2.0" }),
  );
  const withFirstParty = await artifactInventory(app);
  assert.ok(withFirstParty.packages.some((pkg) => pkg.name === "@tntfx/jai-core"));
});
