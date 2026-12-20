import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, realpath, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildContextLogger } from "../../../plugins/jai/build-context-logger.mjs";
import { stagePlugin } from "../../plugin-store/src/archive.ts";
import { digest } from "../../plugin-store/src/json.ts";
import { initializeTrust, keyId, signDocument } from "../../plugin-store/src/trust.ts";
import { signPublisherArtifact } from "../../plugin-store/src/publisher.ts";
import {
  acceptMarketplaceMetadata,
  verifyMarketplaceArtifact,
} from "../../plugin-store/src/verify.ts";
import { contextSystems } from "../../plugins/context/src/slots.ts";
import { ContextManager, ModelCompactor } from "../../plugins/context/src/context.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import { contextMethods, ContextHostServices, contextProxy } from "../src/context-proxy.ts";
import { loggerMethods, loggerProxy } from "../src/logger-proxy.ts";
import { LOG_DEFAULTS } from "@jai/plugin-api/logger";
const admission = { apiVersion: "1.0.0" };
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
  // Validate the production Ed25519 proof path before staging the package.
  const root = generateKeyPairSync("ed25519"),
    delegate = generateKeyPairSync("ed25519"),
    publisher = generateKeyPairSync("ed25519");
  const now = Date.now(),
    dates = {
      issuedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
    };
  const json = (value) => Buffer.from(JSON.stringify(value));
  const rootId = keyId(root.publicKey);
  const delegation = signDocument(
    "delegation",
    json({
      format: 1,
      root: rootId,
      epoch: 1,
      key: delegate.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      keyId: keyId(delegate.publicKey),
      scope: ["index", "revocations"],
      revokedKeyIds: [],
      ...dates,
    }),
    root.privateKey,
  );
  const revocations = signDocument(
    "revocations",
    json({ format: 1, root: rootId, epoch: 1, sequence: 1, decisions: [], ...dates }),
    delegate.privateKey,
  );
  const entry = {
    kind: "plugin",
    id: artifact.inspected.manifest.id,
    version: artifact.inspected.manifest.version,
    sha256: artifact.inspected.sha256,
    manifestSha256: artifact.inspected.manifestSha256,
    size: artifact.bytes.length,
    publisher: artifact.inspected.manifest.publisher,
    identity: {
      publisherId: "jai",
      lineageId: "fixture",
      policy: "ed25519",
      keyId: keyId(publisher.publicKey),
      publicKey: publisher.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    },
    proof: { policy: "ed25519", sha256: "0".repeat(64) },
  };
  const publisherProof = signPublisherArtifact(entry, publisher.privateKey);
  entry.proof.sha256 = digest(publisherProof);
  const index = signDocument(
    "index",
    json({
      format: 1,
      root: rootId,
      epoch: 1,
      sequence: 1,
      revocations: { epoch: 1, sequence: 1, sha256: digest(revocations.bytes) },
      entries: [entry],
      ...dates,
    }),
    delegate.privateKey,
  );
  const proof = { delegation, index, revocations, publisherProof };
  const accepted = acceptMarketplaceMetadata(
    root.publicKey,
    initializeTrust(root.publicKey),
    proof,
    now,
  );
  const verified = await verifyMarketplaceArtifact(
    root.publicKey,
    accepted.state,
    proof,
    entry,
    artifact.bytes,
    now,
    admission,
  );
  assert.equal(verified.kind, "plugin");
  const staged = await stagePlugin(artifact.bytes, admission, dir);
  const binding = {
    id: staged.manifest.id,
    version: staged.manifest.version,
    principal: "fixture-lineage",
    sha256: staged.sha256,
    cwd: dir,
    entry: join(staged.directory, staged.manifest.entry),
    environment: { HOME: dir, TMPDIR: dir },
  };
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
  assert.equal(await logger.chatFolder("/outside", "chat-1"), join(dir, "logs", "chat-1"));
  await assert.rejects(logger.chatFolder("/outside", "../outside"));
  await logger.removeChat("/outside", "chat-1");
  assert.equal(await logger.chatFolder("/outside", "chat-1"), null);
});
