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
const SECRET = "private words from the plugin";
const text = (value) => typeof value === "string";
const authority = { chatId: "c", ownerChatId: "c", turnId: "t", permissions: new Set() };

/** A plugin whose one method does what its argument says. */
const source = `export function activate() {
  const method = {
    args: (v) => typeof v === "string",
    result: (v) => typeof v === "string",
    run(mode) {
      if (mode === "throw") throw new Error("${SECRET}");
      if (mode === "hang") return new Promise(() => {});
      if (mode === "exit") process.exit(1);
      return mode === "number" ? 5 : mode;
    },
  };
  return { version: 1, hostMethods: [], methods: { "probe.run": method, "probe.other": method } };
}`;

async function supervise(t, code) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "jai-plugin-failure-")));
  const entry = join(root, "entry.mjs");
  await writeFile(entry, code);
  let changes = 0;
  const supervisor = new PluginSupervisor(nodeLauncher(bootstrap), {
    current: () => true,
    outbound: () => {
      const method = { args: text, result: text, timeoutMs: 300 };
      return new Map([
        ["probe.run", method],
        ["probe.other", method],
      ]);
    },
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
  const call = async (mode, method = "probe.run") => {
    const lease = supervisor.acquire(binding.id);
    try {
      return await lease.call(method, mode, authority);
    } finally {
      lease.release();
    }
  };
  return { supervisor, binding, call, changes: () => changes };
}

test("a failed call is recorded by code alone until that method succeeds", async (t) => {
  const { supervisor, binding, call, changes } = await supervise(t, source);
  await supervisor.activate(binding);
  assert.equal(supervisor.failure(binding.id), null);
  for (const mode of ["throw", "hang", "number"]) {
    await assert.rejects(call(mode));
    assert.equal(supervisor.failure(binding.id), "call-failed", mode);
    assert.equal(await call("ok"), "ok");
    assert.equal(supervisor.failure(binding.id), null, mode);
  }
  assert.equal(changes(), 6);
  // Failing again changes nothing, so nothing is reported.
  await assert.rejects(call("throw"));
  await assert.rejects(call("throw"));
  await assert.rejects(call("throw", "probe.other"));
  assert.equal(changes(), 7);
  // Another method's success does not clear it.
  assert.equal(await call("ok", "probe.other"), "ok");
  assert.equal(supervisor.failure(binding.id), "call-failed");
  // The host's own bad arguments are not the plugin's failure.
  assert.equal(await call("ok"), "ok");
  await assert.rejects(call(7));
  assert.equal(supervisor.failure(binding.id), null);
  await assert.rejects(call("throw"));
  await supervisor.stop(binding.id);
  assert.equal(supervisor.failure(binding.id), null);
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
