import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { admitManifest } from "../src/manifest.ts";

const page = await readFile(
  new URL("../../../docs/public/developers/write-a-plugin.md", import.meta.url),
  "utf8",
);
const example = page.match(/```json\n([\s\S]*?)```/)[1];

test("a refused manifest names the field that is wrong", () => {
  const refusal = (change) => {
    const manifest = JSON.parse(example);
    change(manifest.extensions["io.tntfx.jai"], manifest);
    try {
      admitManifest(Buffer.from(JSON.stringify(manifest)), { apiVersion: "1.1.0" });
    } catch (error) {
      return error.message;
    }
  };
  const setting = { id: "team", type: "string", packSettable: false };
  assert.equal(
    refusal(() => {}),
    undefined,
  );
  for (const [change, message] of [
    [(jai) => (jai.line = "x".repeat(31)), "line: Must be text of 1 to 30 characters"],
    [(jai) => (jai.label = "Tidy-Skills"), "label: Use only letters, numbers and single spaces"],
    [(jai) => delete jai.things, "Missing required field things"],
    [(jai) => (jai.colour = "red"), 'Unknown field "colour"'],
    [(jai) => (jai["see evil.example: now"] = 1), "Unknown field"],
    [(jai) => (jai.apiVersion = "latest"), "apiVersion: Must be an API range such as ^1.1.0"],
    [(_jai, manifest) => delete manifest.version, "version: Must be text of 1 to 128 characters"],
    [(_jai, manifest) => (manifest.version = "1"), "version: Must be a version such as 1.0.0"],
    [
      (_jai, manifest) => (manifest.name = "x".repeat(65)),
      "name: Must be text of 1 to 64 characters",
    ],
    [(jai) => (jai.where = "phone"), "where: Must be one of mac, both"],
    [
      (jai) => (jai.settings = [setting, { ...setting, id: "a b" }]),
      "settings: item 2: id: Use only letters, numbers and . _ -, and start with a letter or number",
    ],
    [
      (jai) => (jai.settings = [{ ...setting, title: "x".repeat(61) }]),
      "settings: item 1: title: Must be text of 1 to 60 characters",
    ],
    [
      (_jai, manifest) => (manifest.version = "1.0.1"),
      "name and version must match the id and version of the JAI part",
    ],
  ])
    assert.equal(refusal(change), message);
});

test("`model` is for a model plugin, which leaves out the names JAI makes", () => {
  const read = (change) => {
    const manifest = JSON.parse(example);
    const jai = manifest.extensions["io.tntfx.jai"];
    Object.assign(jai, { kinds: ["provider"], choices: [], model: { pays: "plan" } });
    delete jai.routes;
    delete jai.accountPrefix;
    change(jai);
    return admitManifest(Buffer.from(JSON.stringify(manifest)), { apiVersion: "1.2.0" });
  };
  for (const pays of ["plan", "key", "free"]) {
    const { manifest } = read((jai) => (jai.model = { pays }));
    assert.deepEqual(manifest.model, { pays });
    assert.deepEqual([manifest.routes, manifest.accountPrefix], [[], null]);
  }
  // Written out and empty is the same as left out, and an old package keeps its names.
  read((jai) => Object.assign(jai, { routes: [], accountPrefix: null }));
  const old = read((jai) => {
    delete jai.model;
    Object.assign(jai, { routes: ["codex"], accountPrefix: "codex" });
  }).manifest;
  assert.deepEqual([old.routes, old.accountPrefix, "model" in old], [["codex"], "codex", false]);
  // Offering models without `model` is refused where packages are installed, not by the reader.
  read((jai) => delete jai.model);
  for (const [change, message] of [
    [(jai) => (jai.kinds = ["tool"]), "model: Only a model plugin can have it"],
    [(jai) => (jai.model = "plan"), "model: Expected object"],
    [(jai) => (jai.model = {}), "model: Missing required field pays"],
    [(jai) => (jai.model = { pays: "free", trusted: true }), 'model: Unknown field "trusted"'],
    [
      (jai) => (jai.model = { pays: "see evil.example" }),
      "model: pays: Must be one of plan, key, free",
    ],
    [(jai) => (jai.routes = ["codex"]), "routes: Leave it out when the plugin has model"],
    [
      (jai) => (jai.accountPrefix = "codex"),
      "accountPrefix: Leave it out when the plugin has model",
    ],
    [(jai) => (jai.routes = null), "routes: Must be a list of at most 1000 items"],
  ])
    assert.throws(() => read(change), { message });
});
