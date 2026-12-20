import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelHistory } from "../src/index.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { OutputLimitError, runRounds } from "../src/rounds.ts";
import { ToolRegistry, toolContracts } from "../src/tools/registry.ts";
import { agentTools } from "../src/tools/agents.ts";

const route = { id: "one", provider: "test", account: "a", model: "model", contextWindow: 100_000 };

function createSession(request, stepFn) {
  const wire = request.messages.map((m) => ({ role: m.role, content: m.content }));
  let round = 0;
  return {
    size: JSON.stringify(wire).length,
    contextWindow: request.route.contextWindow,
    async send({ onText }) {
      const snapshot = wire.map((m) => ({ ...m }));
      const step = await stepFn({ round: round++, messages: snapshot, request });
      if (step.text) onText(step.text);
      const calls = step.calls ?? [];
      if (calls.length) wire.push({ role: "assistant", content: step.text ?? "", calls });
      return { calls, chars: JSON.stringify(calls).length + (step.text?.length ?? 0) };
    },
    results(list) {
      for (const r of list)
        wire.push({ role: "tool", id: r.call.id, content: r.content, isError: r.isError });
    },
    steer(messages) {
      const items = messages
        .filter((m) => typeof m === "string" && m.trim().length > 0)
        .map((content) => ({ role: "user", content }));
      if (!items.length) return 0;
      wire.push(...items);
      return JSON.stringify(items).length;
    },
  };
}

function setup(t, { transport, routes = [route] }) {
  const dir = mkdtempSync(join(tmpdir(), "jai-steering-"));
  const registry = new ToolRegistry(toolContracts)
    .register("bash", {
      id: "fake-bash",
      version: "1",
      execute: async ({ command }) => ({ content: `ran: ${command}`, isError: false }),
    })
    .register("web_search", {
      id: "fake-search",
      version: "1",
      execute: async ({ query }) => ({ content: `found: ${query}`, isError: false }),
    });
  for (const [slot, tool] of Object.entries(agentTools)) registry.register(slot, tool);
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes,
    toolRegistry: registry,
    retriever: null,
    transport,
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    await engine.close();
    await registry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return engine;
}

test("mid-turn user steering claims queued messages between tool rounds, orders them before the reply, and never replays on later turns", async (t) => {
  const toolEntered = Promise.withResolvers();
  const toolRelease = Promise.withResolvers();
  const seenRequests = [];
  const engine = setup(t, {
    transport: {
      run(request) {
        const session = createSession(request, async ({ round, messages }) => {
          seenRequests.push({ round, messages });
          if (seenRequests.length === 1 && round === 0) {
            return {
              text: "Starting check.",
              calls: [{ id: "c1", name: "web_search", arguments: { query: "tests" } }],
            };
          }
          if (round === 1) {
            return { text: "Steered to tests." };
          }
          return { text: "Follow-up done." };
        });
        const wrappedTools = request.tools
          ? {
              ...request.tools,
              async call(call) {
                toolEntered.resolve();
                await toolRelease.promise;
                return request.tools.call(call);
              },
            }
          : undefined;
        return runRounds(session, { ...request, tools: wrappedTools, retry: { attempts: 0 } });
      },
    },
  });

  const chat = engine.createChat("Plain");
  const changes = [];
  engine.on("change", (e) => {
    if (e.chatId === chat.id) changes.push(e.type);
  });

  const firstTurn = engine.send(chat.id, "Initial task");
  await toolEntered.promise;

  // Send two steer messages while the tool call is running.
  const q1 = await engine.send(chat.id, "First steer", undefined, { now: true });
  const q2 = await engine.send(chat.id, "Second steer", undefined, { now: true });
  assert.equal(q1.queued, true);
  assert.equal(q2.queued, true);
  assert.deepEqual(
    engine.getChat(chat.id).queuedMessages.map((m) => m.content),
    ["First steer", "Second steer"],
  );

  toolRelease.resolve();
  const done = await firstTurn;
  await engine.whenIdle();

  // Round 1 saw both steer messages in FIFO order after tool results, within the same turn.
  assert.equal(seenRequests.length, 2);
  assert.deepEqual(seenRequests[1].messages.slice(-2), [
    { role: "user", content: "First steer" },
    { role: "user", content: "Second steer" },
  ]);
  assert.ok(changes.includes("steered"));
  assert.deepEqual(done.queuedMessages, []);
  assert.equal(
    engine.db
      .prepare("SELECT count(*) AS n FROM events WHERE chat_id=? AND delivered_at IS NULL")
      .get(chat.id).n,
    0,
  );
  assert.equal(engine.wake(chat.id), null);

  // Transcript orders steered messages before the assistant reply so modelHistory stays aligned.
  assert.deepEqual(
    done.messages.map((m) => [m.role, m.content]),
    [
      ["user", "Initial task"],
      ["user", "First steer"],
      ["user", "Second steer"],
      ["assistant", "Starting check.\n\nSteered to tests."],
    ],
  );

  // Next turn does not replay any steered message (modelHistory joins same-batch user messages cleanly).
  await engine.send(chat.id, "Next turn");
  assert.equal(seenRequests.length, 3);
  const nextTurnMsgs = seenRequests[2].messages;
  assert.equal(nextTurnMsgs.filter((m) => m.content.includes("First steer")).length, 1);
  assert.equal(nextTurnMsgs.filter((m) => m.content.includes("Second steer")).length, 1);
  assert.equal(nextTurnMsgs.filter((m) => m.content === "Next turn").length, 1);
  const history = modelHistory(engine.getChat(chat.id).messages, (m) => engine.eventPayload(m));
  assert.deepEqual(
    history.map((m) => [m.role, m.content]),
    [
      ["user", "Initial task"],
      ["user", "First steer\n\nSecond steer"],
      ["assistant", "Starting check.\n\nSteered to tests."],
      ["user", "Next turn"],
      ["assistant", "Follow-up done."],
    ],
  );
});

test("mid-turn steering claims only user events and leaves queued agent events for post-turn wake", async (t) => {
  const toolEntered = Promise.withResolvers();
  const toolRelease = Promise.withResolvers();
  const turnInputs = [];
  const engine = setup(t, {
    transport: {
      run(request) {
        const session = createSession(request, async ({ round, messages }) => {
          turnInputs.push({
            round,
            lastUser: messages.findLast((m) => m.role === "user")?.content,
          });
          if (turnInputs.length === 1 && round === 0) {
            return { calls: [{ id: "c1", name: "web_search", arguments: { query: "status" } }] };
          }
          return { text: turnInputs.length <= 2 ? "Steered reply." : "Agent reply handled." };
        });
        const wrappedTools = request.tools
          ? {
              ...request.tools,
              async call(call) {
                toolEntered.resolve();
                await toolRelease.promise;
                return request.tools.call(call);
              },
            }
          : undefined;
        return runRounds(session, { ...request, tools: wrappedTools, retry: { attempts: 0 } });
      },
    },
  });

  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start");
  await toolEntered.promise;

  engine.queueEvent(chat.id, {
    kind: "agent_reply",
    sender: "agent",
    sourceId: "a1",
    payload: { title: "Helper", agentId: "a1", status: "completed", content: "Agent finished." },
  });
  await engine.send(chat.id, "User steer", undefined, { now: true });

  toolRelease.resolve();
  await first;
  await engine.whenIdle();

  // Turn 1 round 1 got the user steer; Turn 2 (wake) got only the agent reply, never the already-steered user message.
  assert.equal(turnInputs.length, 3);
  assert.equal(turnInputs[1].lastUser, "User steer");
  assert.match(turnInputs[2].lastUser, /Agent finished\./);
  assert.equal(
    engine.getChat(chat.id).messages.filter((m) => m.content === "User steer").length,
    1,
  );
});

test("quota exhaustion after mid-turn steering does not fail over to another route with stale history", async (t) => {
  const toolEntered = Promise.withResolvers();
  const toolRelease = Promise.withResolvers();
  const attempts = [];
  const r1 = { ...route, id: "r1", model: "m1", identity: "id1" };
  const r2 = { ...route, id: "r2", model: "m2", identity: "id2" };
  const engine = setup(t, {
    routes: [r1, r2],
    transport: {
      isQuotaError: (err) => err?.code === "QUOTA_EXHAUSTED",
      run(request) {
        attempts.push(request.route.id);
        const isWake = request.messages.some((m) => m.role === "assistant");
        const session = createSession(request, async ({ round }) => {
          if (isWake) return { text: "Reports noted." };
          if (round === 0) {
            toolEntered.resolve();
            await toolRelease.promise;
            return {
              calls: [{ id: "bad", name: "unknown_tool", arguments: {}, invalid: "Unknown tool" }],
            };
          }
          throw Object.assign(new Error("quota"), { code: "QUOTA_EXHAUSTED" });
        });
        return runRounds(session, { ...request, retry: { attempts: 0 } });
      },
    },
  });

  const chat = engine.createChat("Plain");
  const run = engine.send(chat.id, "Go");
  await toolEntered.promise;
  await engine.send(chat.id, "Mid-turn steer", undefined, { now: true });
  toolRelease.resolve();

  await assert.rejects(run, /quota/);
  assert.deepEqual(attempts, ["r1"]);
  assert.deepEqual(engine.getChat(chat.id).queuedMessages, []);
});

test(`shutdown/restart after mid-turn steer does not send it again, without duplicating the steered user message`, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-steer-recover-"));
  const dbPath = join(dir, "chats.sqlite");
  const registry = new ToolRegistry(toolContracts).register("web_search", {
    id: "fake-search",
    version: "1",
    execute: async ({ query }) => ({ content: `found: ${query}`, isError: false }),
  });
  const toolEntered = Promise.withResolvers();
  const toolRelease = Promise.withResolvers();
  const enteredRound1 = Promise.withResolvers();
  const round1Hang = Promise.withResolvers();
  let engine = new FixtureChatEngine({
    dbPath,
    routes: [route],
    toolRegistry: registry,
    retriever: null,
    transport: {
      run(request) {
        const session = createSession(request, async ({ round }) => {
          if (round === 0)
            return { calls: [{ id: "s1", name: "web_search", arguments: { query: "first" } }] };
          enteredRound1.resolve();
          await round1Hang.promise;
          return { text: "never reached" };
        });
        const wrappedTools = request.tools
          ? {
              ...request.tools,
              async call(call) {
                toolEntered.resolve();
                await toolRelease.promise;
                return request.tools.call(call);
              },
            }
          : undefined;
        return runRounds(session, { ...request, tools: wrappedTools, retry: { attempts: 0 } });
      },
    },
  });

  t.after(async () => {
    toolRelease.resolve();
    round1Hang.resolve();
    if (!engine.closed) {
      engine.interruptRuns();
      await engine.whenIdle();
      await engine.close();
    }
    await registry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  const chat = engine.createChat("Plain");

  // Queue the steer deterministically while round 0 tool call is paused so claimSteering() runs before round 1 hangs.
  const firstRun = engine.send(chat.id, "Initial prompt").catch(() => {});
  await toolEntered.promise;
  await engine.send(chat.id, "Restart steer", undefined, { now: true });
  toolRelease.resolve();
  await enteredRound1.promise;

  // Steer is claimed in SQLite with delivered_at NULL while round 1 is in flight.
  assert.equal(
    engine.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE chat_id=? AND claimed_at IS NOT NULL AND delivered_at IS NULL",
      )
      .get(chat.id).n,
    1,
  );

  engine.interruptRuns();
  round1Hang.resolve();
  await firstRun;
  await engine.whenIdle();
  await engine.close();

  const recoveredRequests = [];
  engine = new FixtureChatEngine({
    dbPath,
    routes: [route],
    toolRegistry: registry,
    retriever: null,
    transport: {
      run(request) {
        recoveredRequests.push(request.messages.map((m) => ({ role: m.role, content: m.content })));
        return "Recovered answer";
      },
    },
  });
  // A plain chat has Bash, so a message whose turn had begun is not sent again, as a typed one is not.
  assert.deepEqual(engine.recover(), []);
  await engine.whenIdle();

  assert.equal(recoveredRequests.length, 0);
  const after = engine.getChat(chat.id);
  assert.equal(
    after.messages.filter((m) => m.role === "user" && m.content === "Restart steer").length,
    1,
  );
  assert.equal(
    engine.db
      .prepare("SELECT count(*) AS n FROM events WHERE chat_id=? AND delivered_at IS NULL")
      .get(chat.id).n,
    0,
  );
  assert.equal(after.messages.at(-1).status, "interrupted");
  await engine.send(chat.id, "Go on", route.id);
  const request = recoveredRequests[0].map((m) => m.content);
  assert.equal(request.filter((content) => content === "Go on").length, 1);
  assert.equal(request.filter((content) => content.includes("Restart steer")).length, 1);
});

test("in-process error after claimSteering triggers one wake retry without duplicating user messages, and stops after repeated failures", async (t) => {
  const toolEntered = Promise.withResolvers();
  const toolRelease = Promise.withResolvers();
  let sendAttempts = 0;
  const seenTurns = [];
  const engine = setup(t, {
    transport: {
      run(request) {
        seenTurns.push(request.messages.map((m) => ({ role: m.role, content: m.content })));
        const session = createSession(request, async ({ round }) => {
          if (seenTurns.length === 1 && round === 0) {
            return { calls: [{ id: "c1", name: "web_search", arguments: { query: "init" } }] };
          }
          sendAttempts++;
          if (seenTurns.length === 1 && round === 1) throw new Error("Transient round 1 failure");
          return { text: "Answered on retry." };
        });
        const wrappedTools = request.tools
          ? {
              ...request.tools,
              async call(call) {
                toolEntered.resolve();
                await toolRelease.promise;
                return request.tools.call(call);
              },
            }
          : undefined;
        return runRounds(session, { ...request, tools: wrappedTools, retry: { attempts: 0 } });
      },
    },
  });

  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Initial question");
  await toolEntered.promise;
  await engine.send(chat.id, "Steer correction", undefined, { now: true });
  toolRelease.resolve();

  await assert.rejects(first, /Transient round 1 failure/);
  await engine.whenIdle();

  assert.equal(seenTurns.length, 2);
  assert.equal(sendAttempts, 2);
  const after = engine.getChat(chat.id);
  assert.equal(
    after.messages.filter((m) => m.role === "user" && m.content === "Steer correction").length,
    1,
  );
  assert.equal(after.messages.at(-1).content, "Answered on retry.");
  assert.equal(
    engine.db
      .prepare("SELECT count(*) AS n FROM events WHERE chat_id=? AND delivered_at IS NULL")
      .get(chat.id).n,
    0,
  );

  // Persistent failure on a steered turn stops after the single retry (never loops infinitely).
  const toolEntered2 = Promise.withResolvers();
  const toolRelease2 = Promise.withResolvers();
  let turns2 = 0;
  const engine2 = setup(t, {
    transport: {
      run(request) {
        const idx = ++turns2;
        const session = createSession(request, async ({ round }) => {
          if (idx === 1 && round === 0) {
            return { calls: [{ id: "c2", name: "web_search", arguments: { query: "init2" } }] };
          }
          throw new Error("Always down");
        });
        const wrappedTools = request.tools
          ? {
              ...request.tools,
              async call(call) {
                toolEntered2.resolve();
                await toolRelease2.promise;
                return request.tools.call(call);
              },
            }
          : undefined;
        return runRounds(session, { ...request, tools: wrappedTools, retry: { attempts: 0 } });
      },
    },
  });
  const chat2 = engine2.createChat("Plain");
  const first2 = engine2.send(chat2.id, "Start fail");
  await toolEntered2.promise;
  await engine2.send(chat2.id, "Persistent steer", undefined, { now: true });
  toolRelease2.resolve();
  await assert.rejects(first2, /Always down/);
  await engine2.whenIdle();
  assert.equal(turns2, 2);
  assert.equal(
    engine2
      .getChat(chat2.id)
      .messages.filter((m) => m.role === "user" && m.content === "Persistent steer").length,
    1,
  );
  assert.equal(
    engine2.db.prepare("SELECT attempts FROM event_batches WHERE chat_id=?").get(chat2.id).attempts,
    2,
  );
});

test("mid-turn steer updates turn.originId for subsequent agent_start while keeping pre-steer children intact", async (t) => {
  const preToolEntered = Promise.withResolvers();
  const preToolRelease = Promise.withResolvers();
  const agentRequests = [];
  const engine = setup(t, {
    transport: {
      run(request) {
        const isAgent = request.messages.some((m) => m.content.includes("You are an agent:"));
        if (isAgent) {
          agentRequests.push(request.messages.map((m) => m.content).join("\n"));
          return Promise.resolve("Agent done.\nEvidence: checked.\nOutcome: completed");
        }
        const isWake = request.messages.some((m) => m.role === "assistant");
        const session = createSession(request, async ({ round }) => {
          if (isWake) return { text: "Reports noted." };
          if (round === 0) {
            return {
              calls: [
                {
                  id: "pre",
                  name: "agent_start",
                  arguments: { brief: "Pre-steer agent\nInspect A.", acceptance: "Done A." },
                },
                { id: "wait", name: "web_search", arguments: { query: "pause" } },
              ],
            };
          }
          if (round === 1) {
            return {
              calls: [
                {
                  id: "post",
                  name: "agent_start",
                  arguments: { brief: "Post-steer agent\nInspect B.", acceptance: "Done B." },
                },
              ],
            };
          }
          return { text: "Delegated both." };
        });
        const wrappedTools = request.tools
          ? {
              ...request.tools,
              async call(call) {
                if (call.name === "web_search") {
                  preToolEntered.resolve();
                  await preToolRelease.promise;
                }
                return request.tools.call(call);
              },
            }
          : undefined;
        return runRounds(session, { ...request, tools: wrappedTools, retry: { attempts: 0 } });
      },
    },
  });

  const chat = engine.createChat("Plain");
  const run = engine.send(chat.id, "Inspect A");
  await preToolEntered.promise;
  await engine.send(chat.id, "Correction: inspect B instead", undefined, { now: true });
  preToolRelease.resolve();
  await run;
  await engine.whenIdle();

  const agents = engine.db
    .prepare(
      "SELECT id,title,origin_message_id AS originMessageId FROM chats WHERE role='agent' ORDER BY rowid",
    )
    .all();
  assert.equal(agents.length, 2);
  assert.notEqual(agents[0].originMessageId, agents[1].originMessageId);
  const steerMsg = engine
    .getChat(chat.id)
    .messages.find((m) => m.content === "Correction: inspect B instead");
  assert.equal(agents[1].originMessageId, steerMsg.id);
  // An agent sees its brief, not the conversation that started it.
  assert.equal(agentRequests.length, 2);
  assert.ok(!agentRequests.some((body) => body.includes("Correction: inspect B instead")));
});

test("oversized mid-turn steer overflowing hardFinal stays unclaimed and is delivered on the post-turn wake", async (t) => {
  const toolEntered = Promise.withResolvers();
  const toolRelease = Promise.withResolvers();
  const smallRoute = { ...route, contextWindow: 10_000 };
  const turnSeen = [];
  const engine = setup(t, {
    routes: [smallRoute],
    transport: {
      run(request) {
        const turnIdx = turnSeen.length;
        turnSeen.push(request.messages.map((m) => m.content));
        const session = createSession(request, async ({ round }) => {
          if (turnIdx === 0 && round === 0) {
            return { calls: [{ id: "c1", name: "web_search", arguments: { query: "check" } }] };
          }
          return { text: turnIdx === 0 ? "Turn 1 done." : "Wake handled oversized steer." };
        });
        const wrappedTools = request.tools
          ? {
              ...request.tools,
              async call(call) {
                if (turnIdx === 0) {
                  toolEntered.resolve();
                  await toolRelease.promise;
                  // Large tool output leaves ~15k under hardFinal (~38k) so a 20k steer overflows Turn 1 but fits Turn 2.
                  return { content: "R".repeat(16_000), isError: false };
                }
                return request.tools.call(call);
              },
            }
          : undefined;
        return runRounds(session, { ...request, tools: wrappedTools, retry: { attempts: 0 } });
      },
    },
  });

  const chat = engine.createChat("Plain");
  const oversized = "Z".repeat(20_000);
  const first = engine.send(chat.id, "Start");
  await toolEntered.promise;
  await engine.send(chat.id, oversized, undefined, { now: true });
  toolRelease.resolve();

  await first;
  await engine.whenIdle();

  assert.equal(turnSeen.length, 2);
  assert.ok(!turnSeen[0].some((c) => c.includes(oversized)));
  assert.ok(turnSeen[1].some((c) => c.includes(oversized)));
  assert.equal(
    engine.db
      .prepare("SELECT count(*) AS n FROM events WHERE chat_id=? AND delivered_at IS NULL")
      .get(chat.id).n,
    0,
  );
});

test("an exhausted output cap after claimed steering does not reopen the session or repeat completed tools", async (t) => {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  let sessions = 0,
    sends = 0,
    toolCalls = 0;
  const engine = setup(t, {
    transport: {
      run(request) {
        sessions++;
        const session = createSession(request, async ({ round }) => {
          sends++;
          if (round === 0)
            return { calls: [{ id: "first", name: "web_search", arguments: { query: "once" } }] };
          throw new OutputLimitError("output cap", { inputTokens: 10, outputTokens: 5 });
        });
        const tools = {
          ...request.tools,
          async call(call) {
            toolCalls++;
            entered.resolve();
            await release.promise;
            return request.tools.call(call);
          },
        };
        return runRounds(session, { ...request, tools, retry: { attempts: 0 } });
      },
    },
  });
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start");
  await entered.promise;
  await engine.send(chat.id, "Steer correction", undefined, { now: true });
  release.resolve();
  await assert.rejects(first, { code: "OUTPUT_LIMIT" });
  await engine.whenIdle();
  assert.equal(sessions, 1);
  assert.equal(sends, 4);
  assert.equal(toolCalls, 1);
  assert.equal(
    engine
      .getChat(chat.id)
      .messages.filter((m) => m.role === "user" && m.content === "Steer correction").length,
    1,
  );
  assert.equal(
    engine.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE chat_id=? AND claimed_at IS NOT NULL AND delivered_at IS NULL",
      )
      .get(chat.id).n,
    1,
  );
  assert.deepEqual(
    engine.listRounds(chat.id).map((r) => r.outputLimit),
    [null, "retry", "retry", "stop"],
  );
});
