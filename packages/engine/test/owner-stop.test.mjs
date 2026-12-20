import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createManagedBashTool } from "@jai/bash-plugin/bash-jobs";

const route = { id: "test:fixture", provider: "test", model: "fixture" };
const hang = (signal) =>
  new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
  );
async function until(fn) {
  const end = Date.now() + 5000;
  while (!fn()) {
    if (Date.now() > end) throw new Error("Timed out");
    await delay(10);
  }
}

test("stopping one worker kills only its jobs in a shared workspace, including a job still starting", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-owner-stop-"));
  const bash = createManagedBashTool({ workspaceRoot: dir });
  t.after(async () => {
    await bash.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = (ownerChatId, command) =>
    bash.execute(
      { action: "start", command },
      { chatId: "shared", ownerChatId, signal: new AbortController().signal },
    );
  const first = JSON.parse((await run("first", "sleep 0.5; touch first-marker")).content);
  const second = JSON.parse((await run("second", "sleep 0.25; touch second-marker")).content);
  const starting = run("first", "touch starting-marker").catch(() => null);
  await bash.stopOwners(["first"]);
  await starting;
  await delay(700);
  assert.equal(existsSync(join(dir, "shared", "first-marker")), false);
  assert.equal(existsSync(join(dir, "shared", "starting-marker")), false);
  assert.equal(existsSync(join(dir, "shared", "second-marker")), true);
  const list = JSON.parse((await bash.execute({ action: "list" }, { chatId: "shared" })).content);
  assert.equal(list.jobs.find((job) => job.jobId === first.jobId).status, "stopped");
  assert.equal(list.jobs.find((job) => job.jobId === second.jobId).status, "exited");
});

test("stopping a hidden agent waits for its managed job before its starter receives the stopped report", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-worker-stop-"));
  const registry = createMacTools({ workspaceRoot: dir });
  const started = Promise.withResolvers();
  let workerId;
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [route],
    toolRegistry: registry,
    transport: {
      async run({ messages, tools, signal }) {
        const instruction = messages.find((message) =>
          message.content.startsWith("You are an agent:"),
        );
        if (instruction) {
          const job = await tools.call({
            id: "job",
            name: "bash",
            arguments: { action: "start", command: "sleep 0.5; touch after-stop" },
          });
          assert.equal(job.isError, false);
          started.resolve();
          return hang(signal);
        }
        if (messages.findLast((m) => m.role === "user")?.content === "Start worker") {
          const result = await tools.call({
            id: "start",
            name: "agent_start",
            arguments: { brief: "Worker", acceptance: "Finish work." },
          });
          workerId = JSON.parse(result.content).agentId;
        }
        return "ok";
      },
    },
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    await engine.close();
    await registry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "Start worker");
  await started.promise;
  await engine.stopAgent(workerId);
  await engine.whenIdle();
  assert.equal(
    engine.listAgents(chat.id).find((agent) => agent.id === workerId).outcome,
    "stopped",
  );
  await delay(700);
  assert.equal(existsSync(join(dir, chat.id, "after-stop")), false);
});

test("Stop aborts only the current reply and preserves its queued user message, which Resume sends", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-chat-stop-"));
  const registry = createMacTools({ workspaceRoot: dir });
  const started = Promise.withResolvers();
  const delivered = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [route],
    toolRegistry: registry,
    transport: {
      async run({ messages, signal }) {
        const text = messages.findLast((m) => m.role === "user")?.content;
        delivered.push(text);
        if (text === "Slow reply") {
          started.resolve();
          return hang(signal);
        }
        return "Follow-up delivered";
      },
    },
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    await engine.close();
    await registry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const plain = engine.createChat("Plain");
  const slow = engine.send(plain.id, "Slow reply").catch(() => {});
  await started.promise;
  await engine.send(plain.id, "Queued steer");
  assert.equal(engine.stopReply(plain.id, engine.getChat(plain.id).messages.at(-1).id), true);
  await slow;
  // The Stop pauses the waiting message; Resume sends it.
  assert.equal(engine.getChat(plain.id).queuePaused, "stopped");
  assert.equal(delivered.includes("Queued steer"), false);
  engine.resumeQueue(plain.id);
  await until(() => delivered.includes("Queued steer"));
  await engine.whenIdle();
  const chat = engine.getChat(plain.id);
  assert.equal(chat.messages.filter((message) => message.content === "Queued steer").length, 1);
  assert.ok(chat.messages.some((message) => message.content === "Follow-up delivered"));
});

for (const failure of ["throw", "reject"]) {
  test(`stopAgent reports cleanup ${failure} after the worker run settles`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "jai-stop-failure-"));
    const registry = createMacTools({ workspaceRoot: dir });
    registry.stopOwners = () => {
      if (failure === "throw") throw new Error("cleanup failed");
      return Promise.reject(new Error("cleanup failed"));
    };
    const started = Promise.withResolvers();
    const engine = new FixtureChatEngine({
      dbPath: join(dir, "chats.sqlite"),
      routes: [route],
      toolRegistry: registry,
      transport: {
        async run({ messages, tools, signal }) {
          if (messages.some((message) => message.content.startsWith("You are an agent:"))) {
            started.resolve();
            return hang(signal);
          }
          if (messages.findLast((m) => m.role === "user")?.content === "Start")
            await tools.call({
              id: "start",
              name: "agent_start",
              arguments: { brief: "Worker", acceptance: "Finish." },
            });
          return "ok";
        },
      },
    });
    t.after(async () => {
      engine.interruptRuns();
      await engine.whenIdle();
      await engine.close();
      await registry.shutdown();
      rmSync(dir, { recursive: true, force: true });
    });
    const chat = engine.createChat();
    await engine.send(chat.id, "Start");
    await started.promise;
    const [agent] = engine.listAgents(chat.id);
    await assert.rejects(engine.stopAgent(agent.id), /Could not stop owned jobs: cleanup failed/);
    assert.equal(engine.runs.has(agent.id), false);
    assert.equal(engine.stopping.has(agent.id), false);
    assert.equal(engine.stopCleanup.has(agent.id), false);
    assert.equal(engine.getChat(agent.id).outcome, "failed");
    assert.equal(engine.getChat(agent.id).workState, "failed");
    assert.equal(engine.getChat(agent.id).messages.at(-1).status, "error");
  });
}

test("a delayed Stop cannot abort the next reply", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-stale-stop-"));
  const first = Promise.withResolvers(),
    next = Promise.withResolvers(),
    finish = Promise.withResolvers();
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    transport: {
      async run({ messages, signal }) {
        if (messages.findLast((m) => m.role === "user")?.content === "First") {
          first.resolve();
          return finish.promise;
        }
        next.resolve();
        return hang(signal);
      },
    },
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const plain = engine.createChat("Plain");
  const sent = engine.send(plain.id, "First");
  await first.promise;
  const oldId = engine.getChat(plain.id).messages.at(-1).id;
  await engine.send(plain.id, "Next");
  finish.resolve("Done");
  await sent;
  await next.promise;
  const newId = engine.getChat(plain.id).messages.at(-1).id;
  assert.notEqual(newId, oldId);
  assert.equal(engine.stopReply(plain.id, oldId), false);
  assert.equal(engine.runs.get(plain.id).signal.aborted, false);
  assert.equal(engine.stopReply(plain.id, newId), true);
  assert.equal(engine.stopReply(plain.id, newId), false);
  await engine.whenIdle();
  assert.equal(engine.stopReply(plain.id, newId), false);
});

for (const undo of [true, false])
  for (const active of [false, true])
    for (const cleanupFails of [false, true]) {
      test(`stopAgent does not change or report an agent whose chat is deleted meanwhile (${undo ? "with Undo" : "for good"}, ${active ? "active" : "queued"}, cleanup ${cleanupFails ? "fails" : "succeeds"})`, async (t) => {
        const dir = mkdtempSync(join(tmpdir(), "jai-stop-delete-"));
        const started = Promise.withResolvers(),
          cleanupStarted = Promise.withResolvers(),
          release = Promise.withResolvers();
        const registry = createMacTools({ workspaceRoot: dir });
        registry.stopOwners = async () => {
          cleanupStarted.resolve();
          await release.promise;
          if (cleanupFails) throw new Error("cleanup failed");
        };
        const engine = new FixtureChatEngine({
          dbPath: join(dir, "db.sqlite"),
          routes: [route],
          toolRegistry: registry,
          undoDeleteMs: 60_000,
          transport: {
            async run({ messages, tools, signal }) {
              if (messages.some((message) => message.content.startsWith("You are an agent:"))) {
                started.resolve();
                return hang(signal);
              }
              if (messages.findLast((m) => m.role === "user")?.content === "Start")
                await tools.call({
                  id: "start",
                  name: "agent_start",
                  arguments: { brief: "Worker", acceptance: "Finish." },
                });
              return "ok";
            },
          },
        });
        t.after(async () => {
          release.resolve();
          engine.interruptRuns();
          await engine.whenIdle();
          await engine.close();
          await registry.shutdown();
          rmSync(dir, { recursive: true, force: true });
        });
        t.mock.method(console, "error", () => {});
        const chat = engine.createChat();
        let agentId;
        if (active) {
          await engine.send(chat.id, "Start");
          await started.promise;
          agentId = engine.listAgents(chat.id)[0].id;
        } else {
          // Working with no run: it waits for a slot.
          agentId = "queued";
          engine.db
            .prepare(
              "INSERT INTO chats(id,title,role,parent_chat_id,work_state,created_at,updated_at) VALUES(?,'Queued','agent',?,'working','x','x')",
            )
            .run(agentId, chat.id);
        }
        const stopping = engine.stopAgent(agentId);
        await cleanupStarted.promise;
        const deleting = undo ? engine.scheduleChatDelete(chat.id) : engine.deleteChat(chat.id);
        release.resolve();
        await Promise.all([
          cleanupFails ? assert.rejects(stopping, /cleanup failed/) : stopping,
          deleting,
        ]);
        const reports = () =>
          engine.db
            .prepare(
              "SELECT * FROM events WHERE source_id=? AND kind='agent_reply' AND cancelled_at IS NULL",
            )
            .all(agentId);
        assert.deepEqual(reports(), []);
        assert.equal(engine.stopping.size, 0);
        if (!undo) {
          assert.equal(engine.db.prepare("SELECT count(*) AS n FROM chats").get().n, 0);
          return;
        }
        engine.undoChatDelete(chat.id);
        await engine.whenIdle();
        assert.equal(engine.getChat(agentId).workState, "ready");
        assert.equal(engine.getChat(agentId).outcome, "stopped");
        assert.deepEqual(reports(), []);
      });
    }
