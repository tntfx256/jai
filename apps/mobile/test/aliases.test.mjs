// The phone has no Node. docs/phone-node-surface.json lists every Node name the phone's code reaches (a test in apps/desktop keeps it
// true); these tests keep the phone's aliases equal to that list, so a name added to it fails here until an alias supplies it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { aliasFiles, aliasPath } from "../src/node/files.ts";

const here = dirname(fileURLToPath(import.meta.url));
const list = JSON.parse(readFileSync(join(here, "../../../docs/phone-node-surface.json"), "utf8"));

test("every module on the list has an alias, and every alias is on the list", () => {
  assert.deepEqual(Object.keys(aliasFiles).sort(), Object.keys(list).sort());
});

test("every alias file exists and nothing else is in src/node", () => {
  const dir = join(here, "../src/node");
  const own = new Set(["files.ts", "native.ts", "globals.ts"]);
  const files = readdirSync(dir).filter((file) => file.endsWith(".ts") && !own.has(file));
  assert.deepEqual(files.sort(), Object.values(aliasFiles).sort());
});

for (const [module, names] of Object.entries(list)) {
  test(`${module}: the alias supplies ${names.join(", ")}`, async () => {
    const alias = await import(pathToFileURL(aliasPath(module)).href);
    for (const name of names) {
      // "*" is a module used whole: the alias must have something to give (a default export or named ones).
      if (name === "*") assert.ok(Object.keys(alias).length > 0, `${module} supplies nothing`);
      else assert.notEqual(alias[name], undefined, `${module} does not supply ${name}`);
    }
  });
}
