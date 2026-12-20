import test from "node:test";
import assert from "node:assert/strict";
import { ToolRegistry, NO_SEND_NOTE } from "../src/tools/registry.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";

// The no-send rule is built as a note in the description of every tool that can run a program (Nick decided a system-prompt rule on 2026-12-12; see docs/planner-plan.md). Bash is the only such tool,
// and `register()` picks one of three contracts for it. Each must carry the note once, for every role and with the wake note on or off.

const occurrences = (text) => text.split(NO_SEND_NOTE).length - 1;
const contractOf = (definition) => {
  const action = definition.inputSchema.properties.action;
  if (!action) return "plain";
  return action.enum.includes("wait") ? "keeping" : "managed";
};
const execute = async () => ({ content: "ok" });

// Every case is checked and the misses listed together, so a failure names each binding that lacks the note, not only the first.
function checkNote(binding, label, reached, misses) {
  reached.add(contractOf(binding.definition));
  const shown = [
    ["definition", binding.definition],
    ...binding.roles.map((role) => [role, binding.definitionFor(role)]),
  ];
  for (const [what, definition] of shown) {
    const count = occurrences(definition.description);
    if (count !== 1)
      misses.push(`${label} -> ${binding.id}@${binding.version}, ${what}: ${count} notes`);
  }
}

test("every bash contract register() can choose carries the no-send note once", () => {
  const registry = new ToolRegistry();
  const reached = new Set();
  const misses = [];
  const keys = [];
  for (const supportsJobs of [false, true])
    for (const keepsRunning of supportsJobs ? [false, true] : [false])
      for (const wakeOnEnd of [false, true]) {
        const id = `fake-${supportsJobs}-${keepsRunning}-${wakeOnEnd}`;
        registry.register("bash", {
          id,
          version: "1",
          execute,
          ...(supportsJobs ? { supportsJobs } : {}),
          ...(keepsRunning ? { keepsRunning } : {}),
          ...(wakeOnEnd ? { wakeOnEnd } : {}),
        });
        keys.push(id + "@1");
      }
  assert.equal(keys.length, 6);
  for (const key of keys) {
    const [binding] = registry.snapshot({ bash: key });
    checkNote(binding, `${contractOf(binding.definition)} ${key}`, reached, misses);
  }
  // A pass that never reached a contract proves nothing about it.
  assert.deepEqual([...reached].sort(), ["keeping", "managed", "plain"]);
  assert.deepEqual(misses, []);
});

test("every bash the Mac assembly builds carries the no-send note once", () => {
  const reached = new Set();
  const misses = [];
  const built = new Set();
  const bashOf = (registry, overrides) =>
    registry.snapshot(overrides).find((binding) => binding.definition.name === "bash");
  for (const keepRunning of [false, true])
    for (const wakeOnEnd of [false, true])
      for (const fileTools of [false, true]) {
        const options = { workspaceRoot: "/tmp/jai", keepRunning, wakeOnEnd, fileTools };
        const where = `keepRunning ${keepRunning}, wakeOnEnd ${wakeOnEnd}, fileTools ${fileTools}`;
        // The bash every provider of the family gives, as the app lists them.
        const registry = createMacTools(options);
        const bash = registry.families().find((family) => family.family === "bash");
        assert.ok(bash.providers.length > 0, "the bash family has a provider");
        for (const provider of bash.providers) {
          const binding = bashOf(registry, registry.selectionFor("bash", provider.key));
          built.add(binding.id + "@" + binding.version);
          checkNote(binding, `${provider.key} (${where})`, reached, misses);
        }
        // The plain bash the evals select.
        const evals = bashOf(createMacTools({ ...options, selection: { bash: "mac-bash@1" } }));
        built.add(evals.id + "@" + evals.version);
        checkNote(evals, `mac-bash@1 selected (${where})`, reached, misses);
      }
  assert.deepEqual([...reached].sort(), ["keeping", "managed", "plain"]);
  assert.deepEqual([...built].sort(), ["mac-bash@1", "mac-managed-bash@1", "mac-managed-bash@2"]);
  assert.deepEqual(misses, []);
});
