import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, realpath, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { buildMemory } from "../../../plugins/jai/build-memory.mjs";
import { stageVerifiedFixture } from "./signed-fixture.mjs";
import { nodeLauncher } from "../src/node-launcher.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import { RemoteMutationJournal } from "../src/mutation-journal.ts";
import { MemoryEmbeddingServices, memoryMethods, memoryProxy } from "../src/memory-proxy.ts";
import { memoryReflectionOperationId } from "@jai/plugin-api/memory";

const admission = { apiVersion: "1.0.0" };
const bootstrap = fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url));
const authority = {
  chatId: "chat-fixture",
  ownerChatId: "chat-fixture",
  turnId: "turn-1",
  permissions: new Set(["memory.embed"]),
};
const authorityFor = ({ turnId, storeId }) =>
  storeId && storeId !== "personal" && storeId !== "second"
    ? undefined
    : { authority: { ...authority, turnId: turnId ?? authority.turnId } };
const request = {
  op: "add",
  name: "fixture-memory",
  text: "Use stable signed package hashes for artifact verification.",
  reason: "Fixture",
};
const context = (operationId, storeId = "personal") => ({
  operationId,
  storeId,
  turnId: "turn-1",
  handWritten: [],
});
async function setup(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-memory-plugin-")));
  const artifact = await buildMemory(admission);
  assert.deepEqual((await buildMemory(admission)).bytes, artifact.bytes);
  const staged = await stageVerifiedFixture(artifact, admission, dir);
  const data = join(dir, "plugin-data");
  await mkdir(data, { mode: 0o700 });
  const binding = { ...staged, cwd: data, environment: { HOME: data, TMPDIR: data } };
  const physical = new DatabaseSync(join(dir, "core.sqlite"));
  const journal = new RemoteMutationJournal(physical);
  const services = new MemoryEmbeddingServices();
  const supervisors = [];
  t.after(async () => {
    for (const sup of supervisors.reverse()) await sup.close();
    physical.close();
    await rm(dir, { recursive: true, force: true });
  });
  const start = async (launcher = nodeLauncher(bootstrap)) => {
    const supervisor = new PluginSupervisor(launcher, {
      current: (candidate) =>
        candidate.sha256 === binding.sha256 && candidate.principal === binding.principal,
      outbound: () => memoryMethods,
      services: () => services.services(),
      onStatus: () => {},
    });
    supervisors.push(supervisor);
    await supervisor.activate(binding);
    return supervisor;
  };
  const proxy = (supervisor, tag = "learned@4", options = {}) =>
    memoryProxy({
      supervisor,
      binding,
      tag,
      journal,
      services,
      hostAuthority: authority,
      authorityFor,
      ...options,
    });
  return { dir: data, binding, physical, journal, services, start, proxy };
}

test("verified memory plugin owns rows, renders files, recalls and verifies real learned lessons", async (t) => {
  const { dir, physical, start, proxy } = await setup(t);
  const supervisor = await start();
  const slot = await proxy(supervisor);
  assert.equal(slot.snapshot, null);
  const result = await slot.write(request, context("tool:first"));
  assert.match(result.content, /Saved memory/);
  assert.equal(result.record, result.content);
  assert.deepEqual(await slot.write(request, context("tool:first")), result);
  assert.equal((await slot.operationStatus("tool:first")).state, "committed");
  const [item] = await slot.list("personal");
  assert.equal(item.name, request.name);
  assert.equal(
    await readFile(join(dir, "knowledge", "personal", "memories", `${item.name}.md`), "utf8"),
    request.text + "\n",
  );
  assert.equal(
    physical.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='learned_items'").get().n,
    0,
  );
  const pluginDb = new DatabaseSync(join(dir, "memory.sqlite"), { readOnly: true });
  t.after(() => pluginDb.close());
  assert.equal(pluginDb.prepare("SELECT count(*) AS n FROM learned_items").get().n, 1);
  assert.equal(pluginDb.prepare("SELECT count(*) AS n FROM plugin_mutation_receipts").get().n, 1);
  assert.deepEqual(
    (await slot.recallInputs("personal")).map((m) => m.id),
    [item.id],
  );
  const corpus = [
    { name: item.name, text: item.text, source: "fixture://memory", scope: "learned" },
  ];
  const embedded = [];
  for (const tag of ["learned@1", "learned@2", "learned@3", "learned@4"]) {
    const choice = await proxy(supervisor, tag, {
      embedder: {
        embed: () => ({ backend: "fake", vector: [1, 0] }),
        embedMany: (texts) => {
          embedded.push(...texts);
          return texts.map(() => ({ backend: "fake", vector: [1, 0] }));
        },
      },
    });
    const [hit] = await choice.recall(corpus, "signed package hashes", corpus);
    assert.equal(hit.source, corpus[0].source);
    assert.equal(choice.snapshot, null);
    if (tag === "learned@3")
      assert.equal((await choice.searchMemory("signed package hashes", corpus))[0].key, 0);
  }
  assert.deepEqual(embedded, ["signed package hashes", `${item.name}: ${item.text}`]);
  await assert.rejects(slot.list("unauthorized"), { code: "PERMISSION_DENIED" });
  const second = await slot.write(
    { ...request, name: "second", text: "Other store unique data." },
    context("tool:second", "second"),
  );
  assert.match(second.content, /Saved memory/);
  const [foreign] = await slot.list("second");
  assert.equal(await slot.remove("personal", foreign.id), false);
  assert.equal((await slot.list("second")).length, 1);

  const row = {
    turn_id: "turn-reflection",
    store_id: "personal",
    outcome: "completed",
    evidence: "Fixture passed",
    outcome_source: "claimed",
    shown: "[]",
  };
  const output = await slot.parseReflection(
    JSON.stringify({
      verdicts: [],
      ops: [
        {
          op: "add",
          scope: "lasting",
          text: "Verify deterministic hashes before installing artifacts.",
        },
      ],
    }),
  );
  const options = {
    labels: [],
    reply: "Fixture passed",
    proposalIds: [],
    promptedOutcome: "completed",
    onDrop: () => {
      throw Error("Closure crossed wire");
    },
  };
  assert.deepEqual(await slot.applyReflection(row, output, options), {
    changed: true,
    dropped: [],
  });
  assert.equal(
    (await slot.operationStatus(memoryReflectionOperationId(row.turn_id))).state,
    "committed",
  );
  await slot.renderLessons("personal");
  const [lesson] = await slot.list("personal", { kind: "lesson" });
  assert.match(
    await readFile(join(dir, "knowledge", "personal", "playbook.md"), "utf8"),
    /deterministic hashes/,
  );
  const shown = [{ id: lesson.id, name: lesson.name, rev: lesson.rev }];
  assert.equal((await slot.reflectionLessons(shown, "personal"))[0].text, lesson.text);
  await assert.rejects(slot.reflectionLessons(shown, "second"), { code: "INTERNAL_ERROR" });
  assert.equal((await slot.verify(row.turn_id, "failed", "verified", "verify:one")).changed, true);
  await slot.renderLessons("personal");
  assert.equal((await slot.list("personal", { kind: "lesson" })).length, 0);
  const before = { ...row, turn_id: "turn-before" };
  assert.deepEqual(await slot.verify(before.turn_id, "failed", "user", "verify:before"), {
    storeId: null,
    changed: false,
  });
  assert.deepEqual(await slot.applyReflection(before, output, options), {
    changed: false,
    dropped: [],
  });
  assert.equal((await slot.list("personal", { kind: "lesson" })).length, 0);
  assert.equal(await slot.remove("personal", item.id), true);
  assert.equal(await slot.remove("personal", item.id), false);
  assert.equal((await slot.list("personal")).length, 0);
});

/** Interrupt a real process at the selected wire boundary: before request or after committed result but before delivery. */
function interruptMutation(method, at) {
  const launcher = nodeLauncher(bootstrap);
  return {
    launch(binding) {
      const child = launcher.launch(binding);
      let target;
      const transport = child.transport;
      return {
        ...child,
        transport: {
          send(frame) {
            if (frame.kind === "request" && frame.method === method) {
              target = frame.id;
              if (at === "before") {
                void child.stop();
                return;
              }
            }
            return transport.send(frame);
          },
          onMessage(listener) {
            return transport.onMessage((frame) => {
              if (at === "after" && frame.kind === "result" && frame.id === target) {
                void child.stop();
                return;
              }
              listener(frame);
            });
          },
          onClose: transport.onClose.bind(transport),
          close: transport.close.bind(transport),
        },
      };
    },
  };
}
test("actual process loss after durable commit recovers the receipt, never replays an unknown mutation", async (t) => {
  const { dir, start, proxy, physical } = await setup(t);
  let supervisor = await start(interruptMutation("memory.write", "after"));
  let slot = await proxy(supervisor);
  await assert.rejects(slot.write(request, context("tool:lost-ack")), { code: "OUTCOME_UNKNOWN" });
  await supervisor.close();
  supervisor = await start();
  slot = await proxy(supervisor, "learned@4", { journal: new RemoteMutationJournal(physical) });
  const recovered = await slot.operationStatus("tool:lost-ack");
  assert.equal(recovered.state, "committed");
  assert.match(recovered.value.record, /Saved memory/);
  assert.deepEqual(await slot.write(request, context("tool:lost-ack")), recovered.value);
  assert.equal((await slot.list("personal")).length, 1);
  const db = new DatabaseSync(join(dir, "memory.sqlite"), { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM learned_revisions").get().n, 1);
  db.close();
  await supervisor.close();
  supervisor = await start(interruptMutation("memory.write", "before"));
  slot = await proxy(supervisor);
  const missed = { ...request, name: "missed", text: "No delivery must not be replayed." };
  await assert.rejects(slot.write(missed, context("tool:missed")), { code: "OUTCOME_UNKNOWN" });
  await supervisor.close();
  supervisor = await start();
  slot = await proxy(supervisor);
  assert.deepEqual(await slot.operationStatus("tool:missed"), { state: "unknown" });
  await assert.rejects(slot.write(missed, context("tool:missed")), { code: "OUTCOME_UNKNOWN" });
  assert.equal((await slot.list("personal")).length, 1);
});

test("reflection receipt survives lost acknowledgement and repairs the derived playbook", async (t) => {
  const { dir, start, proxy, physical } = await setup(t);
  let supervisor = await start(interruptMutation("memory.applyReflection", "after"));
  let slot = await proxy(supervisor);
  const row = {
    turn_id: "reflect-loss",
    store_id: "personal",
    outcome: "completed",
    outcome_source: "claimed",
    evidence: "Fixture passed",
    shown: "[]",
  };
  const output = {
    verdicts: [],
    ops: [
      {
        op: "add",
        scope: "lasting",
        text: "Confirm all signed package hashes before installation.",
      },
    ],
  };
  const options = { labels: [], reply: "Fixture passed", proposalIds: [] };
  await assert.rejects(slot.applyReflection(row, output, options), { code: "OUTCOME_UNKNOWN" });
  await supervisor.close();
  supervisor = await start();
  slot = await proxy(supervisor, "learned@4", { journal: new RemoteMutationJournal(physical) });
  const status = await slot.operationStatus(memoryReflectionOperationId(row.turn_id));
  assert.deepEqual(status, { state: "committed", value: { changed: true, dropped: [] } });
  assert.equal((await slot.list("personal", { kind: "lesson" })).length, 1);
  assert.match(
    await readFile(join(dir, "knowledge", "personal", "playbook.md"), "utf8"),
    /signed package hashes/,
  );
  await assert.rejects(slot.applyReflection(row, { ...output, ops: [] }, options), {
    code: "OUTCOME_UNKNOWN",
  });
  assert.equal((await slot.list("personal", { kind: "lesson" })).length, 1);
});

test("reverse embedding denies arbitrary text, foreign invocation and expired scope", async (t) => {
  const { binding, services } = await setup(t);
  let called = 0;
  const close = services.register(binding, authority, ["approved"], {
    embed: (text) => {
      called++;
      return { backend: "fixture", vector: [text.length] };
    },
  });
  const service = services.services().get("memory.embed");
  const invocation = {
    check() {},
    signal: new AbortController().signal,
    handle: "fixture",
    emit: async () => {},
  };
  assert.equal(service.allowed(binding, { ...authority, turnId: "foreign" }), false);
  await assert.rejects(service.run(["different"], invocation, authority, binding), {
    code: "PERMISSION_DENIED",
  });
  assert.equal(called, 0);
  assert.deepEqual(await service.run(["approved"], invocation, authority, binding), [
    { backend: "fixture", vector: [8] },
  ]);
  await assert.rejects(service.run(["approved"], invocation, authority, binding), {
    code: "PERMISSION_DENIED",
  });
  close();
  assert.equal(service.allowed(binding, authority), false);
});
