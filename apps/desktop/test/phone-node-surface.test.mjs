// The phone has no Node. Everything the phone's engine reaches imports Node names that the phone's aliases must supply.
// This test keeps that list (docs/phone-node-surface.json) equal to what the code reaches, so a new Node name in the
// phone's code fails here, naming the file, before it fails on a phone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import {
  listFile,
  namesOfSource,
  phoneNodeSurface,
  readList,
} from "../scripts/phone-node-surface.mjs";

test("the Node names the phone's code reaches are the names in docs/phone-node-surface.json", async () => {
  const { surface, users } = await phoneNodeSurface();
  if (process.env.UPDATE_PHONE_SURFACE === "1") {
    writeFileSync(listFile, `${JSON.stringify(surface, null, 2)}\n`);
    return;
  }
  const listed = readList();
  const problems = [];
  for (const [module, names] of Object.entries(surface)) {
    for (const name of names) {
      if (listed[module]?.includes(name)) continue;
      const where = (users[`${module} ${name}`] ?? []).join(", ");
      problems.push(
        `${module} ${name} is new, imported by ${where}: add it to docs/phone-node-surface.json (UPDATE_PHONE_SURFACE=1) and to the phone's alias for ${module}`,
      );
    }
  }
  for (const [module, names] of Object.entries(listed)) {
    for (const name of names) {
      if (surface[module]?.includes(name)) continue;
      problems.push(
        `${module} ${name} is listed but no file the phone reaches imports it: remove it from docs/phone-node-surface.json`,
      );
    }
  }
  assert.deepEqual(problems, []);
});

test("the phone's entry points reach files, and externals of dependencies are listed whole", async () => {
  const { files, surface } = await phoneNodeSurface();
  assert.ok(files.length > 20, `only ${files.length} files reached`);
  assert.ok(surface["node:crypto"]?.includes("randomUUID"));
  assert.deepEqual(surface["process"], ["*"]);
});

const read = async (source) =>
  Object.fromEntries(
    Object.entries(await namesOfSource(source)).map(([module, set]) => [module, [...set].sort()]),
  );

test("every shape in which a source file takes a Node name is read", async () => {
  const cases = {
    named: [
      'import { join as j, sep } from "node:path"; j(sep);',
      { "node:path": ["join", "sep"] },
    ],
    namespaceProperty: [
      'import * as fs from "node:fs"; fs.readFileSync("a");',
      { "node:fs": ["readFileSync"] },
    ],
    defaultProperty: ['import os from "node:os"; os.type();', { "node:os": ["type"] }],
    optionalChain: ['import fs from "node:fs"; fs?.statSync(1);', { "node:fs": ["statSync"] }],
    defaultAs: [
      'import { default as fs } from "node:fs"; fs.statSync(1);',
      { "node:fs": ["default", "statSync"] },
    ],
    promisesAlias: [
      'import { promises as fsp } from "node:fs"; fsp.mkdir("a");',
      { "node:fs": ["promises"] },
    ],
    sideEffect: ['import "node:sqlite";', { "node:sqlite": ["*"] }],
    dynamic: ['await import("node:zlib");', { "node:zlib": ["*"] }],
    require: [
      'import { createRequire } from "node:module"; createRequire(import.meta.url)("node:fs");',
      { "node:module": ["createRequire"] },
    ],
    reexport: ['export * from "node:util";', { "node:util": ["*"] }],
    reexportNamed: ['export { promisify } from "node:util";', { "node:util": ["promisify"] }],
    argument: ['import * as fs from "node:fs"; use(fs);', { "node:fs": ["*"] }],
    shorthand: [
      'import * as fs from "node:fs"; export const z = make({ fs });',
      { "node:fs": ["*"] },
    ],
    objectValue: [
      'import * as fs from "node:fs"; export const z = { m: fs };',
      { "node:fs": ["*"] },
    ],
    arrow: ['import * as fs from "node:fs"; export const z = () => fs;', { "node:fs": ["*"] }],
    conditional: [
      'import * as fs from "node:fs"; export const z = c ? fs : null;',
      { "node:fs": ["*"] },
    ],
    indexed: ['import * as fs from "node:fs"; export const z = fs[k];', { "node:fs": ["*"] }],
    exported: ['import * as fs from "node:fs"; export { fs };', { "node:fs": ["*"] }],
    exportedAs: ['export * as os from "node:os";', { "node:os": ["*"] }],
    keyIsNotAReference: [
      'import os from "node:os"; os.type(); export const z = { os: 1 };',
      { "node:os": ["type"] },
    ],
    stringIsNotAReference: [
      'import path from "node:path"; path.join("a"); log("a path here");',
      { "node:path": ["join"] },
    ],
  };
  for (const [name, [source, expected]] of Object.entries(cases)) {
    assert.deepEqual(await read(source), expected, name);
  }
});
