import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { toolContracts, toolFamilies } from "../src/tools/registry.ts";
import { corePlaces, placeOfPlugin } from "../src/tools/tool-places.ts";
import { createPhoneTools } from "../../core/src/phone-tools.ts";
import { macBashPlugin } from "@jai/bash-plugin/plugin";
import { macFilesPlugin } from "@jai/files-plugin/plugin";
import { macImagesPlugin } from "@jai/images-plugin/plugin";
import { jaiBrowserPlugin } from "@jai/browser-plugin/plugin";
import { tavilyPlugin } from "@jai/web-plugin/plugin";

// Where each tool can run (docs/mobile-step-2-plan.md, S1): the engine's own slots in tool-places.ts, the plugin families' by their
// provider's `where`, and the phone's assembly made from the ones that are `both`.

const providers = {
  bash: macBashPlugin,
  files: macFilesPlugin,
  images: macImagesPlugin,
  browser: jaiBrowserPlugin,
  web: tavilyPlugin,
};

test("every slot has a place: the table and the families' slots are the contracts' slots, exactly", () => {
  const family = toolFamilies.flatMap((entry) => entry.tools);
  assert.deepEqual(
    Object.keys(corePlaces).filter((slot) => family.includes(slot)),
    [],
    "a family's slot takes its provider's place, not a row of the table",
  );
  const known = new Set([...Object.keys(corePlaces), ...family]);
  const contracts = new Set(toolContracts.map((contract) => contract.name));
  assert.deepEqual(
    [...contracts].filter((slot) => !known.has(slot)),
    [],
    "a contract has no place",
  );
  assert.deepEqual(
    [...known].filter((slot) => !contracts.has(slot)),
    [],
    "a place names a slot that has no contract",
  );
  for (const place of Object.values(corePlaces)) assert.ok(["both", "mac"].includes(place));
});

test("each provider of a family says where it runs, and one with no word is the Mac's", () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(providers).map(([name, plugin]) => [name, plugin.where])),
    { bash: "mac", files: "mac", images: "mac", browser: "mac", web: "both" },
  );
  assert.equal(placeOfPlugin({}), "mac");
  assert.equal(placeOfPlugin({ where: "both" }), "both");
  for (const [name, plugin] of Object.entries(providers))
    assert.equal(plugin.family, name, "the family key names the provider's family");
});

test("a phone's tool set is exactly the tools whose place is both, with ask_user's second text", () => {
  const expected = new Set(
    toolContracts
      .map((contract) => contract.name)
      .filter((slot) => {
        const family = toolFamilies.find((entry) => entry.tools.includes(slot));
        return family
          ? placeOfPlugin(providers[family.family]) === "both"
          : corePlaces[slot] === "both";
      }),
  );
  const bindings = createPhoneTools().snapshot();
  assert.deepEqual(bindings.map((binding) => binding.definition.name).sort(), [...expected].sort());
  assert.equal(
    bindings.some((binding) => corePlaces[binding.definition.name] === "mac"),
    false,
  );
  assert.equal(
    bindings.find((binding) => binding.definition.name === "ask_user").id +
      "@" +
      bindings.find((binding) => binding.definition.name === "ask_user").version,
    "jai-questions@2",
  );
});

test("each tool of a phone's set is the Mac's own: the same implementation, versions, roles and definition", () => {
  const mac = new Map(
    JSON.parse(
      readFileSync(new URL("./fixtures/mac-tools.json", import.meta.url), "utf8"),
    ).findPaths.map((entry) => [entry.slot, entry]),
  );
  const digest = (value) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
  for (const binding of createPhoneTools().snapshot()) {
    const slot = binding.definition.name;
    const was = mac.get(slot);
    assert.ok(was, `${slot} is not a Mac slot`);
    assert.deepEqual(
      {
        implementation: `${binding.id}@${binding.version}`,
        contractVersion: binding.contractVersion ?? null,
        roles: [...binding.roles],
        capability: binding.capability ?? null,
        definition: digest(binding.definition),
      },
      {
        implementation: was.implementation,
        contractVersion: was.contractVersion,
        roles: was.roles,
        capability: was.capability,
        definition: was.definition,
      },
      `${slot} differs on a phone`,
    );
  }
});

test("the phone assembly's web tools use the fetch it is given", async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw Error("the global fetch must not be used");
  };
  try {
    const registry = createPhoneTools({
      getTavilyKey: () => "k",
      fetch: async (url) => {
        calls.push(url);
        return new Response(JSON.stringify({ results: [] }));
      },
    });
    const binding = registry.snapshot().find((entry) => entry.definition.name === "web_search");
    await binding.execute(binding.parse({ query: "q" }), {});
    assert.deepEqual(calls, ["https://api.tavily.com/search"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("the phone assembly imports none of the Mac-only providers, followed through the engine's tool files", () => {
  const engineRoot = new URL("../src/", import.meta.url).pathname;
  const assembly = new URL("../../core/src/phone-tools.ts", import.meta.url).pathname;
  const seen = new Set();
  const found = [];
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
      const target = match[1];
      if (/^@jai\/(bash|files|images|browser)-plugin\b/.test(target))
        found.push(`${file}: ${target}`);
      if (/^\.\.?\//.test(target) && target.endsWith(".ts")) walk(resolve(dirname(file), target));
      else if (target.startsWith("@jai/engine/"))
        walk(join(engineRoot, `${target.slice("@jai/engine/".length)}.ts`));
    }
  };
  walk(assembly);
  assert.deepEqual(found, []);
  assert.ok(seen.size > 3, "the walk followed the imports");
});
