import test from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { runRounds } from "../src/rounds.ts";
import { ToolRegistry, toolContracts } from "../src/tools/registry.ts";

// Every chat keeps a message sent during its run waiting (docs/design/message-queue.md): the next turn is led by it, one a turn, unless
// the user sends it now (the running turn takes it at its next step) or the queue is paused (Stop, a failure, a limit, a restart).
const route = { id: "one", provider: "test", account: "a", model: "model", contextWindow: 100_000 };

function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-queue-"));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const registry = new ToolRegistry(toolContracts).register("bash", {
    id: "fake-bash",
    version: "1",
    execute: async () => {
      entered.resolve();
      await release.promise;
      return { content: "ran", isError: false };
    },
  });
  const seen = [];
  const transport = {
    run(request) {
      const wire = request.messages.map((m) => ({ role: m.role, content: m.content }));
      seen.push(wire);
      const first = seen.length === 1;
      let round = 0;
      const session = {
        size: JSON.stringify(wire).length,
        contextWindow: request.route.contextWindow,
        async send({ onText }) {
          if (first && round++ === 0)
            return {
              calls: [{ id: "c1", name: "bash", arguments: { command: "hold" } }],
              chars: 10,
            };
          onText("done");
          return { calls: [], chars: 4 };
        },
        results(list) {
          for (const r of list) wire.push({ role: "tool", content: r.content });
        },
        steer(list) {
          wire.push(...list.map((content) => ({ role: "user", content })));
          return 10;
        },
      };
      return runRounds(session, { ...request, retry: { attempts: 0 } });
    },
  };
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [route],
    toolRegistry: registry,
    retriever: null,
    transport,
    ...options,
  });
  t.after(async () => {
    release.resolve();
    if (!engine.closed) {
      engine.interruptRuns();
      await engine.whenIdle();
      engine.close();
    }
    await registry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, entered, release, seen, dir };
}

test("a message sent during a run waits: the running turn does not read it, and the next turn is led by it", async (t) => {
  const { engine, entered, release, seen } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id);
  await entered.promise;
  const queued = await engine.send(chat.id, "Change of plan", route.id);
  assert.equal(queued.queued, true);
  assert.deepEqual(
    engine.getChat(chat.id).queuedMessages.map((m) => [m.content, m.state]),
    [["Change of plan", "waiting"]],
  );
  release.resolve();
  await first;
  await engine.whenIdle();
  assert.equal(seen.length, 2);
  assert.ok(!seen[0].some((m) => m.content === "Change of plan"));
  assert.deepEqual(seen[1].at(-1), { role: "user", content: "Change of plan" });
  const { messages, queuedMessages, queuePaused } = engine.getChat(chat.id);
  assert.deepEqual(queuedMessages, []);
  assert.equal(queuePaused, null);
  assert.equal(messages.find((m) => m.content === "Change of plan").sentNow, undefined);
});

test("Send Now gives a waiting message to the running turn at its next step, and only that one", async (t) => {
  const { engine, entered, release, seen } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id);
  await entered.promise;
  await engine.send(chat.id, "First", route.id);
  await engine.send(chat.id, "Second", route.id);
  const [firstId, secondId] = engine.getChat(chat.id).queuedMessages.map((m) => m.id);
  engine.sendNow(chat.id, secondId);
  assert.deepEqual(
    engine.getChat(chat.id).queuedMessages.map((m) => [m.content, m.state]),
    [
      ["First", "waiting"],
      ["Second", "going"],
    ],
  );
  release.resolve();
  await first;
  await engine.whenIdle();
  // The running turn took Second at its next step; First led a turn of its own after it.
  assert.deepEqual(seen[0].at(-1), { role: "user", content: "Second" });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].at(-1), { role: "user", content: "First" });
  const { messages } = engine.getChat(chat.id);
  assert.equal(messages.find((m) => m.content === "Second").sentNow, true);
  assert.equal(messages.find((m) => m.content === "First").sentNow, undefined);
  assert.throws(() => engine.sendNow(chat.id, firstId), /already been sent/);
});

test("Undo of Send Now keeps the message waiting; a message sent with now goes in at the next step", async (t) => {
  const { engine, entered, release, seen } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id);
  await entered.promise;
  await engine.send(chat.id, "Maybe", route.id);
  const [maybe] = engine.getChat(chat.id).queuedMessages;
  engine.sendNow(chat.id, maybe.id);
  engine.undoSendNow(chat.id, maybe.id);
  await engine.send(chat.id, "Now", route.id, { now: true });
  release.resolve();
  await first;
  await engine.whenIdle();
  assert.deepEqual(seen[0].at(-1), { role: "user", content: "Now" });
  assert.deepEqual(seen[1].at(-1), { role: "user", content: "Maybe" });
});

test("waiting messages go one a turn, oldest first", async (t) => {
  const { engine, entered, release, seen } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id);
  await entered.promise;
  await engine.send(chat.id, "One", route.id);
  await engine.send(chat.id, "Two", route.id);
  release.resolve();
  await first;
  await engine.whenIdle();
  assert.deepEqual(
    seen.map((wire) => wire.findLast((m) => m.role === "user").content),
    ["Start", "One", "Two"],
  );
});

test("a message with an attachment waits like any other and cannot be sent into the running turn", async (t) => {
  const { engine, entered, release, seen } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id);
  await entered.promise;
  const attachment = await engine.addDraftAttachment(chat.id, {
    filename: "note.txt",
    bytes: Buffer.from("A note.\n"),
  });
  await engine.send(chat.id, "Later", route.id, { attachmentIds: [attachment.id], now: true });
  await engine.send(chat.id, "Thanks", route.id);
  const [later] = engine.getChat(chat.id).queuedMessages;
  assert.equal(later.state, "waiting");
  assert.throws(() => engine.sendNow(chat.id, later.id), /Files go in after this reply/);
  release.resolve();
  await first;
  await engine.whenIdle();
  assert.equal(seen.length, 3);
  assert.match(seen[1].findLast((m) => m.role === "user").content, /Later/);
  assert.doesNotMatch(seen[1].findLast((m) => m.role === "user").content, /Thanks/);
  assert.equal(seen[2].findLast((m) => m.role === "user").content, "Thanks");
});

test("Stop pauses the waiting messages; Resume sends the oldest, once", async (t) => {
  const { engine, entered, seen } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id).catch((error) => error.message);
  await entered.promise;
  await engine.send(chat.id, "Instead, this", route.id);
  assert.equal(engine.stopReply(chat.id, engine.runs.get(chat.id).replyId), true);
  assert.equal(await first, "Stopped.");
  await engine.whenIdle();
  assert.equal(seen.length, 1);
  assert.equal(engine.getChat(chat.id).queuePaused, "stopped");
  assert.deepEqual(
    engine.getChat(chat.id).queuedMessages.map((m) => m.content),
    ["Instead, this"],
  );
  engine.resumeQueue(chat.id);
  await engine.whenIdle();
  assert.equal(seen.length, 2);
  assert.equal(seen[1].findLast((m) => m.role === "user").content, "Instead, this");
  const { messages, queuedMessages, queuePaused } = engine.getChat(chat.id);
  assert.deepEqual(queuedMessages, []);
  assert.equal(queuePaused, null);
  assert.equal(messages.filter((m) => m.content === "Instead, this").length, 1);
  assert.deepEqual(
    messages.filter((m) => m.role === "assistant").map((m) => m.status),
    ["interrupted", "complete"],
  );
});

test("a message typed while paused starts a turn of its own and does not end the pause", async (t) => {
  const { engine, entered, seen } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id).catch(() => {});
  await entered.promise;
  await engine.send(chat.id, "Waits", route.id);
  engine.stopReply(chat.id, engine.runs.get(chat.id).replyId);
  await first;
  await engine.whenIdle();
  await engine.send(chat.id, "Typed", route.id);
  await engine.whenIdle();
  assert.deepEqual(
    seen.map((wire) => wire.findLast((m) => m.role === "user").content),
    ["Start", "Typed"],
  );
  assert.equal(engine.getChat(chat.id).queuePaused, "stopped");
  assert.deepEqual(
    engine.getChat(chat.id).queuedMessages.map((m) => m.content),
    ["Waits"],
  );
});

test("a failed turn pauses the waiting messages; Send Now on one sends that one only", async (t) => {
  const { engine, entered, release, seen } = setup(t);
  const run = engine.transport.run;
  engine.transport.run = (request) => {
    if (seen.length === 0) return run(request).then(() => Promise.reject(new Error("broken")));
    return run(request);
  };
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id).catch(() => {});
  await entered.promise;
  await engine.send(chat.id, "A", route.id);
  await engine.send(chat.id, "B", route.id);
  release.resolve();
  await first;
  await engine.whenIdle();
  assert.equal(engine.getChat(chat.id).queuePaused, "failed");
  const [, b] = engine.getChat(chat.id).queuedMessages;
  engine.sendNow(chat.id, b.id);
  await engine.whenIdle();
  assert.deepEqual(
    seen.map((wire) => wire.findLast((m) => m.role === "user").content),
    ["Start", "B"],
  );
  assert.equal(engine.getChat(chat.id).queuePaused, "failed");
});

test("after a usage limit, what is typed goes at once on the model the user then chose, and ends the pause", async (t) => {
  // Nick's case (11 December 2026): every account hit its limit, he chose another model and typed "continue", and it waited for Resume.
  const other = { ...route, id: "two", account: "b", model: "other" };
  const { engine } = setup(t, { routes: [route, other] });
  const seen = [];
  engine.transport.isQuotaError = (error) => error?.code === "QUOTA_EXHAUSTED";
  engine.transport.run = async (request) => {
    seen.push([request.route.id, request.messages.findLast((m) => m.role === "user").content]);
    if (request.route.id === route.id)
      throw Object.assign(new Error("Usage limit reached."), { code: "QUOTA_EXHAUSTED" });
    return "done";
  };
  const chat = engine.createChat("Plain");
  await assert.rejects(engine.send(chat.id, "Start", route.id));
  await engine.whenIdle();
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
  // On the limited model it is tried at once too, and fails at once: it does not wait.
  await assert.rejects(engine.send(chat.id, "Still there?", route.id), /usage limit/i);
  await engine.whenIdle();
  assert.deepEqual(engine.getChat(chat.id).queuedMessages, []);
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
  const sent = await engine.send(chat.id, "continue", other.id);
  assert.notEqual(sent.queued, true, "the message is not held");
  await engine.whenIdle();
  assert.deepEqual(seen, [
    [route.id, "Start"],
    [route.id, "Still there?"],
    [other.id, "continue"],
  ]);
  assert.equal(engine.getChat(chat.id).queuePaused, null);
  assert.deepEqual(engine.getChat(chat.id).queuedMessages, []);
});

test("a typed turn that ends normally ends the limit's pause: a message that waited from before goes next", async (t) => {
  const { engine, seen } = setup(t);
  let limited = true;
  engine.transport.isQuotaError = (error) => error?.code === "QUOTA_EXHAUSTED";
  engine.transport.run = async (request) => {
    seen.push(request.messages.findLast((m) => m.role === "user").content);
    if (limited)
      throw Object.assign(new Error("Usage limit reached."), { code: "QUOTA_EXHAUSTED" });
    return "done";
  };
  const chat = engine.createChat("Plain");
  await assert.rejects(engine.send(chat.id, "Start", route.id));
  await engine.whenIdle();
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
  // A message that waited from before the limit: the limit's pause holds it.
  engine.insertEvent(chat.id, {
    kind: "user_reply",
    sender: "user",
    payload: { content: "Later" },
  });
  engine.wake(chat.id);
  await engine.whenIdle();
  assert.deepEqual(seen, ["Start"]);
  // Typed while the limit holds: its own turn fails, and the pause stays.
  await assert.rejects(engine.send(chat.id, "Too soon", route.id));
  await engine.whenIdle();
  assert.deepEqual(seen, ["Start", "Too soon"]);
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
  assert.deepEqual(
    engine.getChat(chat.id).queuedMessages.map((m) => m.content),
    ["Later"],
  );
  limited = false;
  await engine.send(chat.id, "Right now", route.id);
  await engine.whenIdle();
  assert.deepEqual(seen, ["Start", "Too soon", "Right now", "Later"]);
  assert.equal(engine.getChat(chat.id).queuePaused, null);
  assert.deepEqual(engine.getChat(chat.id).queuedMessages, []);
});

test("Edit changes a waiting message; a message open for editing holds the queue; Remove and Undo", async (t) => {
  const { engine, entered, release, seen } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id);
  await entered.promise;
  await engine.send(chat.id, "Draft one", route.id);
  await engine.send(chat.id, "Gone", route.id);
  const [one, gone] = engine.getChat(chat.id).queuedMessages;
  engine.editQueued(chat.id, one.id, "Final one");
  assert.throws(() => engine.editQueued(chat.id, one.id, "  "), /cannot be empty/);
  engine.removeQueued(chat.id, gone.id);
  assert.deepEqual(
    engine.getChat(chat.id).queuedMessages.map((m) => m.content),
    ["Final one"],
  );
  engine.restoreQueued(chat.id, gone.id);
  assert.deepEqual(
    engine.getChat(chat.id).queuedMessages.map((m) => m.content),
    ["Final one", "Gone"],
  );
  engine.removeQueued(chat.id, gone.id);
  engine.holdQueued(chat.id, one.id, true);
  release.resolve();
  await first;
  await engine.whenIdle();
  assert.equal(seen.length, 1);
  engine.holdQueued(chat.id, one.id, false);
  await engine.whenIdle();
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].at(-1), { role: "user", content: "Final one" });
  assert.throws(() => engine.restoreQueued(chat.id, one.id), /can’t be put back/);
});

test("waiting messages are kept across a restart, paused; Resume sends them, once", async (t) => {
  const { engine, entered, release, dir } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id).catch(() => {});
  await entered.promise;
  await engine.send(chat.id, "Before you go", route.id);
  engine.shutdown();
  release.resolve();
  await first;
  await engine.whenIdle();
  assert.deepEqual(
    engine.getChat(chat.id).queuedMessages.map((m) => m.content),
    ["Before you go"],
  );
  engine.close();
  const seen = [];
  const open = () =>
    new FixtureChatEngine({
      dbPath: join(dir, "chats.sqlite"),
      routes: [route],
      retriever: null,
      transport: {
        async run({ messages }) {
          seen.push(messages.findLast((m) => m.role === "user").content);
          return "done";
        },
      },
    });
  const second = open();
  second.recover();
  await second.whenIdle();
  assert.deepEqual(seen, []);
  assert.equal(second.getChat(chat.id).queuePaused, "restart");
  second.resumeQueue(chat.id);
  await second.whenIdle();
  assert.deepEqual(seen, ["Before you go"]);
  assert.deepEqual(second.getChat(chat.id).queuedMessages, []);
  assert.equal(second.getChat(chat.id).queuePaused, null);
  second.close();
  const third = open();
  assert.deepEqual(third.recover(), []);
  await third.whenIdle();
  assert.deepEqual(seen, ["Before you go"]);
  third.close();
});

/** Opens the database again, `times` times, and says what each launch ran by itself. */
async function relaunch(dir, times) {
  const runs = [];
  for (let launch = 0; launch < times; launch++) {
    const seen = [];
    const engine = new FixtureChatEngine({
      dbPath: join(dir, "chats.sqlite"),
      routes: [route],
      retriever: null,
      transport: {
        async run({ messages }) {
          seen.push(messages.findLast((m) => m.role === "user").content);
          throw new Error("still failing");
        },
      },
    });
    engine.recover();
    await engine.whenIdle();
    engine.close();
    runs.push(seen);
  }
  return runs;
}

test("a queued message whose turn had begun when the app quit is not sent again", async (t) => {
  const { engine, entered, release, seen, dir } = setup(t);
  const begun = Promise.withResolvers();
  const run = engine.transport.run;
  engine.transport.run = (request) => {
    if (request.messages.findLast((m) => m.role === "user").content !== "Deploy")
      return run(request);
    begun.resolve();
    return new Promise((_, reject) =>
      request.signal.addEventListener("abort", () => reject(new Error("aborted"))),
    );
  };
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id).catch(() => {});
  await entered.promise;
  await engine.send(chat.id, "Deploy", route.id);
  release.resolve();
  await first;
  await begun.promise;
  assert.equal(seen.length, 1);
  engine.shutdown();
  await engine.whenIdle();
  engine.close();
  assert.deepEqual(await relaunch(dir, 2), [[], []]);
});

test("a queued message whose turn failed is not sent again at the next launch", async (t) => {
  const { engine, entered, release, dir } = setup(t);
  const run = engine.transport.run;
  let failed = 0;
  engine.transport.run = (request) => {
    if (request.messages.findLast((m) => m.role === "user").content !== "Deploy")
      return run(request);
    failed++;
    throw new Error("broken");
  };
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id).catch(() => {});
  await entered.promise;
  await engine.send(chat.id, "Deploy", route.id);
  release.resolve();
  await first;
  await engine.whenIdle();
  assert.equal(failed, 1);
  engine.shutdown();
  await engine.whenIdle();
  engine.close();
  assert.deepEqual(await relaunch(dir, 2), [[], []]);
});

test("a report that was in the same batch is delivered again, without the message", async (t) => {
  const { engine, entered, release, dir } = setup(t);
  const begun = Promise.withResolvers();
  const run = engine.transport.run;
  engine.transport.run = (request) => {
    if (!/Deploy/.test(request.messages.findLast((m) => m.role === "user").content))
      return run(request);
    begun.resolve(request.messages.findLast((m) => m.role === "user").content);
    return new Promise((_, reject) =>
      request.signal.addEventListener("abort", () => reject(new Error("aborted"))),
    );
  };
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id).catch(() => {});
  await entered.promise;
  engine.queueEvent(chat.id, {
    kind: "agent_reply",
    sender: "agent",
    sourceId: "a1",
    payload: { title: "Look", agentId: "a1", status: "complete", content: "It is in auth.ts" },
  });
  await engine.send(chat.id, "Deploy", route.id);
  release.resolve();
  await first;
  assert.match(await begun.promise, /auth\.ts[\s\S]*Deploy/);
  engine.shutdown();
  await engine.whenIdle();
  engine.close();
  const [[report]] = await relaunch(dir, 1);
  assert.match(report, /auth\.ts/);
  assert.doesNotMatch(report, /Deploy/);
});

test("a window loaded again releases the messages it had open for editing", async (t) => {
  const { engine, entered, release, seen } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id);
  await entered.promise;
  await engine.send(chat.id, "Held", route.id);
  const [held] = engine.getChat(chat.id).queuedMessages;
  engine.holdQueued(chat.id, held.id, true);
  release.resolve();
  await first;
  await engine.whenIdle();
  assert.equal(seen.length, 1);
  engine.releaseQueueHolds();
  await engine.whenIdle();
  assert.deepEqual(seen[1].at(-1), { role: "user", content: "Held" });
});

test("a typed message leads its turn alone: a message that waits goes in the turn after it", async (t) => {
  const { engine, seen } = setup(t);
  engine.transport.run = async (request) => {
    seen.push(request.messages.filter((m) => m.role === "user").map((m) => m.content));
    return "done";
  };
  const chat = engine.createChat("Plain");
  // A message that waits while nothing runs and nothing pauses (it was left by a run that had no turn after it).
  engine.insertEvent(chat.id, { kind: "user_reply", sender: "user", payload: { content: "Old" } });
  await engine.send(chat.id, "Typed", route.id);
  await engine.whenIdle();
  assert.deepEqual(seen, [["Typed"], ["Typed", "Old"]]);
});

test("under Automatic, a turn every account's limit ended pauses the waiting messages for the limit", async (t) => {
  const { engine } = setup(t);
  engine.transport.isQuotaError = (error) => error?.code === "QUOTA_EXHAUSTED";
  engine.transport.run = async () => {
    throw Object.assign(new Error("Usage limit reached."), { code: "QUOTA_EXHAUSTED" });
  };
  const chat = engine.createChat("Plain");
  await assert.rejects(engine.send(chat.id, "Start", "automatic"), /usage limit/i);
  await engine.whenIdle();
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
});

/** The same chat with a transport whose turns take no step: each waits on its own gate, so a Send Now has no step to go in at. */
function noStep(t) {
  const ctx = setup(t);
  const gates = [];
  ctx.engine.transport.run = async (request) => {
    ctx.seen.push(request.messages.filter((m) => m.role === "user").map((m) => m.content));
    const gate = Promise.withResolvers();
    gates.push(gate);
    ctx.entered.resolve();
    await Promise.race([
      gate.promise,
      new Promise((_, reject) =>
        request.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
      ),
    ]);
    return "done";
  };
  const openAll = async () => {
    for (let i = 0; i < 5; i++) {
      gates.forEach((gate) => gate.resolve());
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return { ...ctx, gates, openAll };
}

test("Undo of Remove puts the pause back with the message: it is not sent without Resume", async (t) => {
  const { engine, entered, seen } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id).catch(() => {});
  await entered.promise;
  await engine.send(chat.id, "Only", route.id);
  engine.stopReply(chat.id, engine.runs.get(chat.id).replyId);
  await first;
  await engine.whenIdle();
  const [only] = engine.getChat(chat.id).queuedMessages;
  engine.removeQueued(chat.id, only.id);
  assert.equal(engine.getChat(chat.id).queuePaused, null, "nothing waits");
  engine.restoreQueued(chat.id, only.id);
  await engine.whenIdle();
  assert.equal(seen.length, 1);
  assert.equal(engine.getChat(chat.id).queuePaused, "stopped");
});

test("a message sent now that no step took goes by itself in the next turn: the oldest waiting one does not go with it", async (t) => {
  const { engine, entered, seen, gates, openAll } = noStep(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id);
  await entered.promise;
  await engine.send(chat.id, "A", route.id);
  await engine.send(chat.id, "B", route.id);
  const [, b] = engine.getChat(chat.id).queuedMessages;
  engine.sendNow(chat.id, b.id);
  gates[0].resolve();
  await first;
  await openAll();
  await engine.whenIdle();
  assert.deepEqual(
    seen.map((turn) => turn.at(-1)),
    ["Start", "B", "A"],
  );
});

test("a Stop takes back a Send Now no step took: the message waits, paused, and no turn starts", async (t) => {
  const { engine, entered, seen, openAll } = noStep(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id).catch(() => {});
  await entered.promise;
  await engine.send(chat.id, "Go now", route.id, { now: true });
  engine.stopReply(chat.id, engine.runs.get(chat.id).replyId);
  await first;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(engine.runs.has(chat.id), false);
  const { queuePaused, queuedMessages } = engine.getChat(chat.id);
  assert.equal(queuePaused, "stopped");
  assert.deepEqual(
    queuedMessages.map((m) => [m.content, m.state]),
    [["Go now", "waiting"]],
  );
  await openAll();
  await engine.whenIdle();
  assert.equal(seen.length, 1);
});

test("a Send Now no step took when JAI quit waits, paused, after the restart", async (t) => {
  const { engine, entered, release, dir } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id).catch(() => {});
  await entered.promise;
  await engine.send(chat.id, "Before you go", route.id, { now: true });
  engine.shutdown();
  release.resolve();
  await first;
  await engine.whenIdle();
  engine.close();
  const seen = [];
  const second = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    transport: {
      async run({ messages }) {
        seen.push(messages.findLast((m) => m.role === "user").content);
        return "done";
      },
    },
  });
  second.recover();
  await second.whenIdle();
  assert.deepEqual(seen, []);
  assert.equal(second.getChat(chat.id).queuePaused, "restart");
  assert.deepEqual(
    second.getChat(chat.id).queuedMessages.map((m) => m.state),
    ["waiting"],
  );
  second.close();
});

test("a pause ends when a step takes the last waiting message: a message queued later goes after its run", async (t) => {
  const { engine, entered, release, seen } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id).catch(() => {});
  await entered.promise;
  await engine.send(chat.id, "Waits", route.id);
  engine.stopReply(chat.id, engine.runs.get(chat.id).replyId);
  await first;
  await engine.whenIdle();
  seen.length = 0;
  const typed = engine.send(chat.id, "Typed", route.id);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const [waiting] = engine.getChat(chat.id).queuedMessages;
  engine.sendNow(chat.id, waiting.id);
  release.resolve();
  await typed;
  await engine.whenIdle();
  assert.deepEqual(engine.getChat(chat.id).queuedMessages, []);
  assert.equal(engine.getChat(chat.id).queuePaused, null);
});

test("Undo of Remove after a Resume does not pause again: the pause the removal did not end stays ended", async (t) => {
  const { engine, entered, seen } = setup(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id).catch(() => {});
  await entered.promise;
  await engine.send(chat.id, "A", route.id);
  await engine.send(chat.id, "B", route.id);
  engine.stopReply(chat.id, engine.runs.get(chat.id).replyId);
  await first;
  await engine.whenIdle();
  const [, b] = engine.getChat(chat.id).queuedMessages;
  engine.removeQueued(chat.id, b.id);
  assert.equal(engine.getChat(chat.id).queuePaused, "stopped", "A still waits");
  engine.resumeQueue(chat.id);
  await engine.whenIdle();
  engine.restoreQueued(chat.id, b.id);
  await engine.whenIdle();
  assert.equal(engine.getChat(chat.id).queuePaused, null);
  assert.deepEqual(
    seen.map((wire) => wire.findLast((m) => m.role === "user").content),
    ["Start", "A", "B"],
  );
});

/** A chat whose every turn fails on a usage limit, counting the turns. */
function limitedChat(t) {
  const ctx = setup(t);
  const runs = { n: 0 };
  ctx.engine.transport.isQuotaError = (error) => error?.code === "QUOTA_EXHAUSTED";
  ctx.engine.transport.run = async () => {
    runs.n++;
    await new Promise((resolve) => setTimeout(resolve, 2));
    throw Object.assign(new Error("Usage limit reached."), { code: "QUOTA_EXHAUSTED" });
  };
  return { ...ctx, runs };
}
/** The turns run after a while, read before a shutdown that ends a loop, if there is one, so the test fails instead of hanging. */
async function turnsAfterAWhile(engine, runs) {
  await new Promise((resolve) => setTimeout(resolve, 150));
  const n = runs.n;
  engine.shutdown();
  await engine.whenIdle();
  return n;
}

test("a report's turn that fails on a limit runs once: a waiting message the pause holds does not start it again", async (t) => {
  const { engine, runs } = limitedChat(t);
  const chat = engine.createChat("Plain");
  await assert.rejects(engine.send(chat.id, "Start", route.id));
  await engine.whenIdle();
  engine.insertEvent(chat.id, {
    kind: "user_reply",
    sender: "user",
    payload: { content: "Later" },
  });
  engine.wake(chat.id);
  await engine.whenIdle();
  assert.equal(runs.n, 1);
  engine.queueEvent(chat.id, {
    kind: "agent_reply",
    sender: "agent",
    sourceId: "a1",
    payload: { title: "Look", agentId: "a1", status: "complete", content: "Found it" },
  });
  assert.equal(await turnsAfterAWhile(engine, runs), 2);
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
  assert.deepEqual(
    engine.getChat(chat.id).queuedMessages.map((m) => m.content),
    ["Later"],
  );
});

test("a waiting message's turn that fails on a limit is not run again and again: a message typed after it runs once", async (t) => {
  const { engine, runs } = limitedChat(t);
  const chat = engine.createChat("Plain");
  // A message that waits while nothing runs and nothing pauses; its own turn then fails on the limit.
  engine.insertEvent(chat.id, { kind: "user_reply", sender: "user", payload: { content: "A" } });
  engine.wake(chat.id);
  await engine.whenIdle();
  assert.equal(runs.n, 1);
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
  // B is typed after the limit: its own turn runs at once and fails on the limit, once; A's failed turn is not run again.
  await assert.rejects(engine.send(chat.id, "B", route.id), /usage limit/i);
  const n = await turnsAfterAWhile(engine, runs);
  assert.equal(n, 2, `${n} turns`);
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
});

// Hosts read `userTurn` to decide what a turn may do without asking (operation-permissions.ts), and a request a plan can serve.
const plan = { ...route, id: "codex:plan:a", provider: "codex" };
function asking(t, fail, options = {}) {
  const turns = [],
    sent = [];
  let engine;
  const made = setup(t, {
    routes: [plan],
    restrictBackgroundPlanUsage: true,
    pluginInvocationStorage: new AsyncLocalStorage(),
    ...options,
    transport: {
      run(request) {
        const scope = engine.currentPluginInvocation();
        turns.push(scope?.userTurn);
        sent.push(scope?.userSent);
        if (fail) throw new Error(fail);
        const held = turns.length === 1;
        return runRounds(
          {
            size: 1,
            contextWindow: request.route.contextWindow,
            async send({ onText }) {
              if (held) {
                made.entered.resolve();
                await made.release.promise;
              }
              onText("done");
              return { calls: [], chars: 4 };
            },
            results() {},
          },
          { ...request, retry: { attempts: 0 } },
        );
      },
    },
  });
  engine = made.engine;
  return { ...made, turns, sent };
}

test("a message that waited for its turn is still the person's turn", async (t) => {
  const { engine, entered, release, turns, sent } = asking(t);
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", plan.id);
  await entered.promise;
  await engine.send(chat.id, "Change of plan", plan.id);
  release.resolve();
  await first;
  await engine.whenIdle();
  assert.deepEqual(turns, [true, true]);
  assert.deepEqual(sent, [true, true]);
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, "done");
});

test("Resume of an agent's report is the person's turn, and not a message they sent", async (t) => {
  const { engine, release, turns, sent } = asking(t);
  release.resolve();
  const chat = engine.createChat("Plain");
  engine.insertEvent(chat.id, {
    kind: "job_ended",
    sender: "engine",
    payload: { content: "A job ended." },
  });
  await engine.wake(chat.id, { userResume: true, preferred: plan.id });
  await engine.whenIdle();
  assert.deepEqual(turns, [true]);
  assert.deepEqual(sent, [false]);
});

test("a turn that claims no message of the person is not theirs", async (t) => {
  const { engine, turns, release } = asking(t);
  release.resolve();
  const report = (id) =>
    engine.insertEvent(id, {
      kind: "job_ended",
      sender: "engine",
      payload: { content: "A job ended." },
    });
  const woken = engine.createChat("Woken");
  report(woken.id);
  await engine.wake(woken.id)?.catch(() => {});
  // The message it was to answer was taken back between the wake and the claim.
  const taken = engine.createChat("Taken back");
  report(taken.id);
  await engine
    .runTurn(taken.id, { text: null, userMessage: true, preferred: plan.id })
    .catch(() => {});
  await engine.whenIdle();
  // Neither may spend a ChatGPT plan: no request is made.
  assert.deepEqual(turns, []);
});

test("a refused permission is said in words", async (t) => {
  const { engine } = asking(t, "PERMISSION_DENIED");
  const chat = engine.createChat("Plain");
  await assert.rejects(engine.send(chat.id, "Start", plan.id), { code: "PERMISSION_DENIED" });
  assert.equal(
    engine.getChat(chat.id).messages.at(-1).error,
    "JAI stopped this reply because something it needed was not allowed.",
  );
});
