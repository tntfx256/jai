import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import { PluginSupervisor } from "@jai/plugin-host/supervisor";

const bootstrap = fileURLToPath(
  new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
);
const SECRET = "sk-synthetic-secret-123";
const text = (value) => typeof value === "string";
const authority = { chatId: "c", ownerChatId: "c", turnId: "t", permissions: new Set() };

/** A plugin whose one method does what its argument says. */
const source = `export function activate() {
  return { version: 1, hostMethods: [], methods: { "probe.run": {
    args: (v) => typeof v === "string", result: (v) => typeof v === "string",
    run(mode) {
      if (mode === "throw") throw new Error("${SECRET}");
      if (mode === "hang") return new Promise(() => {});
      if (mode === "exit") process.exit(1);
      return mode;
    } } } };
}`;

async function supervise(t, code) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "jai-plugin-failure-")));
  const entry = join(root, "entry.mjs");
  await writeFile(entry, code);
  let changes = 0;
  const supervisor = new PluginSupervisor(nodeLauncher(bootstrap), {
    current: () => true,
    outbound: () => new Map([["probe.run", { args: text, result: text, timeoutMs: 300 }]]),
    services: () => new Map(),
    onStatus() {},
    onFailure: () => changes++,
  });
  t.after(async () => {
    await supervisor.close();
    await rm(root, { recursive: true, force: true });
  });
  const binding = {
    id: "example/probe",
    version: "1.0.0",
    principal: "synthetic",
    sha256: "0".repeat(64),
    cwd: root,
    entry,
    environment: { HOME: root, TMPDIR: root },
  };
  const call = async (mode) => {
    const lease = supervisor.acquire(binding.id);
    try {
      return await lease.call("probe.run", mode, authority);
    } finally {
      lease.release();
    }
  };
  return { supervisor, binding, call, changes: () => changes };
}

test("a failed or slow call is recorded by code alone, and the next good call clears it", async (t) => {
  const { supervisor, binding, call, changes } = await supervise(t, source);
  await supervisor.activate(binding);
  assert.equal(supervisor.failure(binding.id), null);
  await assert.rejects(call("throw"));
  assert.equal(supervisor.failure(binding.id), "call-failed");
  await assert.rejects(call("hang"));
  assert.equal(supervisor.failure(binding.id), "call-timeout");
  assert.equal(await call("ok"), "ok");
  assert.equal(supervisor.failure(binding.id), null);
  assert.equal(changes(), 3);
  assert.equal(JSON.stringify(supervisor.failure(binding.id)).includes(SECRET), false);
});

test("a process that stops while running says so", async (t) => {
  const { supervisor, binding, call } = await supervise(t, source);
  await supervisor.activate(binding);
  await assert.rejects(call("exit"));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(supervisor.status(binding.id), "quarantined");
  assert.equal(supervisor.failure(binding.id), "stopped");
});

test("a plugin that throws while activating failed to start", async (t) => {
  const { supervisor, binding } = await supervise(
    t,
    `export function activate() { throw new Error("${SECRET}"); }`,
  );
  await assert.rejects(supervisor.activate(binding));
  assert.equal(supervisor.failure(binding.id), "start-failed");
});
