import assert from "node:assert/strict";
import test from "node:test";
import { assertCleanSlateInventory, releaseMac } from "../scripts/release-mac.mjs";
import { nestedCode } from "../scripts/mac-signing.mjs";
import { appFixture, fakeSigner, DEVELOPER_ID } from "./fixtures/mac-signing.mjs";
import path from "node:path";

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
  assert.doesNotThrow(() => assertCleanSlateInventory({ packages: required }));
  for (const name of ["@jai/providers", "@tntfx/jai-core", "@jai/memory-plugin"])
    assert.throws(
      () => assertCleanSlateInventory({ packages: [...required, { name }] }),
      /bundles plugin/,
    );
  assert.throws(() => assertCleanSlateInventory({ packages: required.slice(0, 2) }), /missing/);
});
