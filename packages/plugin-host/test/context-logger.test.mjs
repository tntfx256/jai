import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, realpath, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildContextLogger } from "../../../plugins/jai/build-context-logger.mjs";
import { stageVerifiedFixture } from "./signed-fixture.mjs";
import { contextSystems } from "../../plugins/context/src/slots.ts";
import { ContextManager, ModelCompactor } from "../../plugins/context/src/context.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import { contextMethods, ContextHostServices, contextProxy } from "../src/context-proxy.ts";
import { loggerMethods, loggerProxy } from "../src/logger-proxy.ts";
import { LOG_DEFAULTS } from "@jai/plugin-api/logger";
const admission = { apiVersion: "1.1.0" };
const bootstrap = fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url));
const authority = {
  chatId: "chat-1",
  ownerChatId: "chat-1",
  turnId: "turn-1",
  permissions: new Set([
    "context.modelCall",
    "context.retrieve",
    "context.loadToolCalls",
    "context.loadAttachmentText",
  ]),
};
const hostAuthority = { ...authority, permissions: new Set() };
async function setup(t, name) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-context-logger-")));
  const artifact = await buildContextLogger(name, admission);
  assert.deepEqual((await buildContextLogger(name, admission)).bytes, artifact.bytes);
  const binding = await stageVerifiedFixture(artifact, admission, dir);
  const services = new ContextHostServices();
  const supervisor = new PluginSupervisor(nodeLauncher(bootstrap), {
    current: (candidate) =>
      candidate.sha256 === binding.sha256 && candidate.principal === binding.principal,
    outbound: () => (name === "context" ? contextMethods : loggerMethods),
    services: () => (name === "context" ? services.services() : new Map()),
    onStatus: () => {},
  });
  t.after(async () => {
    await supervisor.close();
    await rm(dir, { recursive: true, force: true });
  });
  await supervisor.activate(binding);
  return { binding, supervisor, services, dir };
}
const summary = [
  "Goal & Constraints",
  "Files & Artifacts",
  "Decisions & Evidence",
  "Failed Attempts / Avoid",
  "Current State & Next Step",
]
  .map((title) => `## ${title}\n- fixture`)
  .join("\n");
const route = { id: "test", provider: "test", model: "m", contextWindow: 32_000 };
const history = (count, chars) =>
  Array.from({ length: count }, (_, i) => ({
    id: `message-${i}`,
    role: i % 2 ? "assistant" : "user",
    status: "complete",
    content: `Turn ${i}: ` + "a".repeat(chars),
  }));
test("actual verified Context archive compacts through scoped reverse services and batches shaping", async (t) => {
  const { binding, supervisor, services } = await setup(t, "context");
  const proxy = await contextProxy({
    binding,
    supervisor,
    services,
    tag: "jai@1",
    hostAuthority,
    authorityFor: () => ({ authority }),
  });
  const messages = history(19, 5000);
  const prompts = [],
    loaded = [];
  const request = {
    messages,
    route,
    chatId: authority.chatId,
    summary: null,
    compactedThrough: null,
  };
  const result = await proxy.prepare(authority.chatId, request, {
    modelCall: async (v) => {
      prompts.push(v);
      return summary;
    },
    retrieve: async () => ({ backend: "fixture", messages: [] }),
    loadToolCalls: async (ids) => {
      loaded.push(...ids);
      return [];
    },
    loadAttachmentText: async () => ({}),
  });
  assert.ok(prompts.length > 0, "compaction called the actual host");
  assert.equal(result.summary, summary);
  assert.ok(result.compactedThrough);
  const direct = await new ContextManager({ kind: "jai" }).prepare({
    ...request,
    compactor: new ModelCompactor({ run: async () => summary }),
    retriever: { retrieve: async () => ({ backend: "fixture", messages: [] }) },
  });
  assert.deepEqual(result.messages, direct.messages);
  assert.equal(result.compactedThrough, direct.compactedThrough);
  assert.deepEqual([...new Set(loaded)].sort(), messages.map((m) => m.id).sort());
  for (const tag of ["jai@1", "claude-code@1", "codex@1"]) {
    const slot = await contextProxy({
      binding,
      supervisor,
      services,
      tag,
      hostAuthority,
      authorityFor: () => ({ authority }),
    });
    const actual = await slot.budget({ provider: "test" }),
      expected = await contextSystems[tag].budget({ provider: "test" });
    assert.equal(actual?.hard, expected?.hard);
    const items = [{ text: "short" }, { text: "x".repeat(60_000), spillPath: "/tmp/fixture.txt" }];
    assert.deepEqual(
      await slot.shapeResults(items),
      items.map((item) => contextSystems[tag].shapeResult(item.text, () => item.spillPath)),
    );
  }
  const quota = Object.assign(new Error("fixture provider quota"), {
    code: "QUOTA_EXHAUSTED",
    resetSeconds: 600,
    scope: "account-fixture",
  });
  let attempts = 0;
  await assert.rejects(
    proxy.prepare(authority.chatId, request, {
      modelCall: async () => {
        attempts++;
        throw quota;
      },
      loadAttachmentText: async () => ({}),
    }),
    (error) => error === quota,
  );
  assert.equal(attempts, 1);
  await assert.rejects(
    proxy.prepare(
      "other",
      { ...request, chatId: "other" },
      { loadAttachmentText: async () => ({}) },
    ),
    { code: "PERMISSION_DENIED" },
  );
});
test("Context services reject forged attachments, tool IDs and stale scopes", async (t) => {
  const { binding, services } = await setup(t, "context");
  let reads = 0;
  const scope = services.register(
    binding,
    authority,
    {
      chatId: authority.chatId,
      messages: [
        {
          id: "message-1",
          role: "user",
          content: "text",
          parts: [{ type: "text_file", attachmentId: "attachment-1", text: "" }],
        },
      ],
    },
    {
      loadToolCalls: async () => {
        reads++;
        return [];
      },
      loadAttachmentText: async () => ({ "attachment-1": "owned", "attachment-2": "foreign" }),
    },
  );
  const invoke = {
    check() {},
    signal: new AbortController().signal,
    handle: "fixture",
    emit: async () => {},
  };
  const tool = services.services().get("context.loadToolCalls");
  const attachments = services.services().get("context.loadAttachmentText");
  await assert.rejects(tool.run(["message-2"], invoke, scope.authority, binding), {
    code: "PERMISSION_DENIED",
  });
  await assert.rejects(attachments.run(["attachment-2"], invoke, scope.authority, binding), {
    code: "PERMISSION_DENIED",
  });
  assert.deepEqual(await attachments.run(["attachment-1"], invoke, scope.authority, binding), {
    "attachment-1": "owned",
  });
  scope.close();
  await assert.rejects(tool.run(["message-1"], invoke, scope.authority, binding), {
    code: "PERMISSION_DENIED",
  });
  assert.equal(reads, 0);
});
test("verified Logger writes ordered redacted events in its own data directory and removes owned chat logs", async (t) => {
  const { binding, supervisor, dir } = await setup(t, "logger");
  const logger = loggerProxy({
    supervisor,
    binding,
    hostAuthority,
    authorityFor: (chatId) => ({ ...authority, chatId }),
  });
  const turn = await logger.open(
    { chatId: "chat-1", replyId: "reply-1", title: "fixture" },
    { root: "/outside-not-used", caps: LOG_DEFAULTS },
  );
  const writes = [
    turn.write("first", { authorization: "fixture-secret" }),
    turn.write("second", { counter: 2 }),
  ];
  await Promise.all(writes);
  await turn.close();
  assert.equal(turn.paths.length, 1);
  assert.ok(turn.paths[0].startsWith(join(dir, "logs", "chat-1")));
  const lines = (await readFile(turn.paths[0], "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    lines.map((line) => line.kind),
    ["file", "first", "second"],
  );
  assert.equal(lines[1].authorization, "[redacted]");
  assert.ok((await logger.usage("/outside")).bytes > 0);
  const old = join(dir, "logs", "chat-1", "2020-01-01.jsonl");
  await writeFile(old, "{}\n");
  assert.deepEqual(await logger.overCaps("/outside", LOG_DEFAULTS), {
    files: 1,
    bytes: 3,
    days: 1,
  });
  const pruned = await logger.prune("/outside", LOG_DEFAULTS);
  assert.deepEqual([pruned.files, pruned.bytes], [1, 3]);
  await assert.rejects(readFile(old), { code: "ENOENT" });
  assert.equal(supervisor.failure(binding.id), null);
  assert.equal(await logger.chatFolder("/outside", "chat-1"), join(dir, "logs", "chat-1"));
  await assert.rejects(logger.chatFolder("/outside", "../outside"));
  await logger.removeChat("/outside", "chat-1");
  assert.equal(await logger.chatFolder("/outside", "chat-1"), null);
});

test("a log that is opened twice at once is one log for the plugin, and can be opened again after it", async (t) => {
  const { binding, supervisor } = await setup(t, "logger");
  const called = [];
  const seen = {
    acquire: (...args) => {
      const lease = supervisor.acquire(...args);
      return {
        call: (method, value, ...rest) => {
          called.push(method === "logger.write" ? value.kind : method);
          return lease.call(method, value, ...rest);
        },
        release: () => lease.release(),
      };
    },
    recordUse: (...args) => supervisor.recordUse(...args),
  };
  const logger = loggerProxy({
    supervisor: seen,
    binding,
    hostAuthority,
    authorityFor: (chatId) => ({ ...authority, chatId }),
  });
  const open = () =>
    logger.open(
      { chatId: "chat-1", replyId: "reply-1", title: "" },
      { root: "/outside-not-used", caps: LOG_DEFAULTS },
    );
  // As the engine does: the reflection opens the reply's log while the reply still writes to it.
  const [reply, reflection] = await Promise.all([open(), open()]);
  await reflection.write("reflection_start");
  await reply.write("end");
  await reply.close();
  await reflection.write("reflection_end");
  const closing = reflection.close();
  const again = await open();
  await closing;
  await again.write("later");
  await again.close();
  assert.equal(
    called.join(" "),
    "logger.open reflection_start end reflection_end logger.close logger.open later logger.close",
  );
  const lines = (await readFile(reply.paths[0], "utf8")).trim().split("\n");
  assert.deepEqual(
    lines.map((line) => JSON.parse(line).kind),
    ["file", "reflection_start", "end", "reflection_end", "later"],
  );
  assert.deepEqual([reflection.paths, again.paths], [reply.paths, reply.paths]);
  assert.equal(supervisor.failure(binding.id), null);
});

test("revoking an installed Context aborts the host-owned compaction request", async (t) => {
  const { binding, supervisor, services } = await setup(t, "context");
  const proxy = await contextProxy({
    binding,
    supervisor,
    services,
    tag: "jai@1",
    hostAuthority,
    authorityFor: () => ({ authority }),
  });
  let entered, stopped;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const aborted = new Promise((resolve) => {
    stopped = resolve;
  });
  const pending = proxy.prepare(
    authority.chatId,
    {
      chatId: authority.chatId,
      messages: history(19, 5000),
      route,
      summary: null,
      compactedThrough: null,
    },
    {
      modelCall: async (_input, signal) => {
        assert.ok(signal);
        entered();
        return new Promise((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              stopped();
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
      loadToolCalls: async () => [],
      loadAttachmentText: async () => ({}),
    },
  );
  const refusal = assert.rejects(pending);
  await started;
  await supervisor.revoke(binding.id);
  await Promise.race([
    aborted,
    new Promise((_, reject) => {
      const timeout = setTimeout(() => reject(new Error("Compaction was not aborted")), 1000);
      timeout.unref();
    }),
  ]);
  await refusal;
});
