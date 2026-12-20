import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createMacTools } from "../../core/src/mac-tools.ts";

// The Mac's tool set, as the model and the registry see it: each slot, in registration order (the order of the definitions sent to
// the model), with its implementation, versions, roles, capability, and a digest of its definition. Taken before the phone's
// assembly was added (docs/mobile-step-2-plan.md, S1), so that changing how the tools are assembled cannot change the Mac's.
// Regenerate on purpose with `UPDATE_MAC_TOOLS=1 node --test test/mac-tools-snapshot.test.mjs`, and say why in the commit.

const file = new URL("./fixtures/mac-tools.json", import.meta.url);
const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const variants = {
  default: {},
  fileTools: { fileTools: true },
  jobs: { fileTools: true, wakeOnEnd: true, keepRunning: true },
  findPaths: { fileTools: true, selection: { find_paths: "mac-files@1" } },
};

function describeTools(options) {
  const registry = createMacTools({ workspaceRoot: "/tmp/jai", ...options });
  return registry.snapshot().map((binding) => ({
    slot: binding.definition.name,
    implementation: `${binding.id}@${binding.version}`,
    contractVersion: binding.contractVersion ?? null,
    roles: [...binding.roles],
    capability: binding.capability ?? null,
    usesWorkspace: Boolean(binding.usesWorkspace),
    definition: digest(binding.definition),
    definitions: digest(binding.definitions),
  }));
}

const taken = () =>
  Object.fromEntries(
    Object.entries(variants).map(([name, options]) => [name, describeTools(options)]),
  );

if (process.env.UPDATE_MAC_TOOLS === "1")
  writeFileSync(file, JSON.stringify(taken(), null, 1) + "\n");

test("the Mac's tool set is what it was: slots, order, implementations, roles and definitions", () => {
  const expected = JSON.parse(readFileSync(file, "utf8"));
  const now = taken();
  assert.deepEqual(Object.keys(now), Object.keys(expected));
  for (const name of Object.keys(expected))
    assert.deepEqual(now[name], expected[name], `the ${name} tool set changed`);
});
