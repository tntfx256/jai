import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildNativeTool } from "../../../plugins/jai/build-native-tool.mjs";
import { stagePlugin } from "../../plugin-store/src/archive.ts";
import { ToolRegistry } from "../../engine/src/tools/registry.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import { ManagedTools } from "../src/managed-tools.ts";

const bootstrap = fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url));
const host = { workspaceRoot: tmpdir(), secret: () => null };
const webProvider = (id, content) => ({
  family: "web",
  id,
  version: "1",
  label: id,
  line: id,
  create: () => ({
    web_search: { id: `${id}-search`, version: "1", execute: async () => ({ content }) },
    web_fetch: { id: `${id}-fetch`, version: "1", execute: async () => ({ content }) },
  }),
});
const registration = (plugin) => ({ plugin, host });
const selected = (registry, name) => registry.snapshot().find((b) => b.definition.name === name);

test("installed publications preserve preview registrations and exact snapshots; failed contribution is atomic", async () => {
  const registry = new ToolRegistry();
  const preview = webProvider("preview", "preview");
  registry.registerPlugin(preview, host);
  const direct = selected(registry, "web_search");
  const old = webProvider("installed", "old");
  registry.replaceInstalledPlugins([registration(old)]);
  const first = registry
    .snapshot(registry.selectionFor("web", "installed@1"))
    .find((b) => b.definition.name === "web_search");
  assert.equal((await first.execute({}, {})).content, "old");
  const generation = registry.selectionGeneration("web_search");
  registry.replaceInstalledPlugins([registration(old)]);
  assert.equal(registry.selectionGeneration("web_search"), generation);
  assert.equal(
    registry
      .snapshot(registry.selectionFor("web", "installed@1"))
      .find((b) => b.definition.name === "web_search"),
    first,
  );
  const updated = webProvider("installed", "new");
  const conflict = webProvider("preview", "conflict");
  assert.throws(
    () => registry.replaceInstalledPlugins([registration(updated), registration(conflict)]),
    /Duplicate/,
  );
  assert.equal((await first.execute({}, {})).content, "old");
  assert.equal(registry.selectionGeneration("web_search"), generation);
  const failing = webProvider("installed", "failure");
  const factory = failing.create;
  failing.create = () => {
    const tools = factory();
    tools.web_fetch.onJobs = () => {
      throw Error("subscription failed");
    };
    return tools;
  };
  const unsubscribe = registry.onJobs(() => {});
  assert.throws(
    () => registry.replaceInstalledPlugins([registration(failing)]),
    /subscription failed/,
  );
  assert.equal((await first.execute({}, {})).content, "old");
  assert.equal(registry.selectionGeneration("web_search"), generation);
  unsubscribe();
  registry.replaceInstalledPlugins([registration(updated)]);
  assert.equal(selected(registry, "web_search"), direct);
  assert.throws(() => first.execute({}, {}), /retired/);
  const second = registry
    .snapshot(registry.selectionFor("web", "installed@1"))
    .find((b) => b.definition.name === "web_search");
  assert.notEqual(second, first);
  assert.equal((await second.execute({}, {})).content, "new");
  assert.equal(registry.providersOf([first]).length, 0);
  assert.deepEqual(registry.providersOf([second]), [{ family: "web", key: "installed@1" }]);
  assert.ok(registry.selectionGeneration("web_search") > generation);
  registry.select(registry.selectionFor("web", "installed@1"));
  assert.equal(selected(registry, "web_search"), second);
  registry.replaceInstalledPlugins([]);
  assert.equal(selected(registry, "web_search"), direct);
  assert.throws(() => second.execute({}, {}), /retired/);
  assert.equal(registry.families().find((f) => f.family === "web").providers.length, 1);
  await registry.shutdown();
});

function fakeShell(generation) {
  const jobs = new Map(),
    listeners = new Set(),
    ends = new Set();
  let closed = false;
  return {
    id: "mac-managed-bash",
    version: "2",
    supportsJobs: true,
    keepsRunning: true,
    wakeOnEnd: true,
    get closed() {
      return closed;
    },
    async execute(args, execution) {
      assert.equal(closed, false);
      const job = {
        id: `job-${generation}`,
        command: args.command,
        state: "running",
        startedAt: "2026-01-01",
        endedAt: null,
        ownerChatId: execution.ownerChatId,
        lastLine: "synthetic",
      };
      jobs.set(execution.chatId, job);
      for (const listener of listeners) listener(execution.chatId);
      return { content: "synthetic job" };
    },
    listJobs: (chatId) => (jobs.has(chatId) ? [jobs.get(chatId)] : []),
    jobOutput: (chatId, id) =>
      jobs.get(chatId)?.id === id ? { output: "synthetic output", truncated: false } : null,
    async stopJob(chatId, id) {
      const job = jobs.get(chatId);
      if (job?.id !== id) return false;
      job.state = "stopped";
      return true;
    },
    archiveJob(chatId, id) {
      const job = jobs.get(chatId);
      if (job?.id !== id) return false;
      job.archived = true;
      return true;
    },
    stopChats(ids) {
      for (const chatId of ids) jobs.delete(chatId);
    },
    stopOwners(ids) {
      for (const job of jobs.values()) if (ids.includes(job.ownerChatId)) job.state = "stopped";
    },
    onJobs(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onJobEnded(listener) {
      ends.add(listener);
      return () => ends.delete(listener);
    },
    shutdown() {
      closed = true;
      for (const [chatId, job] of jobs) {
        job.state = "stopped";
        for (const listener of listeners) listener(chatId);
      }
      listeners.clear();
      ends.clear();
    },
  };
}

test("managed Bash package: late job events, owner-only history, fresh runner on reenable and grant withdrawal", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "jai-managed-tools-")));
  const workspaceRoot = join(root, "workspaces"),
    folder = join(root, "fixture");
  await mkdir(workspaceRoot);
  await mkdir(folder);
  const artifact = await buildNativeTool("bash");
  const staged = await stagePlugin(artifact.bytes, { apiVersion: "1.0.0" }, root);
  const binding = {
    id: staged.manifest.id,
    version: staged.manifest.version,
    principal: "fixture-lineage",
    sha256: staged.sha256,
    cwd: root,
    entry: join(staged.directory, staged.manifest.entry),
    environment: { HOME: root, TMPDIR: root },
  };
  const registry = new ToolRegistry();
  const runners = [],
    changes = [];
  let granted = true,
    active = true;
  const current = (candidate) =>
    active &&
    candidate.id === binding.id &&
    candidate.principal === binding.principal &&
    candidate.sha256 === binding.sha256;
  const managed = new ManagedTools({
    registry,
    current,
    grants: () => new Set(granted ? ["native.shell"] : []),
    host: () => {
      const shell = fakeShell(runners.length + 1);
      runners.push(shell);
      return { workspaceRoot, allowPath: () => false, shell };
    },
  });
  const supervisor = new PluginSupervisor(nodeLauncher(bootstrap), {
    current,
    outbound: () => managed.outbound(staged.manifest),
    services: (candidate) => managed.services(candidate, staged.manifest),
    onStatus() {},
  });
  const unsubscribe = registry.onJobs((id) => changes.push(id));
  t.after(async () => {
    unsubscribe();
    await managed.close();
    await supervisor.close();
    await registry.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  const exec = (tool, chatId = "chat", ownerChatId = "owner") =>
    tool.execute(tool.parse({ action: "start", command: "fixture only" }), {
      chatId,
      ownerChatId,
      workspaceFolder: folder,
      turnId: "turn",
      toolCallId: "call",
      role: "chat",
      signal: new AbortController().signal,
    });
  await supervisor.activate(binding);
  assert.throws(
    () =>
      managed.prepare(supervisor, binding, {
        ...staged.manifest,
        choices: [{ kind: "tool", tag: "foreign@1" }],
      }),
    { code: "PERMISSION_DENIED" },
  );
  const one = managed.prepare(supervisor, binding, staged.manifest);
  await assert.rejects(
    managed.publish([{ ...one, binding: { ...binding, principal: "foreign" } }]),
    { code: "PERMISSION_DENIED" },
  );
  assert.equal(selected(registry, "bash"), undefined);
  await managed.publish([one]);
  const old = selected(registry, "bash");
  assert.equal((await exec(old)).content, "synthetic job");
  assert.deepEqual(changes, ["chat"]);
  assert.equal((await registry.listJobsAsync("chat"))[0].ownerChatId, "owner");
  assert.deepEqual(await registry.listJobsAsync("other"), []);
  assert.equal(await registry.stopJob("other", "job-1"), false);
  assert.equal(await registry.jobOutputAsync("other", "job-1"), null);
  granted = false;
  await assert.rejects(exec(old), { code: "CAPABILITY_UNAVAILABLE" });
  granted = true;
  const retired = managed.withdraw([binding]);
  assert.equal(selected(registry, "bash"), undefined);
  assert.throws(() => exec(old), /retired/);
  await retired;
  assert.equal(runners[0].closed, true);
  assert.equal((await registry.listJobsAsync("chat"))[0].state, "stopped");
  assert.equal((await registry.jobOutputAsync("chat", "job-1")).output, "synthetic output");
  await supervisor.stop(binding.id);
  await supervisor.activate(binding);
  const two = managed.prepare(supervisor, binding, staged.manifest);
  await managed.publish([two]);
  const next = selected(registry, "bash");
  assert.notEqual(next, old);
  assert.throws(() => exec(old), /retired/);
  assert.equal((await exec(next)).content, "synthetic job");
  assert.deepEqual(
    (await registry.listJobsAsync("chat")).map((j) => j.state),
    ["stopped", "running"],
  );
  await registry.stopOwners(["owner"]);
  assert.ok((await registry.listJobsAsync("chat")).every((j) => j.state === "stopped"));
  await registry.stopChats(["chat"]);
  assert.deepEqual(await registry.listJobsAsync("chat"), []);
  active = false;
  await managed.withdraw([binding]);
  assert.equal(runners[1].closed, true);
});
