import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVENT_LIMITS, loopText } from "../src/index.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";

// The loop check (Nick, 10 December 2026: "remove the daily cap, keep only a loop check"). Since the user last spoke in a chat, a wake
// waits when an agent sends the same report, or reports itself stuck, loopRepeats times; the chat may not send an agent the same message
// loopRepeats times; and every loopCheckAfter automatic wakes a model reads the run and holds the next wake only when it is sure.

const route = { id: "one", provider: "test", account: "a", model: "model" };
const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });
const isAgent = (messages) =>
  messages.some((m) => m.role === "system" && m.content.startsWith("You are an agent:"));
const last = (messages) => messages.findLast((m) => m.role === "user").content;
const checkpoint = (text) => ({ content: text, checkpoint: true });
/** A report from `agent`: each agent has its own id, and a status ("completed" unless the test says otherwise). */
const report = (agent, content, status = "completed") => ({
  kind: "agent_reply",
  sender: "agent",
  sourceId: agent,
  payload: { title: agent, agentId: agent, status, content },
});
// Batches and messages are compared by their ISO time: a pause keeps two steps out of the same millisecond.
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-loop-check-"));
  const tools = createMacTools({ workspaceRoot: dir, alternatives: {}, selection: {} });
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    toolRegistry: tools,
    ...options,
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    if (!engine.closed) engine.close();
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return engine;
}
/** An engine whose chat answers "ok" to everything, and the requests it was sent. */
function plain(t, limits) {
  const requests = [];
  const engine = fixture(t, {
    limits,
    transport: {
      async run({ messages }) {
        requests.push(messages);
        return "ok";
      },
    },
  });
  return { engine, requests, chat: engine.createChat() };
}
/** Queues each report in turn, letting the chat answer it (or hold it) before the next. */
async function send(engine, chatId, ...events) {
  for (const event of events) {
    engine.queueEvent(chatId, event);
    await engine.whenIdle();
  }
}

test("the defaults: three of a kind, and a model check after twenty automatic wakes", () => {
  assert.equal(EVENT_LIMITS.loopRepeats, 3);
  assert.equal(EVENT_LIMITS.loopCheckAfter, 20);
});

test("three identical reports from one agent: the third is held, and the user's message starts over and delivers what waited", async (t) => {
  const { engine, requests, chat } = plain(t);
  const same = () => report("builder", "The build passed; nothing else to do.");
  await send(engine, chat.id, same(), same());
  assert.equal(requests.length, 2, "two of a kind go through");
  assert.equal(engine.getChat(chat.id).inbox.waiting, null);
  const waiting = [];
  engine.on("change", (event) => {
    if (event.type === "waiting") waiting.push(event.chatId);
  });
  await send(engine, chat.id, same());
  assert.equal(requests.length, 2, "the third waits");
  assert.deepEqual(waiting, [chat.id], "and the window is told");
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
  assert.equal(engine.listChatSummaries().find((row) => row.id === chat.id).inbox.waiting, "loop");
  assert.equal(engine.wake(chat.id), null, "a wake does not deliver it");
  await tick();
  await engine.send(chat.id, "what is going on?");
  await engine.whenIdle();
  assert.equal(requests.length, 3);
  assert.match(
    last(requests[2]),
    /The build passed[^]*Message from the user:\nwhat is going on\?$/,
  );
  assert.equal(engine.getChat(chat.id).inbox.waiting, null);
  // The run starts over: what came before the user's message does not count.
  await tick();
  await send(engine, chat.id, same(), same());
  assert.equal(requests.length, 5, "two more go through");
  await send(engine, chat.id, same());
  assert.equal(requests.length, 5, "and the third of the new run waits");
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
});

test("Resume delivers what the loop check holds in one batch, and does not start the run over", async (t) => {
  const { engine, requests, chat } = plain(t, { loopRepeats: 2 });
  const same = () => report("builder", "The build passed; nothing else to do.");
  await send(engine, chat.id, same(), same(), same());
  assert.equal(requests.length, 1, "the second and third wait");
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
  assert.equal(engine.wake(chat.id), null);
  await engine.resumeInbox(chat.id);
  await engine.whenIdle();
  assert.equal(requests.length, 2, "one turn");
  assert.equal(
    last(requests[1]).match(/The build passed/g).length,
    2,
    "takes both waiting reports",
  );
  assert.equal(engine.loopRun(chat.id).wakes, 1, "Resume is not an automatic wake");
  await send(engine, chat.id, same());
  assert.equal(requests.length, 2, "the next one is held again: nobody spoke");
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
});

test("a report that differs only by ids, case or spacing is the same report; other numbers and other words are not", async (t) => {
  assert.equal(
    loopText("Build 12 passed on  ABC1234def (took 3.5s)"),
    loopText("build 12 passed on ffeedd0011\n(took 3.5s)"),
  );
  assert.notEqual(loopText("Build 12 passed"), loopText("Build 12 failed"));
  // Progress by number is progress: "Step 1 done" and "Step 2 done" are two reports.
  assert.notEqual(loopText("Step 1 done"), loopText("Step 2 done"));
  {
    const { engine, requests, chat } = plain(t);
    await send(
      engine,
      chat.id,
      report("builder", "Build 12 passed on  ABC1234def (took 3.5s)"),
      report("builder", "build 12 passed on ffeedd0011 (took 3.5s)"),
      report("builder", "Build   12\npassed on 0123456789ab (took 3.5s)"),
    );
    assert.equal(requests.length, 2, "ids, case and spacing do not make a new report");
    assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
  }
  {
    const { engine, requests, chat } = plain(t);
    await send(
      engine,
      chat.id,
      report("builder", "Step 1 done"),
      report("builder", "Step 2 done"),
      report("builder", "Step 3 done"),
    );
    assert.equal(requests.length, 3, "other numbers are other reports: progress is not held");
    assert.equal(engine.getChat(chat.id).inbox.waiting, null);
  }
  {
    // The same words from another agent, or with another outcome, are not the same report.
    const { engine, requests, chat } = plain(t);
    await send(
      engine,
      chat.id,
      report("builder", "Done."),
      report("tester", "Done."),
      report("builder", "Done.", "failed"),
      report("builder", "Done."),
    );
    assert.equal(requests.length, 4);
    assert.equal(engine.getChat(chat.id).inbox.waiting, null);
  }
});

test("three stuck reports from one agent hold the third, whatever they say; stuck reports from different agents do not", async (t) => {
  {
    const { engine, requests, chat } = plain(t);
    await send(
      engine,
      chat.id,
      report("builder", "Cannot reach the registry.", "blocked"),
      report("builder", "The build crashed with a segfault.", "failed"),
    );
    assert.equal(requests.length, 2);
    await send(engine, chat.id, report("builder", "Ran out of time on the tests.", "timed_out"));
    assert.equal(requests.length, 2, "the third stuck one waits");
    assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
  }
  {
    // An agent that never reported counts as stuck too.
    const { engine, requests, chat } = plain(t);
    await send(
      engine,
      chat.id,
      report("builder", "No report 1.", "unreported"),
      report("builder", "Nothing to say.", "blocked"),
      report("builder", "Still nothing, honestly.", "unreported"),
    );
    assert.equal(requests.length, 2);
    assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
  }
  {
    const { engine, requests, chat } = plain(t);
    await send(
      engine,
      chat.id,
      report("one", "Cannot reach the registry.", "blocked"),
      report("two", "The build crashed.", "failed"),
      report("three", "Ran out of time.", "timed_out"),
      report("four", "No access.", "blocked"),
    );
    assert.equal(requests.length, 4, "each agent is stuck once");
    assert.equal(engine.getChat(chat.id).inbox.waiting, null);
  }
  {
    // Reports that got the work done are not stuck, however many.
    const { engine, requests, chat } = plain(t);
    await send(
      engine,
      chat.id,
      report("builder", "Step A done.", "completed"),
      report("builder", "Step B done.", "completed"),
      report("builder", "Step C done.", "completed"),
      report("builder", "Step D done.", "completed"),
    );
    assert.equal(requests.length, 4);
  }
});

test("the user's own words, a retry, and a report that carries what the user told the agent are never held, even at the tightest", async (t) => {
  {
    // A message the user queued takes the held report with it.
    const { engine, requests, chat } = plain(t, { loopRepeats: 1 });
    await send(engine, chat.id, report("builder", "The build passed."));
    assert.equal(requests.length, 0, "held");
    assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
    await send(engine, chat.id, {
      kind: "user_reply",
      sender: "user",
      payload: { content: "go on" },
    });
    assert.equal(requests.length, 1);
    assert.match(last(requests[0]), /The build passed[^]*Message from the user:\ngo on$/);
    assert.equal(engine.getChat(chat.id).inbox.waiting, null);
  }
  {
    // What the user said to the agent itself is theirs: hearing the answer is not held.
    const { engine, requests, chat } = plain(t, { loopRepeats: 1 });
    const answer = report("builder", "Yes, I can do that.");
    answer.payload.userSaid = ["Can you do that?"];
    await send(engine, chat.id, answer);
    assert.equal(requests.length, 1);
    assert.equal(engine.getChat(chat.id).inbox.waiting, null);
  }
  {
    // A batch that failed is tried again whatever is in it.
    let fail = true;
    const requests = [];
    const engine = fixture(t, {
      limits: { loopRepeats: 2 },
      transport: {
        async run({ messages }) {
          requests.push(messages);
          if (fail) throw Error("provider down");
          return "ok";
        },
      },
    });
    const chat = engine.createChat();
    await send(engine, chat.id, report("builder", "The build passed."));
    assert.equal(requests.length, 1);
    engine.insertEvent(chat.id, report("builder", "The build passed."));
    fail = false;
    await engine.wake(chat.id);
    assert.equal(requests.length, 2, "the retry went through");
    assert.equal(
      engine.db.prepare("SELECT count(*) AS n FROM events WHERE delivered_at IS NULL").get().n,
      0,
    );
  }
});

test("nine distinct reports from one reviewer in one run are never held", async (t) => {
  // Chat 39edfba2: a reviewer's rounds, each with new findings, are progress.
  const { engine, requests, chat } = plain(t);
  const findings = [
    "null dereference in the parser",
    "off-by-one in the pager",
    "the cache is never invalidated",
    "a race between save and close",
    "the retry loop has no limit",
    "a leaked file handle in export",
    "the timezone is dropped on import",
    "an unescaped quote in the report",
    "no test covers the empty folder",
  ];
  for (const [n, text] of findings.entries())
    await send(engine, chat.id, report("reviewer", `Round ${n + 1}: ${text}.`));
  assert.equal(requests.length, 9);
  assert.equal(engine.getChat(chat.id).inbox.waiting, null);
  assert.equal(engine.loopRun(chat.id).wakes, 9);
});

test("a checkpoint continuation is never held by the loop check, however alike the checkpoints are, and is never sent to the model check", async (t) => {
  let runs = 0,
    checks = 0;
  const engine = fixture(t, {
    limits: { loopRepeats: 1, loopCheckAfter: 1 },
    transport: {
      async run({ purpose }) {
        if (purpose === "loop_check") {
          checks++;
          return '{"loop": true, "confidence": 1, "why": "the same checkpoint"}';
        }
        runs++;
        return runs < 5 ? checkpoint("Checkpoint: next step X") : "Finished.";
      },
    },
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  assert.equal(runs, 5, "the four continuations ran by themselves");
  assert.equal(engine.getChat(chat.id).inbox.waiting, null);
  assert.equal(engine.loopRun(chat.id).wakes, 4);
  assert.equal(checks, 0, "the engine's own notes are not asked about");
});

test("the chat's third identical message to an agent is refused and sends nothing; another text, or one after the user speaks, goes", async (t) => {
  const results = [];
  let plan = [],
    agentId;
  const engine = fixture(t, {
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) return "Done.\nEvidence: ok\nOutcome: completed";
        if (last(messages) === "go") {
          const started = await call(tools, "agent_start", "s", {
            brief: "Work",
            acceptance: "Done.",
          });
          agentId = JSON.parse(started.content).agentId;
          return "started";
        }
        if (last(messages) === "step")
          for (const text of plan.splice(0))
            results.push(
              await call(tools, "agent_message", `m${results.length}`, { to: agentId, text }),
            );
        return "ok";
      },
    },
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  const sent = () =>
    engine.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE chat_id=? AND kind='agent_message' AND sender='parent'",
      )
      .get(agentId).n;
  assert.equal(sent(), 0);
  // Case and spacing do not make it another message.
  plan = [
    "Retry the build 2 times",
    "retry the  build 2 times",
    "Retry the build\n2 times",
    "Try the tests",
  ];
  await tick();
  await engine.send(chat.id, "step", route.id);
  await engine.whenIdle();
  assert.deepEqual(
    results.map((r) => r.isError),
    [false, false, true, false],
  );
  assert.match(
    results[2].content,
    /You already sent this agent the same message 2 times since the user last wrote, so this one was not sent/,
  );
  assert.equal(sent(), 3, "the refused message was not inserted");
  assert.deepEqual(
    engine.db
      .prepare(
        "SELECT json_extract(payload,'$.content') AS text FROM events WHERE chat_id=? AND kind='agent_message' AND sender='parent' ORDER BY rowid",
      )
      .all(agentId)
      .map((row) => row.text),
    ["Retry the build 2 times", "retry the  build 2 times", "Try the tests"],
  );
  assert.equal(engine.listAgents(chat.id)[0].workState, "ready", "the agent is as it was");
  // The user speaks: the same message may be sent again.
  results.length = 0;
  plan = ["Retry the build 2 times"];
  await tick();
  await engine.send(chat.id, "step", route.id);
  await engine.whenIdle();
  assert.deepEqual(
    results.map((r) => r.isError),
    [false],
  );
  assert.equal(sent(), 4);
});

/** An engine whose model check is answered by `answer`: a JSON text, or a function that throws. Records the checks it was asked. */
function checked(t, answer, limits = { loopCheckAfter: 2 }) {
  const requests = [],
    checks = [];
  const engine = fixture(t, {
    limits,
    transport: {
      async run(request) {
        if (request.purpose === "loop_check") {
          checks.push(request);
          return typeof answer === "function" ? answer() : answer;
        }
        requests.push(request.messages);
        return "ok";
      },
    },
  });
  return { engine, requests, checks, chat: engine.createChat() };
}
/** Two automatic wakes, so that a third is the one the model check is due for. */
const twoWakes = (engine, chatId) =>
  send(engine, chatId, report("one", "First finding."), report("two", "Second finding."));

test("the model check: a confident loop holds the wake, Resume delivers one batch, and the verdict is kept", async (t) => {
  const { engine, requests, checks, chat } = checked(
    t,
    '{"loop": true, "confidence": 0.95, "why": "The same blocker three times."}',
  );
  await twoWakes(engine, chat.id);
  assert.equal(requests.length, 2);
  assert.equal(checks.length, 0, "the check is not due before the wakes are in");
  const waiting = [];
  engine.on("change", (event) => {
    if (event.type === "waiting") waiting.push(event.chatId);
  });
  await send(engine, chat.id, report("three", "Third finding."));
  assert.equal(checks.length, 1);
  assert.equal(requests.length, 2, "the wake was held");
  assert.ok(waiting.includes(chat.id));
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
  assert.equal(engine.listChatSummaries().find((row) => row.id === chat.id).inbox.waiting, "loop");
  const verdict = engine.loopVerdicts.get(chat.id);
  assert.deepEqual(
    [verdict.loop, verdict.confidence, verdict.wakes, verdict.why],
    [true, 0.95, 2, "The same blocker three times."],
  );
  // What the model was asked: no tools, the instructions, and what happened since the user spoke.
  const [check] = checks;
  assert.equal(check.purpose, "loop_check");
  assert.ok(!check.tools?.length, "no tools");
  assert.equal(check.messages[0].role, "system");
  assert.match(check.messages[0].content, /going in circles/);
  assert.match(check.messages.at(-1).content, /Agent report:[^]*First finding[^]*Second finding/);
  // The same wakes are not asked about twice.
  await send(engine, chat.id, report("four", "Fourth finding."));
  assert.equal(checks.length, 1);
  assert.equal(requests.length, 2);
  // Resume delivers what waited, in one batch, and is not an automatic wake.
  await engine.resumeInbox(chat.id);
  await engine.whenIdle();
  assert.equal(requests.length, 3);
  assert.match(last(requests[2]), /Third finding[^]*Fourth finding/);
  assert.equal(engine.loopRun(chat.id).wakes, 2);
  assert.equal(engine.getChat(chat.id).inbox.items.length, 0);
});

test("the model check: the user's message ends the hold and the next run is asked again after more wakes", async (t) => {
  const { engine, requests, checks, chat } = checked(t, '{"loop": true, "confidence": 0.99}');
  await twoWakes(engine, chat.id);
  await send(engine, chat.id, report("three", "Third finding."));
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
  await tick();
  await engine.send(chat.id, "carry on");
  await engine.whenIdle();
  assert.equal(engine.getChat(chat.id).inbox.waiting, null);
  assert.equal(engine.loopRun(chat.id).wakes, 0);
  assert.equal(requests.length, 3);
  await tick();
  await twoWakes(engine, chat.id);
  assert.equal(requests.length, 5, "the new run starts counting wakes again");
  await send(engine, chat.id, report("three", "Another finding."));
  assert.equal(checks.length, 2, "and is asked again at its own second wake");
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
});

for (const [name, answer] of [
  ["a doubtful loop", '{"loop": true, "confidence": 0.5, "why": "Maybe."}'],
  ["a confident no", '{"loop": false, "confidence": 0.99, "why": "Progress."}'],
  ["an answer that is no JSON", "I think everything is fine."],
  [
    "a transport that fails",
    () => {
      throw new Error("provider down");
    },
  ],
])
  test(`the model check: ${name} lets the wake go on, and the check is asked again after the next ${2} wakes`, async (t) => {
    const { engine, requests, checks, chat } = checked(t, answer);
    await twoWakes(engine, chat.id);
    await send(engine, chat.id, report("three", "Third finding."));
    assert.equal(checks.length, 1);
    assert.equal(requests.length, 3, "the wake went on");
    assert.equal(engine.getChat(chat.id).inbox.waiting, null);
    assert.equal(engine.loopVerdicts.get(chat.id).loop, false);
    assert.equal(engine.loopRun(chat.id).wakes, 3);
    await send(engine, chat.id, report("four", "Fourth finding."));
    assert.equal(checks.length, 1, "not due at three wakes");
    assert.equal(requests.length, 4);
    await send(engine, chat.id, report("five", "Fifth finding."));
    assert.equal(checks.length, 2, "due again at four");
    assert.equal(requests.length, 5);
  });

test("the model check: a chat whose model is gone is not held, and with the default it is not asked before twenty wakes", async (t) => {
  {
    const { engine, requests, chat } = checked(t, '{"loop": true, "confidence": 0.99}');
    await twoWakes(engine, chat.id);
    // The route the chat's last reply used is no longer offered.
    engine.db
      .prepare("UPDATE messages SET route=? WHERE role='assistant'")
      .run(JSON.stringify({ id: "gone", provider: "test", account: "a", model: "gone" }));
    await send(engine, chat.id, report("three", "Third finding."));
    assert.equal(requests.length, 3, "no route to ask on: the wake goes on");
  }
  {
    const { engine, requests, checks, chat } = checked(t, '{"loop": true, "confidence": 0.99}', {});
    for (let n = 0; n < 6; n++)
      await send(engine, chat.id, report(`agent-${n}`, `Finding ${"x".repeat(n + 1)}.`));
    assert.equal(requests.length, 6);
    assert.equal(checks.length, 0);
  }
});

test("a hidden agent is never held or asked about by the loop check", async (t) => {
  let agentRuns = 0;
  const checks = [];
  const engine = fixture(t, {
    limits: { loopCheckAfter: 1, loopRepeats: 1 },
    transport: {
      async run(request) {
        if (request.purpose === "loop_check") {
          checks.push(request);
          return '{"loop": true, "confidence": 0.99}';
        }
        const { messages, tools } = request;
        if (isAgent(messages)) {
          agentRuns++;
          return agentRuns < 3
            ? checkpoint("Checkpoint: more to do")
            : "Done.\nEvidence: ok\nOutcome: completed";
        }
        if (last(messages) === "go")
          return JSON.stringify(
            await call(tools, "agent_start", "s", { brief: "Work", acceptance: "Done." }),
          );
        return "ok";
      },
    },
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  assert.equal(agentRuns, 3, "the agent went on through its continuations");
  const [agent] = engine.listAgents(chat.id);
  assert.deepEqual([agent.workState, agent.outcome], ["ready", "completed"]);
  assert.equal(checks.length, 0, "the model was asked about no chat");
});

test("an agent's own chat is never sent to the model check or held, however many messages its parent sends it", async (t) => {
  let plan = [],
    agentId;
  const engine = fixture(t, {
    limits: { loopRepeats: 1, loopCheckAfter: 1 },
    transport: {
      async run({ messages, tools, purpose }) {
        if (purpose === "loop_check") return '{"loop": false, "confidence": 1, "why": "ok"}';
        if (isAgent(messages)) return "Done.\nEvidence: ok\nOutcome: completed";
        if (last(messages) === "go") {
          const started = await call(tools, "agent_start", "s", {
            brief: "Work",
            acceptance: "Done.",
          });
          agentId = JSON.parse(started.content).agentId;
          return "started";
        }
        // The step may arrive with the agent's last report in one batch.
        if (last(messages).endsWith("step"))
          for (const text of plan.splice(0))
            await call(tools, "agent_message", `m${text}`, { to: agentId, text });
        return "ok";
      },
    },
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  for (const text of ["One", "Two", "Three"]) {
    plan = [text];
    await tick();
    await engine.send(chat.id, "step", route.id);
    await engine.whenIdle();
  }
  assert.ok(engine.loopRun(agentId).wakes >= 3, "the agent woke for its parent's messages");
  assert.equal(engine.loopVerdicts.has(agentId), false, "the agent's chat was never checked");
  assert.equal(
    engine.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE chat_id=? AND sender='parent' AND delivered_at IS NULL",
      )
      .get(agentId).n,
    0,
    "every message reached the agent",
  );
});

test("reports of an agent the user stopped are never a loop, however many", async (t) => {
  const { engine, requests, chat } = plain(t, { loopRepeats: 2 });
  await send(
    engine,
    chat.id,
    report("worker", "", "stopped"),
    report("worker", "", "stopped"),
    report("worker", "", "stopped"),
  );
  assert.equal(requests.length, 3);
  assert.equal(engine.getChat(chat.id).inbox.waiting, null);
});

test("a model check's loop holds until the user speaks, even when a wake that was not checked moves the count on", async (t) => {
  const { engine, requests, checks, chat } = checked(
    t,
    '{"loop": true, "confidence": 0.95, "why": "Circles."}',
  );
  await twoWakes(engine, chat.id);
  await send(engine, chat.id, report("three", "Third finding."));
  assert.equal(checks.length, 1);
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
  // A wake that was not checked (as a checkpoint continuation's) moves the count on; the loop still holds.
  engine.db
    .prepare("INSERT INTO event_batches(id,chat_id,claimed_at,user_led) VALUES(?,?,?,0)")
    .run("unchecked", chat.id, new Date().toISOString());
  assert.equal(engine.loopRun(chat.id).wakes, 3);
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
  await send(engine, chat.id, report("four", "Fourth finding."));
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
  assert.equal(requests.length, 2);
  assert.equal(checks.length, 1, "not asked again while the loop holds");
  // The user speaks: the run starts over.
  await engine.send(chat.id, "go on", route.id);
  await engine.whenIdle();
  assert.equal(engine.getChat(chat.id).inbox.waiting, null);
});
