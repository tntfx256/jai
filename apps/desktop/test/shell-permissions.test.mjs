import assert from "node:assert/strict";
import { test } from "node:test";
import { createShellPermissions } from "../src/shell-permissions.ts";

test("session opt-in, exact command approval and revocation", async () => {
  const prompts = [];
  const access = [];
  let allow = true;
  const gate = createShellPermissions(
    async (request) => {
      prompts.push(request);
      return allow;
    },
    () => access.push(gate.enabled),
  );
  assert.equal(gate.enabled, false);
  const first = await gate.approve({ command: "printf one", cwd: "/tmp" });
  assert.deepEqual(
    prompts.map((p) => p.kind),
    ["enable", "command"],
  );
  assert.equal(prompts[1].command, "printf one");
  assert.equal(prompts[1].cwd, "/tmp");
  allow = false;
  await assert.rejects(gate.approve({ command: "printf two", cwd: "/tmp" }), /denied/);
  assert.equal(prompts.length, 3);
  gate.revoke();
  assert.equal(first.aborted, true);
  await assert.rejects(gate.approve({ command: "printf three", cwd: "/tmp" }), /disabled/);
  assert.equal(prompts.at(-1).kind, "enable");
  assert.deepEqual(access, [true, false]);
});

test("revoking while consent waits cannot authorize an invocation", async () => {
  const waiting = Promise.withResolvers();
  const gate = createShellPermissions(() => waiting.promise);
  const task = gate.approve({ command: "true", cwd: "/tmp" });
  await Promise.resolve();
  gate.revoke();
  waiting.resolve(true);
  await assert.rejects(task, /abort/i);
});
