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
