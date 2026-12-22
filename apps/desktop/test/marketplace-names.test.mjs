// The Marketplace names an official package before it is installed from a fixed table (renderer/src/mac/marketplace-types.ts), and
// after it is installed from its manifest: the two agree.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { catalogLabel } from "../renderer/src/mac/marketplace-types.ts";

const plugins = new URL("../../../plugins/jai/", import.meta.url);

test("an official plugin has one name, before and after it is installed", async () => {
  let checked = 0;
  for (const entry of await readdir(plugins, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = await readFile(new URL(`${entry.name}/plugin.json`, plugins), "utf8").catch(
      () => null,
    );
    if (!manifest) continue;
    const { label } = JSON.parse(manifest).extensions["io.tntfx.jai"];
    assert.equal(catalogLabel({ id: `jai/${entry.name}` }), label, entry.name);
    checked++;
  }
  assert.ok(checked >= 15, `${checked} manifests`);
  assert.equal(catalogLabel({ id: "jai/starter-pack" }), "Starter Pack");
  assert.equal(catalogLabel({ id: "jai/pro-pack" }), "Pro Pack");
});
