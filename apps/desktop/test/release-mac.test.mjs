import assert from "node:assert/strict";
import test from "node:test";
import {
  assertCleanSlateInventory,
  releaseMac,
  validateReleaseMarketplace,
} from "../scripts/release-mac.mjs";
import { nestedCode } from "../scripts/mac-signing.mjs";
import { appFixture, fakeSigner, DEVELOPER_ID } from "./fixtures/mac-signing.mjs";
import path from "node:path";
import { generateKeyPairSync, createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";

async function setup(t, options = {}) {
  const { app, root } = await appFixture(t);
  const { run, calls } = fakeSigner({ app, identity: DEVELOPER_ID, ...options });
  return {
    app,
    identity: DEVELOPER_ID.name,
    notaryProfile: "fixture",
    archive: path.join(root, "JAI.zip"),
    run,
    calls,
  };
}

test("release signing rejects invalid inputs before executing commands", async (t) => {
  const options = await setup(t);
  await assert.rejects(releaseMac({ ...options, identity: "Apple Development: Example" }));
  assert.equal(options.calls.length, 0);
});

test("release shares the development signing inventory with secure timestamps, then notarizes and staples before making the final ZIP", async (t) => {
  const options = await setup(t);
  await releaseMac(options);
  const { calls, app } = options;
  const signs = calls.filter((call) => call.includes("--sign"));
  assert.deepEqual(
    signs.map((call) => call.at(-1)),
    [...(await nestedCode(app)), app],
  );
  for (const call of signs) {
    assert.deepEqual(call.slice(1, 7), [
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--sign",
      DEVELOPER_ID.sha1,
    ]);
    assert.ok(!call.includes("--deep"));
  }
  const submit = calls.findIndex((call) => call.includes("submit"));
  const staple = calls.findIndex((call) => call.includes("staple"));
  const validate = calls.findIndex((call) => call.includes("validate"));
  assert.ok(submit < staple && staple < validate);
  assert.equal(calls.at(-1)[0], "/usr/bin/ditto");
});

test("notary failure stops release before stapling", async (t) => {
  const options = await setup(t);
  await assert.rejects(
    releaseMac({
      ...options,
      run: async (file, args, config) => {
        if (args.includes("submit")) throw Error("notary failed");
        return options.run(file, args, config);
      },
    }),
    /notary failed/,
  );
  assert.ok(!options.calls.some((call) => call.includes("staple")));
});

test("a completed but rejected notary submission never staples", async (t) => {
  const options = await setup(t, { notaryStatus: "Invalid" });
  await assert.rejects(releaseMac(options), /did not accept/);
  assert.ok(!options.calls.some((call) => call.includes("staple")));
});

test("Clean Slate release inventory refuses compatibility and bundled plugin code", () => {
  const required = [
    "@jai/core-host",
    "@jai/plugin-store",
    "@jai/plugin-host",
    "@jai/native-shell",
    "@jai/account-auth",
  ].map((name) => ({
    name,
  }));
  const production = {
    packages: required,
    code: { fixture: false, dependencies: [] },
    content: [{}],
  };
  assert.doesNotThrow(() => assertCleanSlateInventory(production));
  assert.throws(() => assertCleanSlateInventory({ packages: required }), /complete code inventory/);
  assert.throws(
    () => assertCleanSlateInventory({ ...production, code: { fixture: true } }),
    /production payload/,
  );
  for (const name of ["@jai/providers", "@tntfx/jai-core", "@jai/memory-plugin"])
    assert.throws(
      () => assertCleanSlateInventory({ packages: [...required, { name }] }),
      /bundles plugin/,
    );
  assert.throws(() => assertCleanSlateInventory({ packages: required.slice(0, 2) }), /missing/);
});

test("production release refuses fixture origins and unapproved public trust configuration", async (t) => {
  const { root } = await appFixture(t);
  const filename = path.join(root, "marketplace.json");
  const key = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
  const pin = createHash("sha256").update(key).digest("hex");
  const config = {
    origin: "https://127.0.0.1:9",
    rootPublicKey: key.toString("base64"),
    officialPublisher: { id: "jai", lineage: "test", keyIds: [pin] },
  };
  await writeFile(filename, JSON.stringify(config));
  const hash = await validateReleaseMarketplace(filename, true);
  await assert.rejects(validateReleaseMarketplace(filename, false, hash), /approved/);
  await writeFile(filename, JSON.stringify({ ...config, origin: "https://jai.tntfx.io" }));
  await assert.rejects(validateReleaseMarketplace(filename, false, hash), /approved/);
  const approved = await validateReleaseMarketplace(filename, true);
  assert.equal(await validateReleaseMarketplace(filename, false, approved), approved);
});
