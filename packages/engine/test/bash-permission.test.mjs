import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createBashTool } from "@jai/bash-plugin/bash";
import { createManagedBashTool } from "@jai/bash-plugin/bash-jobs";

for (const [name, create, args] of [
  ["foreground", createBashTool, {}],
  ["managed", createManagedBashTool, { action: "start" }],
  ["keep-running", (options) => createManagedBashTool({ ...options, keepRunning: true }), {}],
]) {
  test(`${name} tool denies a command before spawning it`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "jai-bash-permission-"));
    const marker = join(dir, "ran");
    const command = `touch '${marker}'`;
    const requests = [];
    const bash = create({
      workspaceRoot: dir,
      approveShellCommand: async (request) => {
        requests.push(request);
        throw Error("Command denied.");
      },
    });
    t.after(async () => {
      await bash.shutdown?.();
      rmSync(dir, { recursive: true, force: true });
    });
    await assert.rejects(
      bash.execute({ ...args, command }, { chatId: "fixture" }),
      /Command denied/,
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].command, command);
    assert.equal(existsSync(marker), false);
  });
}

test("revoking consent stops a running managed Bash command", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-bash-revoke-"));
  const marker = join(dir, "ran");
  const controller = new AbortController();
  const bash = createManagedBashTool({
    workspaceRoot: dir,
    approveShellCommand: async () => controller.signal,
  });
  t.after(async () => {
    await bash.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const response = await bash.execute(
    { action: "start", command: `sleep 1; touch '${marker}'` },
    { chatId: "fixture" },
  );
  assert.equal(response.isError, undefined);
  controller.abort();
  await delay(1200);
  assert.equal(existsSync(marker), false);
});
