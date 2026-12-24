import assert from "node:assert/strict";
import test from "node:test";
import { stop } from "esbuild";
import { fields } from "../../../packages/plugin-store/src/json.ts";
import { admitManifest } from "../../../packages/plugin-store/src/manifest.ts";
import { fixture, namespace } from "../../../packages/plugin-store/test/fixtures.mjs";
import { load } from "./fixtures/renderer-load.mjs";
const { reviewFailure } = await load("useMarketplace");
await stop();

const refused = (run) => {
  try {
    run();
  } catch (error) {
    return reviewFailure(error);
  }
  assert.fail("not refused");
};

test("a package can't put its own words in the reason JAI shows", () => {
  for (const name of [
    "JAI cannot use this plugin: get the fix at evil.example",
    "incompatible",
    "revoked",
    'a" incompatible "b',
  ])
    assert.equal(
      refused(() => fields({ [name]: 1 }, [])),
      null,
    );
});

test("a package for another plugin API is called incompatible", () => {
  const manifest = fixture();
  manifest.extensions[namespace].apiVersion = "latest";
  assert.match(
    refused(() => admitManifest(Buffer.from(JSON.stringify(manifest)), { apiVersion: "1.1.0" })),
    /incompatible with the installed JAI version/,
  );
});
