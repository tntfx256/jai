import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeLauncher } from "../src/node-launcher.ts";
import { PluginSupervisor } from "../src/supervisor.ts";

const text = (v) => typeof v === "string";
const method = { args: text, result: text };
const fixture = fileURLToPath(new URL("./supervisor-process.mjs", import.meta.url));
async function setup(t) {
  const cwd = await mkdtemp(join(tmpdir(), "jai-supervisor-"));
  const binding = {
    id: "test/model",
    version: "1.0.0",
    principal: "original-publisher",
    sha256: "fixture-one",
    cwd,
    entry: fixture,
    environment: { HOME: cwd, TMPDIR: cwd },
  };
  let current = binding.principal;
  const reads = [];
  const writes = [];
  const states = [];
  let onWrite = () => {};
  const supervisor = new PluginSupervisor(nodeLauncher(fixture), {
    current: (b) => b.principal === current,
    outbound: () =>
      new Map([
        ["model.read", method],
        ["model.reuse", method],
        ["model.write", { ...method, mutates: true }],
        ["model.crash", method],
      ]),
    services: () =>
      new Map([
        [
          "host.read",
          {
            ...method,
            allowed: (_binding, authority) => authority.chatId === "chat",
            run: (value, { check }, authority, binding) => {
              check();
              reads.push({ value, authority, principal: binding.principal });
              return `read:${value}`;
            },
          },
        ],
        [
          "host.write",
          {
            ...method,
            mutates: true,
            allowed: (_binding, authority) => authority.ownerChatId === "chat",
            run: async (value, { check }) => {
              await onWrite();
              check();
              writes.push(value);
              return "written";
            },
          },
        ],
      ]),
    onStatus: (_binding, status) => states.push(status),
  });
  t.after(async () => {
    await supervisor.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const authority = (perms = ["host.read", "host.write"]) => ({
    chatId: "chat",
    ownerChatId: "chat",
    turnId: "turn",
    permissions: new Set(perms),
  });
  return {
    supervisor,
    binding,
    authority,
    reads,
    writes,
    states,
    setCurrent: (principal) => {
      current = principal;
    },
    setWrite: (callback) => {
      onWrite = callback;
    },
  };
}

test("supervisor grants exact per-invocation service access and refuses stale and ungranted handles across real processes", async (t) => {
  const { supervisor, binding, authority, reads, setCurrent } = await setup(t);
  await supervisor.activate(binding);
  assert.equal(supervisor.status(binding.id), "ready");
  const lease = supervisor.acquire(binding.id);
  assert.equal(await lease.call("model.read", "first", authority()), "read:first");
  await assert.rejects(lease.call("model.read", "denied", authority([])), {
    code: "PERMISSION_DENIED",
  });
  await assert.rejects(lease.call("model.reuse", "stale", authority()), {
    code: "PERMISSION_DENIED",
  });
  assert.equal(reads.length, 1);
  const replacement = { ...binding, principal: "replacement", sha256: "fixture-two" };
  await assert.rejects(supervisor.activate(replacement), { code: "BUSY" });
  await supervisor.revoke(binding.id);
  assert.equal(supervisor.status(binding.id), "revoked");
  await assert.rejects(lease.call("model.read", "old", authority()), {
    code: "CAPABILITY_UNAVAILABLE",
  });
  setCurrent(replacement.principal);
  await supervisor.activate(replacement);
  const newer = supervisor.acquire(binding.id);
  assert.equal(await newer.call("model.read", "new", authority()), "read:new");
  assert.equal(reads.at(-1).principal, "replacement");
  newer.release();
});

test("revocation invalidates a host mutation at its actual commit boundary and reports unknown outcome", async (t) => {
  const s = await setup(t);
  await s.supervisor.activate(s.binding);
  const lease = s.supervisor.acquire(s.binding.id);
  let unblock;
  let started;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  s.setWrite(
    () =>
      new Promise((resolve) => {
        unblock = resolve;
        started();
      }),
  );
  const result = lease.call("model.write", "should never be committed", s.authority());
  await entered;
  const revoke = s.supervisor.revoke(s.binding.id);
  unblock();
  await assert.rejects(result, { code: "OUTCOME_UNKNOWN" });
  await revoke;
  assert.deepEqual(s.writes, []);
  assert.equal(s.supervisor.status(s.binding.id), "revoked");
});

test("stop closes admission while allowing a pinned lease to finish, then reaps its process", async (t) => {
  const s = await setup(t);
  await s.supervisor.activate(s.binding);
  const lease = s.supervisor.acquire(s.binding.id);
  const stopped = s.supervisor.stop(s.binding.id, 2000);
  assert.throws(() => s.supervisor.acquire(s.binding.id), { code: "CAPABILITY_UNAVAILABLE" });
  assert.equal(await lease.call("model.read", "drain", s.authority()), "read:drain");
  lease.release();
  await stopped;
  assert.equal(s.supervisor.status(s.binding.id), "off");
});

test("a crashed generation is quarantined and cannot silently restart", async (t) => {
  const s = await setup(t);
  await s.supervisor.activate(s.binding);
  const lease = s.supervisor.acquire(s.binding.id);
  await assert.rejects(lease.call("model.crash", "crash", s.authority()), {
    code: "CAPABILITY_UNAVAILABLE",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.supervisor.status(s.binding.id), "quarantined");
  await assert.rejects(s.supervisor.activate(s.binding), { code: "CAPABILITY_UNAVAILABLE" });
});

test("outer semantic grants fence reverse prompts, effects and qualification after host mode changes", async (t) => {
  const { OperationPermissions } = await import("../src/operation-permissions.ts");
  const cwd = await mkdtemp(join(tmpdir(), "jai-supervisor-permissions-"));
  const binding = {
    id: "test/model",
    version: "1.0.0",
    principal: "fixture-publisher",
    sha256: "fixture",
    cwd,
    entry: fixture,
    environment: { HOME: cwd, TMPDIR: cwd },
  };
  const prompts = [],
    effects = [],
    qualified = [];
  const permissions = new OperationPermissions({
    profile: cwd,
    manifest: () => ({
      label: "Model",
      operations: [
        { id: "provider.send", effect: "reaches-others", default: "ask", overrides: {} },
        { id: "nativeModel.write", effect: "change", default: "ask", overrides: {} },
      ],
    }),
    prompt: async ({ operation }) => {
      prompts.push(operation);
      return true;
    },
  });
  let pause = async () => {};
  const supervisor = new PluginSupervisor(nodeLauncher(fixture), {
    current: () => true,
    outbound: () => new Map([["provider.send", { ...method, event: text }]]),
    services: () =>
      new Map([
        [
          "nativeModel.write",
          {
            ...method,
            allowed: () => true,
            run: async (value, { check }) => {
              await pause();
              check();
              effects.push(value);
              return "written";
            },
          },
        ],
      ]),
    permissionContext: () => ({ chatId: "chat", planner: false, present: true }),
    authorizeOperation: (binding, operation, context, signal) =>
      permissions.authorize(binding, operation, context, signal),
    onUse: (_binding, _authority, method) => qualified.push(method),
    onStatus() {},
  });
  t.after(async () => {
    await supervisor.close();
    permissions.close();
    await rm(cwd, { recursive: true, force: true });
  });
  await supervisor.activate(binding);
  const lease = supervisor.acquire(binding.id);
  const authority = {
    chatId: "chat",
    ownerChatId: "chat",
    turnId: "turn",
    permissions: new Set(["nativeModel.write"]),
  };
  await assert.rejects(
    lease.call("provider.send", "must not ask", authority, {
      onEvent: () => permissions.setMode("auto"),
    }),
    { code: "PERMISSION_DENIED" },
  );
  assert.deepEqual(
    prompts,
    ["provider.send"],
    "stale enclosing grant suppresses a subsequent prompt",
  );
  assert.deepEqual(effects, []);
  assert.deepEqual(qualified, []);
  permissions.setMode("ask");
  let entered, unblock;
  const atBoundary = new Promise((resolve) => {
    entered = resolve;
  });
  pause = () =>
    new Promise((resolve) => {
      unblock = resolve;
      entered();
    });
  const call = lease.call("provider.send", "must not write", authority, { onEvent: () => {} });
  await atBoundary;
  permissions.setMode("auto");
  unblock();
  await assert.rejects(call, { code: "PERMISSION_DENIED" });
  assert.deepEqual(prompts, ["provider.send", "provider.send", "nativeModel.write"]);
  assert.deepEqual(effects, []);
  assert.deepEqual(
    qualified,
    [],
    "a caught reverse refusal must not qualify the stale outbound call",
  );
  lease.release();
});
