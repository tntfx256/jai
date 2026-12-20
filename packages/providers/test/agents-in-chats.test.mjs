import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../../engine/test/fixtures/engine.mjs";
import { routers } from "@jai/router-plugin/routers";
import { createMacTools } from "../../core/src/mac-tools.ts";

/** The router plugin's slots with their pick replaced: the plan, admission and efforts stay the real ones. */
const pickWith = (route) =>
  Object.fromEntries(Object.entries(routers).map(([tag, slot]) => [tag, { ...slot, route }]));

// A chat's agents, its questions and its paused reports, over routes of several providers.

const A = { id: "a", provider: "one", account: "A", model: "alpha", efforts: ["high", "low"] };
const B = { id: "b", provider: "two", account: "B", model: "beta", efforts: ["high", "low"] };
const C = { id: "c", provider: "three", account: "C", model: "gamma", supportsTools: false };
const plugin = (id, version, execute) => ({ id, version, execute });
const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });
const isAgent = (m) =>
  m.some((x) => x.role === "system" && x.content.startsWith("You are an agent:"));
const last = (m) => m.findLast((x) => x.role === "user").content;
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw Error("timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
};
const hang = (signal) =>
  new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(Error("aborted")), { once: true }),
  );
const starter = (brief) => ({ acceptance: "Done.", brief });

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-agents-in-chats-"));
  const dbPath = join(dir, "db.sqlite");
  const engines = [];
  const tools = createMacTools({
    workspaceRoot: dir,
    alternatives: {
      bash: [
        plugin("fixture-bash", "1", async ({ command }, { chatId }) => ({
          content: `bash:${command}@${chatId}`,
        })),
      ],
      web_search: [plugin("fixture-web", "1", async () => ({ content: "web" }))],
    },
    selection: { bash: "fixture-bash@1", web_search: "fixture-web@1" },
  });
  const open = (extra = {}) => {
    const engine = new FixtureChatEngine({
      dbPath,
      routes: [A, B, C],
      toolRegistry: tools,
      ...options,
      ...extra,
    });
    engines.push(engine);
    return engine;
  };
  t.after(async () => {
    for (const engine of engines)
      if (!engine.closed) {
        engine.interruptRuns();
        await engine.whenIdle();
        engine.close();
      }
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { open, dir, dbPath, tools };
}
const agentCount = (engine) =>
  engine.db.prepare("SELECT count(*) AS n FROM chats WHERE role='agent'").get().n;
/** Leaves an agent's report for a chat, which wakes it. */
const report = (engine, id, content, extra = {}) =>
  engine.queueEvent(id, {
    kind: "agent_reply",
    sender: "agent",
    payload: { title: "Worker", content, ...extra },
  });

test("a chat starts an agent on another provider by name; the agent sees its brief and context alone, its final reply is its report, and the chat is woken once", async (t) => {
  const requests = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools: given, route }) {
        requests.push({ messages, route });
        if (isAgent(messages)) {
          const text = JSON.stringify(messages);
          assert.match(text, /Brief:\\nFind the cheapest store\\nsecond line/);
          assert.match(text, /Context supplied with the brief:\\nOnly shops in Berlin/);
          assert.doesNotMatch(text, /Secret-user-text|chat-only-reply/);
          return "Store X is cheapest.\nEvidence: ok\nOutcome: completed";
        }
        if (last(messages) === "Please research stores. Secret-user-text") {
          const started = await call(given, "agent_start", "s1", {
            acceptance: "Done.",
            brief: "Find the cheapest store\nsecond line",
            context: "Only shops in Berlin",
            model: "two:beta",
          });
          assert.equal(started.isError, false);
          assert.equal(JSON.parse(started.content).route, "two:beta");
          return "chat-only-reply";
        }
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "Please research stores. Secret-user-text");
  await engine.whenIdle();
  const [agent, ...others] = engine.listAgents(chat.id);
  assert.deepEqual(others, []);
  assert.equal(agent.title, "Find the cheapest store");
  const agentRequests = requests.filter((r) => isAgent(r.messages));
  assert.equal(agentRequests.length, 1);
  assert.equal(agentRequests[0].route.id, "b");
  const wakes = requests.filter(
    (r) => !isAgent(r.messages) && /reports it completed/.test(JSON.stringify(r.messages)),
  );
  assert.equal(wakes.length, 1);
  assert.equal(
    last(wakes[0].messages),
    `Agent "Find the cheapest store" (id ${agent.id}) reports it completed its brief (not from the user).\nEvidence it gave:\nok\nIts full reply:\nStore X is cheapest.\nEvidence: ok\nOutcome: completed`,
  );
  const detail = engine.getChat(agent.id);
  assert.equal(detail.parentChatId, chat.id);
  assert.equal(detail.workState, "ready");
  assert.equal(detail.resultSummary, "Store X is cheapest.\nEvidence: ok\nOutcome: completed");
  assert.equal(engine.listToolCalls(chat.id)[0].status, "complete");
  assert.equal(requests.filter((r) => !isAgent(r.messages)).length, 2);
});

test("role policy: the tools each role is advertised, and forged calls to the others fail without creating anything", async (t) => {
  const seen = {},
    forged = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools: given }) {
        const role = isAgent(messages) ? "agent" : "chat";
        seen[role] = given.definitions.map((d) => d.name);
        const attempts = {
          chat: [["remember", { note: "x" }]],
          agent: [
            ["agent_start", starter("x")],
            ["ask_user", { question: "q", options: ["a", "b"], recommended: 1 }],
            ["notify_user", { title: "t", message: "m" }],
            ["work_in", { folder: "." }],
            ["memory_write", { op: "add", text: "x", reason: "r" }],
            ["chat_search", { query: "x" }],
          ],
        }[role];
        for (const [name, args] of attempts)
          forged.push([role, name, (await call(given, name, `f-${name}`, args)).isError]);
        if (role === "chat" && last(messages) === "start")
          assert.equal((await call(given, "agent_start", "ok", starter("B"))).isError, false);
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "start");
  await engine.whenIdle();
  assert.deepEqual(seen.chat, [
    "bash",
    "web_search",
    "web_fetch",
    "agent_start",
    "agent_message",
    "ask_user",
    "notify_user",
    "work_in",
    "memory_write",
    "schedule_list",
    "schedule_create",
    "schedule_change",
    "schedule_delete",
  ]);
  assert.deepEqual(seen.agent, ["bash", "web_search", "web_fetch", "agent_message"]);
  assert.equal(forged.length, 8);
  assert.ok(
    forged.every(([, , isError]) => isError === true),
    JSON.stringify(forged),
  );
  // The agent the chat started is there; no forged call created another chat, a question or a memory.
  assert.equal(agentCount(engine), 1);
  assert.equal(engine.listChats().length, 1);
  assert.equal(engine.db.prepare("SELECT count(*) AS n FROM decisions").get().n, 0);
  assert.equal(engine.db.prepare("SELECT count(*) AS n FROM learned_items").get().n, 0);
});

test("an agent of a chat on Automatic runs on Automatic as a reasoning class with no stored effort, and a model that is not offered or an unknown argument starts nothing", async (t) => {
  const seen = [];
  const { open } = fixture(t, {
    routers: pickWith((input) => {
      seen.push([input.chat.role, input.taskClass]);
      return { route: input.routes[0], reason: "test" };
    }),
    transport: {
      async run({ messages, tools: given }) {
        if (!isAgent(messages) && last(messages) === "go") {
          assert.equal((await call(given, "agent_start", "q", starter("Quick"))).isError, false);
          const missing = await call(given, "agent_start", "bad", {
            ...starter("Bad"),
            model: "nope:none",
          });
          assert.equal(missing.isError, true);
          assert.match(
            missing.content,
            // The list names only the models the user chose to show (model-catalog.ts PICKED_MODELS); these test models are not among them.
            /No model "nope:none" is available\. Available: none\./,
          );
          // taskClass is no longer an argument.
          assert.equal(
            (await call(given, "agent_start", "cls", { ...starter("Cls"), taskClass: "quick" }))
              .isError,
            true,
          );
        }
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  assert.deepEqual(
    seen.map(([role]) => role),
    ["chat", "agent", "chat"],
  );
  assert.equal(seen[1][1], "reasoning", "an agent's work is the reasoning class");
  const [agent] = engine.listAgents(chat.id);
  const { preferredRoute, preferredEffort } = engine.getChat(agent.id);
  assert.deepEqual([preferredRoute, preferredEffort], ["automatic", null]);
  assert.equal(agentCount(engine), 1);
});

test("an agent on a model without tools has no tools, is told so, and its final reply is the report", async (t) => {
  const requests = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools: given }) {
        requests.push({ messages, given });
        if (isAgent(messages)) return "Final answer\nEvidence: ok\nOutcome: completed";
        if (last(messages) === "go")
          await call(given, "agent_start", "s", { ...starter("NoTools"), model: "three:gamma" });
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  const request = requests.find((r) => isAgent(r.messages));
  assert.equal(request.given, undefined);
  const role = request.messages.find((m) => m.content.startsWith("You are an agent:")).content;
  assert.match(role, /You have no tools on this model\./);
  assert.doesNotMatch(role, /agent_message/);
  const [agent] = engine.listAgents(chat.id);
  assert.equal(agent.workState, "ready");
  const wake = requests.filter((r) => !isAgent(r.messages)).at(-1).messages;
  assert.equal(
    last(wake),
    `Agent "NoTools" (id ${agent.id}) reports it completed its brief (not from the user).\nEvidence it gave:\nok\nIts full reply:\nFinal answer\nEvidence: ok\nOutcome: completed`,
  );
});

test("three agents on two providers run at most two per account, and ordinary chats route as before", async (t) => {
  const P1 = { id: "p1", provider: "codex", account: "x", model: "gpt-6.2-astra" },
    P2 = { id: "p2", provider: "claude", account: "y", model: "opus-x" };
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const live = new Map(),
    peak = new Map();
  const { open } = fixture(t, {
    routes: [P1, P2],
    routers,
    // Which account takes two is keywords@1's order; the cap of two per account holds under either router.
    routerChoice: "keywords@1",
    transport: {
      async run({ messages, tools: given, route }) {
        if (isAgent(messages)) {
          live.set(route.id, (live.get(route.id) ?? 0) + 1);
          peak.set(route.id, Math.max(peak.get(route.id) ?? 0, live.get(route.id)));
          await gate;
          live.set(route.id, live.get(route.id) - 1);
          return "done";
        }
        if (last(messages) === "go")
          for (let n = 1; n <= 3; n++)
            assert.equal(
              (await call(given, "agent_start", `s${n}`, starter(`T${n}`))).isError,
              false,
            );
        return "ok";
      },
    },
  });
  const engine = open();
  await engine.send(engine.createChat().id, "go");
  await until(() => [...live.values()].reduce((a, b) => a + b, 0) === 3);
  assert.deepEqual([...peak.entries()].sort(), [
    ["p1", 2],
    ["p2", 1],
  ]);
  const plain = engine.createChat();
  const reply = await engine.send(plain.id, "Analyze this difficult issue");
  assert.equal(reply.messages[1].route.id, "p1");
  release();
  await engine.whenIdle();
  assert.deepEqual([...engine.inFlight.keys()], []);
});

test("deleting a chat stops its run, its agents and what waits for them, and wakes nothing", async (t) => {
  const requests = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools: given, signal }) {
        requests.push(messages);
        if (isAgent(messages)) return hang(signal);
        if (last(messages) !== "go") return hang(signal);
        await call(given, "agent_start", "s", starter("Busy"));
        return "started";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  const [agent] = engine.listAgents(chat.id);
  await until(() => engine.runs.has(agent.id));
  const pending = engine.send(chat.id, "second").catch((e) => e);
  await until(() => engine.runs.has(chat.id));
  const queued = () =>
    engine.insertEvent(chat.id, {
      kind: "agent_reply",
      sender: "agent",
      sourceId: agent.id,
      payload: { title: "Busy", agentId: agent.id, status: "done", content: "report" },
    });
  queued();
  const before = requests.length;
  const deleting = engine.deleteChat(chat.id);
  const late = queued();
  assert.ok(engine.db.prepare("SELECT cancelled_at FROM events WHERE id=?").get(late).cancelled_at);
  await deleting;
  await pending;
  await engine.whenIdle();
  for (const table of ["chats", "events", "messages", "tool_calls"])
    assert.equal(engine.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, table);
  assert.equal(requests.length, before);
  assert.equal(engine.runs.size, 0);
});

test("an agent start and a send while the chat is being deleted are refused and commit nothing", async (t) => {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  let started;
  const { open } = fixture(t, {
    transport: {
      async run({ tools }) {
        entered.resolve();
        await release.promise;
        started = await call(tools, "agent_start", "late", starter("Late")).catch((e) => ({
          isError: true,
          content: e.message,
        }));
        throw Error("aborted");
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  const sending = engine.send(chat.id, "go").catch(() => {});
  await entered.promise;
  const deleting = engine.scheduleChatDelete(chat.id);
  release.resolve();
  await deleting;
  await sending;
  assert.equal(started.isError, true);
  assert.equal(agentCount(engine), 0);
  await assert.rejects(engine.send(chat.id, "hi"), /being deleted/);
  assert.equal(engine.wake(chat.id), null);
  assert.equal(engine.db.prepare("SELECT count(*) AS n FROM events").get().n, 0);
});

test("typed and selected answers each start a fresh user-led delegation allowance", async (t) => {
  for (const answer of ["typed", "selected"]) {
    const starts = [];
    const { open } = fixture(t, {
      limits: { agentsPerUserMessage: 1 },
      transport: {
        async run({ messages, tools }) {
          if (isAgent(messages)) return "Checked.\nEvidence: fixture\nOutcome: completed";
          const text = last(messages);
          if (text === "go") {
            starts.push(await call(tools, "agent_start", "one", starter("First")));
            starts.push(await call(tools, "agent_start", "two", starter("Second")));
            await call(tools, "ask_user", "question", {
              question: "Which?",
              options: ["One", "Two"],
              recommended: 1,
            });
          }
          if (text.includes("Answer to your question"))
            starts.push(await call(tools, "agent_start", "child", starter("Third")));
          return "ok";
        },
      },
    });
    const engine = open();
    const chat = engine.createChat();
    await engine.send(chat.id, "go");
    await engine.whenIdle();
    if (answer === "typed") await engine.send(chat.id, "Two");
    else engine.answerDecision(engine.getChat(chat.id).decision.id, 1);
    await engine.whenIdle();
    assert.deepEqual(
      starts.map((s) => s.isError),
      [false, true, false],
      answer,
    );
    const input = engine.getChat(chat.id).messages.find((m) => m.content === "Two");
    assert.equal(input.sender, "user");
    // A picked option is marked so Automatic can tell it from a typed reply (#1117).
    assert.deepEqual(input.decisionAnswer, {
      question: "Which?",
      options: ["One", "Two"],
      ...(answer === "selected" ? { picked: true } : {}),
    });
    assert.equal(
      engine.db
        .prepare("SELECT count(*) AS n FROM events WHERE chat_id=? AND kind='decision_answered'")
        .get(chat.id).n,
      1,
    );
  }
});

test("a message the user types closes an open question, also when it is queued during a run, and reaches the model as the answer", async (t) => {
  const seen = [];
  const gate = Promise.withResolvers();
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools }) {
        seen.push(last(messages));
        if (last(messages) === "go")
          await call(tools, "ask_user", "q", {
            question: "Which?",
            options: ["One", "Two"],
            recommended: 1,
          });
        if (last(messages) === "busy") await gate.promise;
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await engine.send(chat.id, "typed one");
  assert.deepEqual(
    { ...engine.db.prepare("SELECT state,answer FROM decisions WHERE chat_id=?").get(chat.id) },
    { state: "answered", answer: "typed one" },
  );
  assert.equal(seen.at(-1), 'Answer to your question "Which?": typed one\nOptions: One, Two');
  assert.equal(engine.getChat(chat.id).decision, null);
  // Queued during a run: a new question is open while the chat's next turn is running.
  const first = engine.send(chat.id, "busy");
  await until(() => seen.at(-1) === "busy");
  engine.db
    .prepare(
      "INSERT INTO decisions(id,chat_id,question,options,recommended,state,created_at) VALUES('d2',?,'Again?','[\"a\",\"b\"]',0,'open',?)",
    )
    .run(chat.id, new Date().toISOString());
  const queued = await engine.send(chat.id, "typed two");
  assert.equal(queued.queued, true);
  assert.deepEqual(
    { ...engine.db.prepare("SELECT state,answer FROM decisions WHERE id='d2'").get() },
    { state: "answered", answer: "typed two" },
  );
  gate.resolve();
  await first;
  await engine.whenIdle();
  assert.equal(seen.at(-1), 'Answer to your question "Again?": typed two\nOptions: a, b');
  assert.equal(
    engine.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE chat_id=? AND delivered_at IS NULL AND cancelled_at IS NULL",
      )
      .get(chat.id).n,
    0,
  );
});

test("a stopped report waits for Resume, which delivers it without counting as another automatic wake", async (t) => {
  const firstReport = Promise.withResolvers(),
    secondReport = Promise.withResolvers(),
    finish = Promise.withResolvers();
  let attempts = 0;
  const { open } = fixture(t, {
    // The same report twice is a loop: the second is held.
    limits: { loopRepeats: 2 },
    transport: {
      async run({ signal }) {
        if (++attempts === 1) {
          firstReport.resolve();
          return hang(signal);
        }
        if (attempts === 2) {
          secondReport.resolve();
          await finish.promise;
        }
        return "Reviewed";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  const states = [];
  engine.on("change", (event) => {
    if (event.chatId === chat.id) states.push(event.chat?.inbox?.waiting);
  });
  report(engine, chat.id, "Same report", { status: "unreported" });
  await firstReport.promise;
  engine.stopReply(chat.id, engine.getChat(chat.id).messages.at(-1).id);
  await engine.whenIdle();
  assert.equal(states.at(-1), "pending");
  const resumed = engine.resumeInbox(chat.id);
  try {
    await secondReport.promise;
    report(engine, chat.id, "Same report", { status: "unreported" });
  } finally {
    finish.resolve();
  }
  await resumed;
  await engine.whenIdle();
  assert.equal(attempts, 2);
  assert.equal(engine.loopRun(chat.id).wakes, 1);
  assert.equal(
    engine.getChat(chat.id).messages.filter((m) => m.content === "Same report").length,
    1,
  );
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop", "the second report is held");
  assert.deepEqual(
    engine.getChat(chat.id).inbox.items.map((item) => [item.kind, item.detail]),
    [["unverified", "Same report"]],
  );
});

test("a stopped report batch stays paused across restart and reuses committed starts on resume", async (t) => {
  const started = Promise.withResolvers();
  let chatRuns = 0;
  const ids = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools, signal }) {
        if (isAgent(messages)) return hang(signal);
        chatRuns++;
        const result = await call(tools, "agent_start", "follow", starter("Follow up"));
        assert.equal(result.isError, false, result.content);
        ids.push(JSON.parse(result.content).agentId);
        if (chatRuns === 1) {
          started.resolve();
          return hang(signal);
        }
        return "Reviewed";
      },
    },
  });
  let engine = open();
  const chat = engine.createChat();
  report(engine, chat.id, "Report");
  await started.promise;
  report(engine, chat.id, "Later report");
  engine.stopReply(chat.id, engine.getChat(chat.id).messages.at(-1).id);
  // The agent may still be running; stopping the engine simulates a real restart.
  await until(() => !engine.runs.has(chat.id));
  engine.interruptRuns();
  await engine.whenIdle();
  engine.close();
  engine = open();
  engine.recover();
  await engine.whenIdle();
  assert.equal(chatRuns, 1);
  // The two reports, and that of the agent the restart cut off.
  assert.equal(engine.getChat(chat.id).inbox.items.length, 3);
  await engine.resumeInbox(chat.id);
  assert.equal(chatRuns, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(agentCount(engine), 1);
  assert.equal(engine.loopRun(chat.id).wakes, 1);
});

test("fresh queued user input resumes a stopped report batch with a new start generation", async (t) => {
  const entered = Promise.withResolvers();
  let runs = 0;
  const ids = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools, signal }) {
        if (isAgent(messages)) return hang(signal);
        const result = await call(tools, "agent_start", "follow", starter("Follow up"));
        assert.equal(result.isError, false, result.content);
        ids.push(JSON.parse(result.content).agentId);
        if (++runs === 1) {
          entered.resolve();
          return hang(signal);
        }
        return "Reviewed";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  queueTogether(engine, chat.id);
  await entered.promise;
  await engine.send(chat.id, "A fresh instruction");
  engine.stopReply(chat.id, engine.getChat(chat.id).messages.at(-1).id);
  // The Stop pauses the fresh instruction (docs/design/message-queue.md); Resume sends it.
  await until(() => engine.getChat(chat.id).queuePaused === "stopped");
  engine.resumeQueue(chat.id);
  await until(() => runs === 2);
  assert.notEqual(ids[0], ids[1]);
  engine.interruptRuns();
  await engine.whenIdle();
});

test("an already claimed user message does not resume a stopped batch on another report", async (t) => {
  const entered = Promise.withResolvers();
  let runs = 0;
  const { open } = fixture(t, {
    transport: {
      async run({ signal }) {
        if (++runs === 1) {
          entered.resolve();
          return hang(signal);
        }
        return "Reviewed";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  queueTogether(engine, chat.id);
  await entered.promise;
  report(engine, chat.id, "Later report");
  engine.stopReply(chat.id, engine.getChat(chat.id).messages.at(-1).id);
  await engine.whenIdle();
  assert.equal(runs, 1);
  await engine.resumeInbox(chat.id);
  assert.equal(runs, 2);
});

/** What the user typed and an agent's report, taken by one turn. */
function queueTogether(engine, id) {
  const schedule = engine.wakeSoon;
  engine.wakeSoon = () => {};
  engine.queueEvent(id, {
    kind: "user_reply",
    sender: "user",
    payload: { content: "Earlier instruction" },
  });
  report(engine, id, "Report");
  engine.wakeSoon = schedule;
  engine.wake(id);
}

test("a chat's inbox shows a report the loop check holds, and Resume delivers one batch", async (t) => {
  const { open } = fixture(t, {
    limits: { loopRepeats: 2 },
    transport: { run: async () => "ok" },
  });
  const engine = open();
  const chat = engine.createChat();
  report(engine, chat.id, "Same report", { status: "completed" });
  await engine.whenIdle();
  assert.equal(engine.loopRun(chat.id).wakes, 1);
  // The same agent's same report again: the second of two is held.
  report(engine, chat.id, "Same report", { status: "completed" });
  await engine.whenIdle();
  const before = engine.getChat(chat.id);
  assert.equal(before.inbox.waiting, "loop");
  assert.deepEqual(
    before.inbox.items.map((item) => [item.kind, item.detail]),
    [["report", "Same report"]],
  );
  await engine.resumeInbox(chat.id);
  await engine.whenIdle();
  const after = engine.getChat(chat.id);
  assert.equal(after.messages.filter((m) => m.sender === "user").length, 0);
  assert.equal(after.messages.filter((m) => m.sender === "agent").length, 2);
  assert.equal(engine.loopRun(chat.id).wakes, 1);
  report(engine, chat.id, "Same report", { status: "completed" });
  await engine.whenIdle();
  assert.equal(engine.getChat(chat.id).inbox.waiting, "loop");
});

test("recovery: ask_user and memory_write each exist once after a restart before the reply completed", async (t) => {
  const { open } = fixture(t);
  let engine = open({
    transport: {
      async run({ messages, tools: given, signal }) {
        if (isAgent(messages)) return hang(signal);
        if (last(messages) === "go") {
          await call(given, "agent_start", "s", starter("R"));
          return "started";
        }
        await call(given, "ask_user", "x2", {
          question: "Q?",
          options: ["a", "b"],
          recommended: 1,
        });
        await call(given, "memory_write", "x3", {
          op: "add",
          text: "Durable fact",
          reason: "The user said so.",
        });
        return hang(signal);
      },
    },
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await until(() => engine.runs.has(engine.listAgents(chat.id)[0].id));
  const second = engine.send(chat.id, "act").catch((e) => e);
  await until(
    () =>
      engine.db
        .prepare(
          "SELECT count(*) AS n FROM tool_calls WHERE name='memory_write' AND status='complete'",
        )
        .get().n === 1,
  );
  engine.shutdown();
  await engine.whenIdle();
  await second;
  engine.close();
  engine = open({ transport: { run: async () => "ok" } });
  engine.recover();
  await engine.whenIdle();
  assert.equal(
    engine.db
      .prepare("SELECT count(*) AS n FROM decisions WHERE chat_id=? AND state='open'")
      .get(chat.id).n,
    1,
  );
  assert.deepEqual(
    engine.learned.list("personal").map((m) => m.text),
    ["Durable fact"],
  );
  assert.deepEqual(
    engine.db
      .prepare(
        "SELECT name,status FROM tool_calls WHERE name IN ('ask_user','memory_write') ORDER BY name",
      )
      .all()
      .map((c) => [c.name, c.status]),
    [
      ["ask_user", "complete"],
      ["memory_write", "complete"],
    ],
  );
});

test("a message queued during a run is announced, clears the stored draft and shows as waiting until the turn claims it", async (t) => {
  const { open } = fixture(t, { transport: { run: async () => "ok" } });
  const engine = open();
  const chat = engine.createChat();
  const events = [];
  engine.on("change", (e) => events.push(e.type));
  engine.runs.set(chat.id, new AbortController());
  engine.saveDraft(chat.id, "later");
  const queued = await engine.send(chat.id, "when you can");
  engine.runs.delete(chat.id);
  assert.equal(queued.queued, true);
  assert.deepEqual(
    queued.queuedMessages.map((m) => m.content),
    ["when you can"],
  );
  assert.equal(queued.draft, "");
  assert.ok(events.includes("queued"));
  engine.wakeSoon(chat.id);
  await engine.whenIdle();
  assert.deepEqual(engine.getChat(chat.id).queuedMessages, []);
});

/** A chat with an agent that finished; `again` queues more work for it as its chat does. */
async function idleAgent(t, options = {}) {
  const { open } = fixture(t, {
    ...options,
    transport: {
      async run({ messages, tools, signal }) {
        if (isAgent(messages)) {
          const brief = messages.find((m) => m.content.startsWith("Brief:")).content;
          if (brief.endsWith("Busy")) return hang(signal);
          return "done\nEvidence: ok\nOutcome: completed";
        }
        const text = last(messages);
        if (text === "Idle" || text === "Busy")
          await call(tools, "agent_start", text, starter(text));
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "Idle");
  await engine.whenIdle();
  const [{ id }] = engine.listAgents(chat.id);
  const again = () =>
    engine.insertEvent(id, {
      kind: "agent_message",
      sender: "parent",
      sourceId: chat.id,
      payload: { content: "again" },
    });
  const working = () =>
    engine.db
      .prepare("SELECT count(*) AS n FROM chats WHERE role='agent' AND work_state='working'")
      .get().n;
  return { engine, chat, id, again, working };
}

test("a start that fails before its turn begins gives the slot back once, without looping", async (t) => {
  const { engine, id, again, working } = await idleAgent(t);
  again();
  let calls = 0;
  engine.toolRegistry.snapshot = () => {
    calls++;
    throw new Error("snapshot failed");
  };
  await assert.rejects(engine.wake(id), /snapshot failed/);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls, 1);
  assert.equal(engine.getChat(id).workState, "ready");
  assert.equal(working(), 0);
});

test("draining announces nothing more for work still waiting on a slot, and a freed slot starts it once", async (t) => {
  const { engine, chat, id, again, working } = await idleAgent(t, {
    limits: { agentsPerChat: 1 },
  });
  await engine.send(chat.id, "Busy");
  const busy = engine.listAgents(chat.id).find((a) => a.title === "Busy");
  await until(() => engine.runs.has(busy.id));
  again();
  const events = [];
  engine.on("change", (e) => events.push(e.type));
  engine.drainQueued();
  engine.drainQueued();
  assert.deepEqual(
    events.filter((type) => type === "waiting"),
    [],
  );
  assert.equal(engine.runs.has(id), false);
  assert.equal(working(), 1);
  const turns = () => engine.getChat(id).messages.filter((m) => m.role === "assistant").length;
  assert.equal(turns(), 1);
  await engine.stopAgent(busy.id);
  await until(() => turns() === 2);
  await engine.whenIdle();
  assert.equal(turns(), 2);
  assert.equal(engine.getChat(id).workState, "ready");
});

test("work for two idle agents with a cap of 1 never runs at once, and both do it", async (t) => {
  let running = 0,
    most = 0;
  const worked = [];
  const { open } = fixture(t, {
    limits: { agentsPerChat: 1 },
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) {
          most = Math.max(most, ++running);
          await new Promise((r) => setTimeout(r, 20));
          running--;
          worked.push(messages.find((m) => m.content.startsWith("Brief:")).content);
          return "done\nEvidence: ok\nOutcome: completed";
        }
        const text = last(messages);
        if (text === "One" || text === "Two") await call(tools, "agent_start", text, starter(text));
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  for (const text of ["One", "Two"]) {
    await engine.send(chat.id, text);
    await engine.whenIdle();
  }
  worked.length = most = 0;
  const agents = engine.listAgents(chat.id);
  assert.equal(agents.length, 2);
  for (const { id } of agents)
    engine.queueEvent(id, {
      kind: "agent_message",
      sender: "parent",
      sourceId: chat.id,
      payload: { content: "again" },
    });
  await until(() => worked.length === 2);
  await engine.whenIdle();
  assert.equal(most, 1);
  assert.deepEqual(worked.sort(), ["Brief:\nOne", "Brief:\nTwo"]);
});
