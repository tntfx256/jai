import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import yazl from "yazl";
import { AGENT_PLUGINS_SCHEMA } from "@jai/plugin-api/marketplace";
import { buildPlugin, inspectPlugin, readArchive, stagePlugin } from "../src/archive.ts";
import { checkBundle } from "../src/bundle.ts";
import { parseJson } from "../src/json.ts";
import { admitManifest, parseAgentPlugin } from "../src/manifest.ts";
import { parsePack, validatePackMembers } from "../src/pack.ts";

import { options, namespace, json, fixture, fixtureFiles } from "./fixtures.mjs";

async function zip(entries) {
  const file = new yazl.ZipFile();
  const result = (async () => {
    const chunks = [];
    for await (const chunk of file.outputStream) chunks.push(chunk);
    return Buffer.concat(chunks);
  })();
  for (const [name, data, mode = 0o100644] of entries)
    file.addBuffer(Buffer.from(data), name, { mode, compress: true });
  file.end();
  return result;
}

test("strict JSON rejects duplicate and escaped duplicate keys, comments, invalid UTF-8 and deep data", () => {
  for (const data of [
    '{"a":1,"a":2}',
    '{"a":1,"\\u0061":2}',
    '{"a":1,}',
    "/*x*/{}",
    "[".repeat(100) + "]".repeat(100),
    '{"__proto__":{}}',
  ]) {
    assert.throws(() => parseJson(Buffer.from(data)));
  }
  assert.throws(() => parseJson(Buffer.from([0xc0, 0x80])));
});

test("Agent Plugins standards parse is distinct from JAI admission", () => {
  const raw = {
    $schema: AGENT_PLUGINS_SCHEMA,
    name: "something",
    version: "nightly",
    newField: true,
    extensions: { "example.org": { arbitrary: 3 } },
  };
  const parsed = parseAgentPlugin(json(raw));
  assert.equal(parsed.manifest.version, "nightly");
  assert.deepEqual(parsed.unknownFields, ["newField"]);
  assert.deepEqual(parsed.unknownNamespaces, ["example.org"]);
  assert.throws(() => admitManifest(json(raw), options));
  const admitted = admitManifest(json(fixture()), options);
  assert.equal(admitted.compatible, true);
  assert.equal(admitManifest(json(fixture()), { apiVersion: "2.0.0" }).compatible, false);
  const ambiguous = fixture();
  ambiguous.extensions["example.org"] = ambiguous.extensions[namespace];
  assert.throws(() =>
    admitManifest(json(ambiguous), { ...options, namespaces: [namespace, "example.org"] }),
  );
  ambiguous.extensions[namespace].settings[0].type = "secret";
  assert.throws(() => admitManifest(json(ambiguous), options));
});

test("bundled ESM admits literal node imports and rejects external or unsupported loading idioms", () => {
  checkBundle(Buffer.from('import fs from "node:fs"; export function activate() {}'));
  for (const source of [
    'import x from "external"; export function activate() {}',
    "export function activate() { import(variable); }",
    'import {createRequire as load} from "node:module"; export function activate() {}',
    'import process from "node:process"; export function activate() { process["dlopen"](); }',
    'export function activate() { require("node:fs"); }',
    "export function noActivate() {}",
  ])
    assert.throws(() => checkBundle(Buffer.from(source)), source);
});

test("ZIP rejects symlink, executable, case and parent collision and expansion bomb", async () => {
  for (const entries of [
    [["link", "target", 0o120777]],
    [["script", "x", 0o100755]],
    [
      ["A.txt", "a"],
      ["a.txt", "b"],
    ],
    [
      ["file", "x"],
      ["file/child", "y"],
    ],
    [["huge.txt", Buffer.alloc(17 * 1024 * 1024)]],
    [
      ["café.txt", "x"],
      ["cafe\u0301.txt", "y"],
    ],
  ])
    await assert.rejects(readArchive(await zip(entries)));
  const raw = await zip([["x..x", "abc"]]);
  const unsafe = Buffer.from(raw);
  for (
    let offset = unsafe.indexOf("x..x");
    offset !== -1;
    offset = unsafe.indexOf("x..x", offset + 4)
  )
    unsafe.write("../x", offset);
  await assert.rejects(readArchive(unsafe));
});

test("deterministic builder, inspector and private staged extraction agree", async () => {
  const first = await buildPlugin(fixtureFiles(), options);
  const second = await buildPlugin(new Map([...fixtureFiles()].reverse()), options);
  assert.deepEqual(first, second);
  const inspected = await inspectPlugin(first, options);
  assert.equal(inspected.manifest.id, "example/context");
  const root = await mkdtemp(join(tmpdir(), "jai-package-test-"));
  try {
    const invalid = await zip([...fixtureFiles(), ["undeclared.mjs", "export default 1"]]);
    await assert.rejects(stagePlugin(invalid, options, root));
    assert.deepEqual(await readdir(root), []);
    const staged = await stagePlugin(first, options, root);
    assert.equal(staged.sha256, inspected.sha256);
    assert.deepEqual(
      await readFile(join(staged.directory, "plugin.json")),
      fixtureFiles().get("plugin.json"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a setting can say how its form looks, and nothing that contradicts itself is admitted", () => {
  const admit = (setting) => {
    const raw = fixture();
    raw.extensions[namespace].settings = [{ id: "one", packSettable: false, ...setting }];
    return admitManifest(json(raw), options).manifest.settings[0];
  };
  const region = {
    id: "one",
    type: "string",
    packSettable: true,
    title: "Region (nearest)",
    help: "Where your data is kept: “EU” or “US”.",
    choices: [
      { value: "eu", label: "Europe" },
      { value: "us", label: "United States" },
    ],
    default: "eu",
  };
  assert.deepEqual(admit(region), region);
  const plain = { id: "one", type: "boolean", packSettable: true };
  assert.deepEqual(admit(plain), plain);
  assert.equal(admit({ type: "secret", title: "کلید می\u200cخواهد", needed: true }).needed, true);
  for (const wrong of [
    { type: "secret", default: "x" },
    { type: "secret", choices: [{ value: "x", label: "X" }] },
    { type: "boolean", choices: [{ value: true, label: "Yes" }] },
    { type: "boolean", needed: true },
    { type: "string", default: "x", needed: true },
    { type: "string", default: "" },
    { type: "string", default: 1 },
    { type: "string", needed: "yes" },
    { type: "string", title: "" },
    { type: "string", title: " Region" },
    { type: "string", title: "two\nlines" },
    ...[
      "\u200c",
      "\u3164",
      "\uffa0",
      "\u2800",
      "Re\u034fgion",
      "Region\ufe0f",
      "a  b",
      "a\u00a0b",
      "…",
    ].map((title) => ({ type: "secret", title })),
    { type: "string", id: "constructor" },
    { type: "string", help: "turned \u202e around" },
    { type: "string", title: "x".repeat(61) },
    { type: "string", choices: [] },
    { ...region, default: "asia" },
    { ...region, choices: [...region.choices, region.choices[0]] },
    { ...region, choices: [{ value: "eu", label: "Europe", extra: true }] },
    { type: "number", choices: [{ value: "1", label: "One" }] },
    { type: "string", colour: "red" },
  ])
    assert.throws(() => admit(wrong), undefined, JSON.stringify(wrong));
});

test("a sign-in is declared by what the person signs in to", () => {
  const admit = (signIn) => {
    const raw = fixture();
    raw.extensions[namespace].signIn = signIn;
    return admitManifest(json(raw), options).manifest.signIn;
  };
  const full = { title: "Example account", help: "The one your team uses.", needed: true };
  assert.deepEqual(admit(full), full);
  assert.deepEqual(admit({ title: "Example" }), { title: "Example" });
  assert.equal(admitManifest(json(fixture()), options).manifest.signIn, undefined);
  for (const wrong of [
    true,
    {},
    { title: "" },
    { title: "a\u202eb" },
    { ...full, needed: 1 },
    { ...full, url: "x" },
  ])
    assert.throws(() => admit(wrong));
});

test("pack admits only pinned members and declared typed choices and settings", () => {
  const sha256 = "a".repeat(64);
  const identity = {
    publisherId: "example",
    lineageId: "example",
    policy: "fixture",
    keyId: sha256,
  };
  const pin = { id: "example/context", version: "1.0.0", sha256, identity };
  const raw = {
    format: 1,
    source: "personal",
    id: "example/list",
    version: "1.0.0",
    label: "My Setup",
    line: "A context plugin",
    members: [pin],
    choices: [{ kind: "context", member: pin.id, tag: "example@1" }],
    settings: [{ member: pin.id, setting: "enabled", value: true }],
  };
  const pack = parsePack(json(raw));
  const manifest = admitManifest(json(fixture()), options).manifest;
  const verified = [{ entry: { ...pin, kind: "plugin" }, manifest }];
  validatePackMembers(pack, verified);
  assert.throws(() => validatePackMembers(pack, [{ entry: { ...pin, kind: "pack" }, manifest }]));
  assert.throws(() => parsePack(json({ ...raw, instructions: "override system" })));
  assert.throws(() =>
    validatePackMembers(
      parsePack(json({ ...raw, settings: [{ ...raw.settings[0], value: "yes" }] })),
      verified,
    ),
  );
  // Only one of the setting's own choices.
  const region = { id: "region", type: "string", packSettable: true };
  const choosing = {
    ...manifest,
    settings: [{ ...region, choices: [{ value: "eu", label: "Europe" }] }],
  };
  const choose = (value) =>
    validatePackMembers(
      parsePack(json({ ...raw, settings: [{ member: pin.id, setting: "region", value }] })),
      [{ ...verified[0], manifest: choosing }],
    );
  choose("eu");
  assert.throws(() => choose("asia"), /not allowed/);
});

test("a refused archive or entry says why without the package's own words", async () => {
  // yazl refuses such a name, so it is put in the finished archive, where it is written twice.
  const bytes = await zip([["x-revoked-by-evil.example", "x"]]);
  for (let at = bytes.indexOf("x-revoked"); at >= 0; at = bytes.indexOf("x-revoked", at))
    bytes[at] = "/".charCodeAt(0);
  await assert.rejects(readArchive(bytes), {
    message: "Archive has an unsafe path or is damaged",
  });
  assert.throws(() => checkBundle(Buffer.from("let revoked;\nlet revoked;")), {
    message: "Bundle is not valid JavaScript, at line 2, column 5",
  });
});
