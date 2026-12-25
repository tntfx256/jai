import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { roles } from "../src/tools/registry.ts";
import { AGENT_DEADLINE_MS, AGENT_TOOL_CALLS, TURN_TOOL_CALLS } from "../src/tools/limits.ts";
import { routers } from "../../plugins/router/src/routers.ts";
/** The router plugin's slots with their pick replaced: the plan, admission and efforts stay the real ones. */
const pickWith = (route) =>
  Object.fromEntries(Object.entries(routers).map(([tag, slot]) => [tag, { ...slot, route }]));

const route = {
  id: "one",
  provider: "test",
  account: "account A",
  model: "model",
  efforts: ["high", "low"],
  effortModels: { high: "model-high", low: "model-low" },
};
const second = {
  id: "two",
  provider: "test",
  account: "account B",
  model: "other",
  efforts: ["high", "low"],
};
const plugin = (id, version, execute) => ({ id, version, execute });
const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });
const isAgent = (messages) =>
  messages.some((m) => m.role === "system" && m.content.startsWith("You are an agent:"));
const briefOf = (messages) =>
  messages.find((m) => m.role === "system" && m.content.startsWith("Brief:\n"))?.content.slice(7);
const last = (messages) => messages.findLast((m) => m.role === "user").content;
const hang = (signal) =>
  new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(Error("aborted")), { once: true }),
  );
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw Error("timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
};

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-agents-"));
  const dbPath = join(dir, "db.sqlite");
  const engines = [];
  const tools =
    options.tools ??
    createMacTools({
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
      routes: [route, second],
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
const agentsOf = (engine, chatId) => engine.listAgents(chatId);
const row = (engine, id) =>
  engine.db
    .prepare(
      "SELECT role,work_state AS workState,preferred_route AS preferredRoute,preferred_effort AS preferredEffort,task_class AS taskClass,origin_message_id AS origin,brief,brief_context AS briefContext,title FROM chats WHERE id=?",
    )
    .get(id);

test("two chats each start two agents; each agent works in its starter workspace, and each starter is woken with only its own replies", async (t) => {
  const requests = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools, route: selected }) {
        requests.push({ messages, selected, names: tools?.definitions.map((d) => d.name) });
        if (isAgent(messages)) {
          assert.deepEqual(
            tools.definitions.map((d) => d.name),
            ["bash", "web_search", "web_fetch", "agent_message"],
          );
          assert.equal(
            (
              await call(tools, "agent_start", "nested", {
                acceptance: "It is done.",
                brief: "nested",
              })
            ).isError,
            true,
          );
          const bash = await call(tools, "bash", "b", { command: "pwd" });
          return `done ${briefOf(messages).split("\n")[0]} ${bash.content}\nEvidence: ok\nOutcome: completed`;
        }
        const text = last(messages);
        if (text.startsWith("parent-")) {
          const label = text.slice(-1);
          for (const n of [1, 2]) {
            const started = await call(tools, "agent_start", `s${n}`, {
              acceptance: "It is done.",
              brief: `goal-${label}${n}`,
              context: `context-${label}${n}`,
            });
            assert.equal(started.isError, false);
            assert.ok(JSON.parse(started.content).agentId);
          }
          return `started ${label}`;
        }
        return "thanks";
      },
    },
  });
  const engine = open();
  const a = engine.createChat(),
    b = engine.createChat();
  await Promise.all([
    engine.send(a.id, "parent-private-A", route.id),
    engine.send(b.id, "parent-private-B", route.id),
  ]);
  await engine.whenIdle();

  const agentTurns = requests.filter((r) => isAgent(r.messages));
  assert.equal(agentTurns.length, 4);
  const parentRoute = requests.find((r) => !isAgent(r.messages)).selected;
  for (const r of agentTurns) {
    assert.deepEqual(
      [r.selected.account, r.selected.effort, r.selected.wireModel],
      [parentRoute.account, parentRoute.effort, parentRoute.wireModel],
    );
    assert.doesNotMatch(JSON.stringify(r.messages), /parent-private/);
  }
  for (const [chat, label, other] of [
    [a, "A", "B"],
    [b, "B", "A"],
  ]) {
    const messages = engine.getChat(chat.id).messages;
    const delivered = messages.filter((m) => m.sender === "agent");
    assert.equal(delivered.length, 2);
    for (const m of delivered) {
      assert.match(
        m.content,
        new RegExp(
          `^done goal-${label}[12] bash:pwd@${chat.id}\\nEvidence: ok\\nOutcome: completed$`,
        ),
      );
      assert.doesNotMatch(m.content, new RegExp(`goal-${other}`));
      assert.match(
        m.eventLabel,
        /^Agent "goal-[AB][12]" \(id [0-9a-f-]{36}\) reports it completed its brief \(not from the user\)\.\nEvidence it gave:\nok\nIts full reply:$/,
      );
    }
    assert.equal(messages.at(-1).content, "thanks");
    // The starter never sees an agent's tool calls; they belong to the agent's own transcript.
    assert.deepEqual(
      engine.listToolCalls(chat.id).map((c) => c.name),
      ["agent_start", "agent_start"],
    );
    const listed = agentsOf(engine, chat.id);
    assert.deepEqual(
      listed.map((x) => [x.role, x.workState]),
      [
        ["agent", "ready"],
        ["agent", "ready"],
      ],
    );
    const transcript = engine.getChat(listed[0].id);
    assert.equal(transcript.parentChatId, chat.id);
    assert.equal(transcript.brief, `goal-${label}1`);
    assert.equal(transcript.briefContext, `context-${label}1`);
    assert.deepEqual(
      engine
        .listToolCalls(transcript.id)
        .map((c) => c.name)
        .filter((n) => n === "bash"),
      ["bash"],
    );
    assert.throws(() => engine.saveDraft(transcript.id, "hello"), /read-only/);
  }
  // Hidden agent chats never reach the sidebar.
  assert.deepEqual(
    engine
      .listChats()
      .map((c) => c.id)
      .sort(),
    [a.id, b.id].sort(),
  );
  assert.deepEqual(engine.getLayout().items[""].sort(), [a.id, b.id].sort());
});

test("hidden agent chats keep no draft of the user's, are absent from the sidebar and silent in the renderer, but event wakes run them", async (t) => {
  const delta = [];
  let lateDelta;
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools, onDelta }) {
        if (isAgent(messages)) {
          onDelta("streamed");
          lateDelta = onDelta;
          return "finished";
        }
        if (last(messages) === "go")
          await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "work" });
        return "ok";
      },
    },
  });
  const engine = open();
  engine.on("change", (event) => delta.push(event));
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  const [agent] = agentsOf(engine, chat.id);
  const before = engine.getChat(agent.id);
  for (const mutate of [
    () => engine.saveDraft(agent.id, "x"),
    () => engine.markChatUsed(agent.id),
  ]) {
    assert.throws(mutate, /agent transcript is read-only/i);
  }
  assert.throws(() => engine.moveChat(agent.id, "", undefined), /Chat not found/);
  lateDelta("late chunk");
  assert.deepEqual(engine.getChat(agent.id), before);
  // The renderer hears about the agent only as a change of its starter's list; never as a chat or a streamed delta.
  assert.ok(
    delta.every((event) => event.chatId !== agent.id),
    JSON.stringify(delta.filter((event) => event.chatId === agent.id).map((e) => e.type)),
  );
  assert.ok(
    delta.some(
      (event) =>
        event.chatId === chat.id &&
        event.type === "agents" &&
        event.agents.some((a) => a.id === agent.id),
    ),
  );
  assert.deepEqual(
    engine.listChats().map((c) => c.id),
    [chat.id],
  );
  // A message from the starter wakes it by event.
  const api = engine.agentApi({
    chatId: chat.id,
    role: "chat",
    route,
    originId: "o",
    toolCallId: null,
    signal: new AbortController().signal,
  });
  api.message({ to: agent.id, text: "more" });
  await engine.whenIdle();
  assert.equal(engine.getChat(agent.id).messages.filter((m) => m.role === "assistant").length, 2);
});

test("a timeout and a failure reach the starter in different words, finish the turn, and nothing runs again by itself", async (t) => {
  const runs = [];
  const { open } = fixture(t, {
    limits: { agentDeadlineMs: 60 },
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) {
          const brief = briefOf(messages);
          runs.push(brief);
          if (brief === "Slow one") return new Promise(() => {}); // ignores its signal: the deadline must still end it
          throw Error("provider down");
        }
        if (last(messages) === "go")
          for (const brief of ["Slow one", "Broken one"])
            await call(tools, "agent_start", brief, { brief, acceptance: "It is done." });
        return "seen";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  const inputs = engine
    .getChat(chat.id)
    .messages.filter((m) => m.sender === "agent")
    .map((m) => [m.eventLabel, m.content]);
  const id = (title) => agentsOf(engine, chat.id).find((a) => a.title === title).id;
  assert.ok(
    inputs.some(
      ([label]) =>
        label ===
        `Agent "Slow one" (id ${id("Slow one")}) timed out after 1 second (not from the user).`,
    ),
    JSON.stringify(inputs),
  );
  assert.ok(
    inputs.some(
      ([label, content]) =>
        label ===
          `Agent "Broken one" (id ${id("Broken one")}) failed (not from the user). Reason:` &&
        content === "provider down",
    ),
  );
  assert.deepEqual(
    agentsOf(engine, chat.id).map((a) => [a.title, a.workState]),
    [
      ["Slow one", "ready"],
      ["Broken one", "failed"],
    ],
  );
  // Neither ran twice, and nothing waits: a failed or timed out turn is finished, not retried.
  assert.deepEqual(runs.sort(), ["Broken one", "Slow one"]);
  assert.equal(
    engine.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE delivered_at IS NULL AND cancelled_at IS NULL",
      )
      .get().n,
    0,
  );
  assert.equal(engine.getChat(id("Slow one")).messages.at(-1).error, "Timed out after 1 second.");
  // A message from the starter starts a fresh turn, also for the failed one.
  const api = engine.agentApi({
    chatId: chat.id,
    role: "chat",
    route,
    originId: "o",
    toolCallId: null,
    signal: new AbortController().signal,
  });
  api.message({ to: id("Broken one"), text: "retry" });
  await engine.whenIdle();
  assert.equal(runs.filter((r) => r === "Broken one").length, 2);
});

test("a stopped agent keeps its brief, cancels what waited for it, and starts a new turn when its starter writes again", async (t) => {
  const requests = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools, signal }) {
        if (isAgent(messages)) {
          requests.push(messages);
          if (/Start working/.test(last(messages))) return hang(signal);
          return `resumed with: ${last(messages).split("\n").at(-1)}`;
        }
        if (last(messages) === "go")
          await call(tools, "agent_start", "s", {
            acceptance: "It is done.",
            brief: "Keep this brief\nsecond line",
            context: "and this context",
          });
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  const [agent] = agentsOf(engine, chat.id);
  await until(() => engine.runs.has(agent.id));
  const api = engine.agentApi({
    chatId: chat.id,
    role: "chat",
    route,
    originId: "o",
    toolCallId: null,
    signal: new AbortController().signal,
  });
  api.message({ to: agent.id, text: "queued before the stop" });
  assert.equal((await engine.stopAgent(agent.id)).workState, "ready");
  await engine.whenIdle();
  assert.equal(row(engine, agent.id).workState, "ready");
  assert.equal(
    engine.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE chat_id=? AND delivered_at IS NULL AND cancelled_at IS NULL",
      )
      .get(agent.id).n,
    0,
  );
  assert.equal(
    engine.getChat(chat.id).messages.findLast((m) => m.sender === "agent").eventLabel,
    `Agent "Keep this brief" (id ${agent.id}) was stopped by the user (not a message from the user). Do not restart it or redo its work unless the user asks.`,
  );
  api.message({ to: agent.id, text: "carry on" });
  await engine.whenIdle();
  const resumed = requests.at(-1);
  assert.equal(briefOf(resumed), "Keep this brief\nsecond line");
  assert.match(
    resumed.find((m) => m.content.startsWith("Context supplied")).content,
    /and this context/,
  );
  assert.equal(last(resumed), 'Message from your parent "go" (not from the user):\ncarry on');
  assert.equal(
    engine.getChat(chat.id).messages.findLast((m) => m.sender === "agent").content,
    "resumed with: carry on",
  );
  // A stopped agent that is already idle is a no-op.
  assert.equal((await engine.stopAgent(agent.id)).workState, "ready");
  assert.equal(engine.getChat(chat.id).messages.filter((m) => m.sender === "agent").length, 2);
});

test("a message sent to a running agent is read when its turn ends, and the reply of that first turn is withheld until the next one ends", async (t) => {
  const gate = Promise.withResolvers();
  const turns = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) {
          turns.push(last(messages));
          if (turns.length === 1) await gate.promise;
          return `turn ${turns.length}`;
        }
        if (last(messages) === "go")
          await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "work" });
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  const [agent] = agentsOf(engine, chat.id);
  await until(() => engine.runs.has(agent.id));
  const api = engine.agentApi({
    chatId: chat.id,
    role: "chat",
    route,
    originId: "o",
    toolCallId: null,
    signal: new AbortController().signal,
  });
  api.message({ to: agent.id, text: "steer" });
  gate.resolve();
  await engine.whenIdle();
  assert.deepEqual(turns, [
    "Note from JAI (not from the user):\nStart working on your brief.",
    'Message from your parent "go" (not from the user):\nsteer',
  ]);
  const replies = engine.getChat(chat.id).messages.filter((m) => m.sender === "agent");
  assert.deepEqual(
    replies.map((m) => m.content),
    ["turn 2"],
  );
});

test("limits: 3 running per chat, 8 across the app, and 6 per user message even when each finishes", async (t) => {
  const results = [];
  const release = Promise.withResolvers();
  const { open } = fixture(t, {
    limits: { agentsPerUserMessage: 6 },
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) {
          await release.promise;
          return "finished";
        }
        const text = last(messages);
        if (text.startsWith("four"))
          for (let n = 1; n <= 4; n++)
            results.push(
              await call(tools, "agent_start", `h${text}${n}`, {
                acceptance: "It is done.",
                brief: `hold ${text} ${n}`,
              }),
            );
        return "idle";
      },
    },
  });
  const engine = open();
  try {
    const chat = engine.createChat();
    await engine.send(chat.id, "four");
    assert.deepEqual(
      results.map((r) => r.isError),
      [false, false, false, true],
    );
    assert.match(
      results[3].content,
      /already has 3 agents running, the limit\. .*No agent was started\./,
    );
    // 8 across the app, counted over chats with separate budgets.
    results.length = 0;
    for (let n = 0; n < 2; n++) await engine.send(engine.createChat().id, `four${n}`);
    assert.deepEqual(
      results.map((r) => r.isError),
      [false, false, false, true, false, false, true, true],
    );
    assert.equal(
      engine.db
        .prepare("SELECT count(*) AS n FROM chats WHERE role='agent' AND work_state='working'")
        .get().n,
      8,
    );
    results.length = 0;
    await engine.send(engine.createChat().id, "four-app");
    assert.deepEqual(
      results.map((r) => r.isError),
      [true, true, true, true],
    );
    assert.match(results[0].content, /already has 8 agents running across all chats, the limit/);
  } finally {
    release.resolve();
  }
  await engine.whenIdle();

  // Per user message: six, then refused; and resuming counts against the three running.
  const rest = fixture(t, {
    limits: { agentsPerChat: 20, agentsPerApp: 20 },
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) return "finished";
        const text = last(messages);
        if (text === "six")
          for (let n = 1; n <= 7; n++)
            results.push(
              await call(tools, "agent_start", `six${n}`, {
                acceptance: "It is done.",
                brief: `six ${n}`,
              }),
            );
        return "idle";
      },
    },
  });
  const two = rest.open();
  results.length = 0;
  const chat = two.createChat();
  await two.send(chat.id, "six");
  await two.whenIdle();
  assert.deepEqual(
    results.map((r) => r.isError),
    [false, false, false, false, false, false, true],
  );
  assert.match(results[6].content, /already led to 6 agents, the limit per user message/);
});

test("the origin cap counts agents started by wake turns that a user message led to, and a new user message starts a new chain", async (t) => {
  const results = [];
  const { open } = fixture(t, {
    limits: { agentsPerUserMessage: 2 },
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) return "ok" + "\nEvidence: ok\nOutcome: completed";
        const text = last(messages);
        if (text === "chain" || text.startsWith('Agent "chain')) {
          results.push(
            await call(tools, "agent_start", `chain-${results.length}`, {
              acceptance: "It is done.",
              brief: `chain ${results.length}`,
            }),
          );
          return "more";
        }
        return "idle";
      },
    },
  });
  const engine = open();
  const chain = engine.createChat();
  await engine.send(chain.id, "chain");
  await engine.whenIdle();
  // The typed turn starts one, its wake starts the second, and the next wake is refused.
  assert.deepEqual(
    results.map((r) => r.isError),
    [false, false, true],
  );
  assert.match(results[2].content, /already led to 2 agents, the limit per user message/);
  results.length = 0;
  await engine.send(chain.id, "chain");
  await engine.whenIdle();
  assert.equal(results[0].isError, false);
});

test("resuming a finished agent takes a running slot: it works while fewer than 3 run and is refused with a clear error when 3 do", async (t) => {
  const release = Promise.withResolvers();
  const results = [];
  const { open } = fixture(t, {
    limits: { agentsPerUserMessage: 20 },
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) {
          if (briefOf(messages).startsWith("hold")) await release.promise;
          return "finished";
        }
        const text = last(messages);
        if (text === "start") {
          await call(tools, "agent_start", "quick", { acceptance: "It is done.", brief: "quick" });
          return "ok";
        }
        if (text === "fill")
          for (const n of [1, 2, 3])
            await call(tools, "agent_start", `hold${n}`, {
              acceptance: "It is done.",
              brief: `hold ${n}`,
            });
        if (text === "resume")
          results.push(
            await call(tools, "agent_message", "resume", {
              to: engine.listAgents(chat.id).find((a) => a.title === "quick").id,
              text: "again",
            }),
          );
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "start");
  await engine.whenIdle();
  await engine.send(chat.id, "resume");
  await engine.whenIdle();
  assert.equal(results[0].isError, false);
  assert.equal(
    engine
      .getChat(engine.listAgents(chat.id).find((a) => a.title === "quick").id)
      .messages.filter((m) => m.role === "assistant").length,
    2,
  );
  await engine.send(chat.id, "fill");
  await until(
    () => engine.listAgents(chat.id).filter((a) => a.workState === "working").length === 3,
  );
  await engine.send(chat.id, "resume");
  assert.equal(results[1].isError, true);
  assert.match(
    results[1].content,
    /3 of your agents are already running, the limit\. .*Nothing was sent\./,
  );
  release.resolve();
  await engine.whenIdle();
});

test("scoping: agent_message reaches only the caller's own agents or its own parent; every other ID is an error that changes nothing", async (t) => {
  const results = [];
  let foreign, sibling;
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) {
          // A hidden agent may only write to its parent.
          results.push([
            "agent to sibling",
            await call(tools, "agent_message", "a1", { to: sibling, text: "hi" }),
          ]);
          results.push([
            "agent to self-made id",
            await call(tools, "agent_message", "a2", { to: "no-such-id", text: "hi" }),
          ]);
          results.push([
            "agent to parent",
            await call(tools, "agent_message", "a3", { to: "parent", text: "early note" }),
          ]);
          return "fine";
        }
        const text = last(messages);
        if (text === "go") {
          await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "mine" });
          results.push([
            "foreign",
            await call(tools, "agent_message", "f1", { to: foreign, text: "hi" }),
          ]);
          results.push([
            "unknown",
            await call(tools, "agent_message", "f2", { to: "no-such-id", text: "hi" }),
          ]);
          results.push([
            "parent of a chat",
            await call(tools, "agent_message", "f3", { to: "parent", text: "hi" }),
          ]);
        }
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat(),
    other = engine.createChat();
  // An agent of another chat, made directly so it is idle.
  foreign = "foreign-agent";
  sibling = "sibling-agent";
  const now = new Date().toISOString();
  for (const id of [foreign, sibling])
    engine.db
      .prepare(
        "INSERT INTO chats(id,title,role,parent_chat_id,work_state,position,created_at,updated_at,last_used_at) VALUES(?,?,'agent',?,'ready',0,?,?,?)",
      )
      .run(id, id, other.id, now, now, now);
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  const byName = Object.fromEntries(results.map(([name, result]) => [name, result]));
  for (const name of ["foreign", "unknown", "agent to sibling", "agent to self-made id"]) {
    assert.equal(byName[name].isError, true, name);
    assert.match(
      byName[name].content,
      /No agent with that ID was started by you|can only message its parent/,
      name,
    );
  }
  assert.equal(byName["parent of a chat"].isError, true);
  assert.match(byName["parent of a chat"].content, /Only an agent started by another chat/);
  assert.equal(byName["agent to parent"].isError, false);
  assert.equal(
    engine.db
      .prepare("SELECT count(*) AS n FROM events WHERE chat_id IN (?,?)")
      .get(foreign, sibling).n,
    0,
  );
  // The early note reached the starter as a message, labelled with the agent's ID, apart from the final reply.
  const notes = engine
    .getChat(chat.id)
    .messages.filter((m) => m.sender === "agent" && /early note/.test(m.content));
  assert.equal(notes.length, 1);
  assert.match(
    notes[0].eventLabel,
    /^Message from agent "mine" \(id [0-9a-f-]{36}\) \(not from the user\):$/,
  );
});

test("route inheritance: Automatic gives Automatic, a pinned model gives the same model and effort, and a named model wins", async (t) => {
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools }) {
        const text = last(messages);
        if (!isAgent(messages) && text.startsWith("go")) {
          const args = { brief: `from ${text}`, acceptance: "It is done." };
          if (text === "go-named") args.model = "test:other";
          await call(tools, "agent_start", text, args);
        }
        return "ok";
      },
    },
  });
  const engine = open();
  const auto = engine.createChat(),
    pinned = engine.createChat(),
    named = engine.createChat();
  await engine.send(auto.id, "go-auto");
  engine.setPreferredEffort(pinned.id, "low");
  await engine.send(pinned.id, "go-pinned", "one");
  await engine.send(named.id, "go-named", "one");
  await engine.whenIdle();
  const of = (chat) => row(engine, agentsOf(engine, chat.id)[0].id);
  assert.deepEqual(
    [of(auto).preferredRoute, of(auto).preferredEffort, of(auto).taskClass],
    ["automatic", null, "reasoning"],
  );
  assert.deepEqual(
    [of(pinned).preferredRoute, of(pinned).preferredEffort, of(pinned).taskClass],
    ["one", "low", null],
  );
  assert.deepEqual([of(named).preferredRoute, of(named).taskClass], ["two", null]);
  // The agent's turn really ran on the route it was given.
  const ran = engine
    .getChat(agentsOf(engine, pinned.id)[0].id)
    .messages.find((m) => m.role === "assistant").route;
  assert.deepEqual([ran.id, ran.effort], ["one", "low"]);
  assert.equal(
    engine.getChat(agentsOf(engine, named.id)[0].id).messages.find((m) => m.role === "assistant")
      .route.id,
    "two",
  );
  // An unknown model is an error that starts nothing.
  const refused = [];
  engine.transport.run = async ({ tools }) => {
    refused.push(
      await call(tools, "agent_start", "x", {
        acceptance: "It is done.",
        brief: "b",
        model: "nope:none",
      }),
    );
    return "ok";
  };
  await engine.send(auto.id, "try");
  assert.equal(refused[0].isError, true);
  assert.match(refused[0].content, /No model "nope:none" is available/);
  assert.equal(agentsOf(engine, auto.id).length, 1);
});

test("turn budgets: a chat turn has 100 tool calls and an agent turn 150; the call after that is refused and the turn can still answer", async (t) => {
  assert.deepEqual([TURN_TOOL_CALLS, AGENT_TOOL_CALLS, AGENT_DEADLINE_MS], [100, 150, 30 * 60_000]);
  const counts = {};
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools }) {
        const who = isAgent(messages) ? "agent" : "chat";
        if (who === "chat" && last(messages) === "go")
          await call(tools, "agent_start", "start", { acceptance: "It is done.", brief: "busy" });
        if (who === "agent" || last(messages) === "go") {
          let ok = 0,
            refused;
          for (let n = 0; n < 160; n++) {
            const result = await call(tools, "bash", `b${n}`, { command: "pwd" });
            if (result.isError) {
              refused ??= [n, result.content, tools.exhausted];
            } else ok++;
          }
          counts[who] = { ok, refused };
          return "final answer";
        }
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  // The chat turn spent one call on agent_start.
  assert.equal(counts.chat.ok, 99);
  assert.deepEqual(counts.chat.refused, [
    99,
    "This turn has used its 100 tool calls. Finish with the available results.",
    true,
  ]);
  assert.equal(counts.agent.ok, 150);
  assert.deepEqual(counts.agent.refused, [
    150,
    "This turn has used its 150 tool calls. Finish with the available results.",
    true,
  ]);
  assert.equal(
    engine.getChat(chat.id).messages.find((m) => m.sender === "agent").content,
    "final answer",
  );
});

test("a restart finishes an interrupted agent turn once as interrupted, tells the starter, and does not run it again", async (t) => {
  const entered = Promise.withResolvers(),
    requests = [];
  const { open } = fixture(t);
  let engine = open({
    transport: {
      async run({ messages, tools, signal }) {
        if (isAgent(messages)) {
          entered.resolve();
          return hang(signal);
        }
        await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "Survivor" });
        return "started";
      },
    },
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await entered.promise;
  const [agent] = agentsOf(engine, chat.id);
  engine.shutdown();
  await engine.whenIdle();
  // A shutdown writes nothing for the agent.
  assert.equal(
    engine.db.prepare("SELECT count(*) AS n FROM events WHERE kind='agent_reply'").get().n,
    0,
  );
  engine.close();
  engine = open({
    transport: {
      async run({ messages }) {
        requests.push(messages);
        return "understood";
      },
    },
  });
  assert.deepEqual(engine.recover(), [chat.id]);
  await engine.whenIdle();
  assert.equal(requests.length, 1);
  assert.equal(
    last(requests[0]),
    `Agent "Survivor" (id ${agent.id}) was interrupted by a restart before it finished (not from the user).`,
  );
  assert.equal(row(engine, agent.id).workState, "ready");
  // Ready to be messaged, but not finished: the outcome says it was cut off, so it does not read Done.
  assert.equal(engine.getChat(agent.id).outcome, "interrupted");
  assert.match(engine.agentsList(chat.id), / · idle, interrupted$/);
  assert.equal(engine.getChat(agent.id).messages.filter((m) => m.role === "assistant").length, 1);
  assert.deepEqual(engine.recover(), []);
  await engine.whenIdle();
  assert.equal(requests.length, 1);
});

test("a chat with agents lists them in a pinned block that names each ID and state, and the block is cut to the latest 10", async (t) => {
  const requests = [];
  const release = Promise.withResolvers();
  const { open } = fixture(t, {
    limits: { agentsPerUserMessage: 20, agentsPerChat: 20, agentsPerApp: 20 },
    transport: {
      async run({ messages, tools }) {
        requests.push(messages);
        if (isAgent(messages)) {
          if (briefOf(messages) === "running one") await release.promise;
          return "finished\nEvidence: ok\nOutcome: completed";
        }
        if (last(messages) === "go") {
          for (let n = 0; n < 11; n++)
            await call(tools, "agent_start", `s${n}`, {
              acceptance: "It is done.",
              brief: n === 10 ? "running one" : `agent ${n}`,
            });
        }
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await until(
    () =>
      engine.listAgents(chat.id).filter((a) => a.workState === "ready").length === 10 &&
      !engine.runs.has(chat.id) &&
      !engine.db
        .prepare(
          "SELECT 1 FROM events WHERE chat_id=? AND delivered_at IS NULL AND cancelled_at IS NULL",
        )
        .get(chat.id),
  );
  await engine.send(chat.id, "status");
  const block = requests
    .findLast((m) => last(m).endsWith("status"))
    .find((m) => m.role === "system" && m.content.startsWith("Your agents")).content;
  const lines = block.split("\n").slice(1);
  assert.equal(lines.length, 10);
  assert.match(lines[0], /^- id [0-9a-f-]{36} · "running one" · running$/);
  assert.ok(lines.slice(1).every((l) => l.endsWith("· idle, completed")));
  assert.ok(!block.includes('"agent 0"'));
  release.resolve();
  await engine.whenIdle();
});

test("an agent turn is its own run: an agent has a deadline, a chat does not", async (t) => {
  const seen = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools, signal }) {
        seen.push([isAgent(messages), signal.aborted]);
        if (isAgent(messages)) return "done";
        if (last(messages) === "go")
          await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "work" });
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  assert.deepEqual(seen.map(([agent]) => agent).sort(), [false, false, true]);
});

test("no text a model reads contains the word task: tool definitions, role blocks and event labels", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-grep-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registry = createMacTools({ workspaceRoot: dir });
  t.after(() => registry.shutdown());
  const words = (text, banned) => (banned.test(text) ? text.match(banned)?.[0] : null);
  const definitionText = (role, binding) => JSON.stringify(binding.definitionFor(role));
  for (const role of roles) {
    for (const binding of registry.snapshot().filter((b) => b.roles.includes(role))) {
      const text = definitionText(role, binding);
      assert.equal(
        words(text, /\btasks?\b|taskClass|task_/i),
        null,
        `${role} ${binding.definition.name}`,
      );
    }
  }
  // Role blocks, from a real chat and agent.
  const blocks = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools }) {
        blocks.push(JSON.stringify(messages.filter((m) => m.role === "system")));
        const text = last(messages);
        if (text === "go")
          await call(tools, "agent_start", "s", {
            acceptance: "It is done.",
            brief: "plain agent",
          });
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  await engine.send(chat.id, "again");
  await engine.whenIdle();
  assert.ok(blocks.length >= 4);
  for (const block of blocks)
    assert.equal(words(block, /\btasks?\b|taskClass/i), null, block.slice(0, 120));
  // Labels for every outcome, and for a payload with none of them.
  const labels = [];
  const probe = [
    ["agent", { status: "done" }],
    ["agent", { status: "failed" }],
    ["agent", { status: "timed_out", limit: "30 minutes" }],
    ["agent", { status: "stopped" }],
    ["agent", { status: "interrupted" }],
    ["agent", { eventKind: "agent_message" }],
    ["parent", {}],
    ["engine", {}],
  ];
  const { modelHistory } = await import("../src/index.ts");
  probe.forEach(([sender, payload], n) =>
    labels.push(
      modelHistory(
        [
          {
            id: `m${n}`,
            role: "user",
            status: "complete",
            content: "x",
            sender,
            batchId: `b${n}`,
            eventId: `e${n}`,
          },
        ],
        () => ({ title: "T", agentId: "AID", ...payload }),
      )[0].content,
    ),
  );
  for (const label of labels) assert.equal(words(label, /\btasks?\b/i), null, label);
  assert.match(labels[0], /^Reply from agent "T" \(id AID\) \(not from the user\):/);
  assert.match(
    labels[3],
    /was stopped by the user \(not a message from the user\)\. Do not restart it or redo its work unless the user asks\./,
  );
});

test("every role has its own description variant, and a variant never changes what the slot accepts", () => {
  assert.deepEqual(roles, ["chat", "agent"]);
  const dir = mkdtempSync(join(tmpdir(), "jai-variants-"));
  const tools = createMacTools({ workspaceRoot: dir });
  try {
    const bindings = tools.snapshot();
    const named = (name, role) =>
      bindings.find((b) => b.definition.name === name).definitionFor(role);
    assert.match(
      named("agent_start", "chat").description,
      /Limits: 3 running from this chat, 8 across the app, 6 per user message\./,
    );
    assert.match(named("agent_start", "chat").description, /150 tool calls and 30 minutes/);
    assert.notEqual(
      named("agent_message", "chat").description,
      named("agent_message", "agent").description,
    );
    assert.match(named("agent_message", "agent").inputSchema.properties.to.description, /parent/);
    assert.deepEqual(Object.keys(named("agent_message", "agent").inputSchema.properties), [
      "to",
      "text",
    ]);
    assert.deepEqual(named("agent_start", "chat").inputSchema.required, ["brief", "acceptance"]);
    const parse = bindings.find((b) => b.definition.name === "agent_start").parse;
    assert.deepEqual(parse({ brief: "b", acceptance: "a", context: "  ", model: "" }), {
      brief: "b",
      acceptance: "a",
    });
    assert.throws(() => parse({ context: "c" }), /needs a brief/);
    assert.throws(() => parse({ brief: "b", acceptance: "a", extra: 1 }), /Unknown argument/);
    assert.throws(() => parse({ brief: "x".repeat(8001), acceptance: "a" }), /longer than 8,000/);
    assert.throws(
      () => bindings.find((b) => b.definition.name === "agent_message").parse({ to: "x" }),
      /needs to .* and text/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(
  "an agent uses managed Bash jobs in its starter workspace",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "jai-agents-managed-"));
    const tools = createMacTools({ workspaceRoot: dir });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { open } = fixture(t, {
      tools,
      transport: {
        async run({ messages, tools: bridge }) {
          if (isAgent(messages)) {
            const job = JSON.parse(
              (await call(bridge, "bash", "start-job", { action: "start", command: "sleep 30" }))
                .content,
            );
            const jobs = JSON.parse(
              (await call(bridge, "bash", "list-jobs", { action: "list" })).content,
            );
            assert.ok(jobs.jobs.some((item) => item.jobId === job.jobId));
            assert.equal(
              (await call(bridge, "bash", "stop-job", { action: "stop", jobId: job.jobId }))
                .isError,
              false,
            );
            return (await call(bridge, "bash", "read", { command: "cat marker" })).content;
          }
          if (last(messages) === "go") {
            assert.equal(
              (
                await call(bridge, "bash", "write", {
                  command: "printf parent-workspace-marker > marker",
                })
              ).isError,
              false,
            );
            await call(bridge, "agent_start", "s", {
              acceptance: "It is done.",
              brief: "check workspace",
            });
            return "started";
          }
          return "done";
        },
      },
    });
    const engine = open();
    const chat = engine.createChat();
    await engine.send(chat.id, "go");
    await engine.whenIdle();
    assert.match(
      engine.getChat(chat.id).messages.find((m) => m.sender === "agent").content,
      /parent-workspace-marker/,
    );
  },
);

test("a replacement cannot use a retained agents capability after its tool call", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-agent-capability-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let retained;
  const tools = createMacTools({
    workspaceRoot: dir,
    alternatives: {
      agent_start: [
        plugin("retain", "1", async (_input, { agents }) => {
          retained = agents;
          return { content: "Replacement finished" };
        }),
      ],
    },
    selection: { agent_start: "retain@1" },
  });
  const { open } = fixture(t, {
    tools,
    transport: {
      async run({ messages, tools: bridge }) {
        assert.equal(isAgent(messages), false);
        const result = await call(bridge, "agent_start", "start", {
          acceptance: "It is done.",
          brief: "Initial goal",
        });
        assert.equal(result.isError, false);
        await assert.rejects(
          Promise.resolve().then(() =>
            retained.start({ brief: "Uncharged late start", acceptance: "a" }),
          ),
          /abort|ended/i,
        );
        return "acknowledged";
      },
    },
  });
  const engine = open(),
    chat = engine.createChat();
  await engine.send(chat.id, "go");
  assert.deepEqual(agentsOf(engine, chat.id), []);
});

test("a message to a resumed agent carries the sender's current chain, so the wake it causes counts against the new request, not the first one", async (t) => {
  const results = [];
  let wakes = 0;
  const { open } = fixture(t, {
    limits: { agentsPerUserMessage: 2 },
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) return "ok\nEvidence: ok\nOutcome: completed";
        const text = last(messages);
        if (text === "chain")
          results.push(
            await call(tools, "agent_start", "first", {
              acceptance: "It is done.",
              brief: "first",
            }),
          );
        else if (text.startsWith('Agent "first"') && ++wakes === 1)
          results.push(
            await call(tools, "agent_start", "second", {
              acceptance: "It is done.",
              brief: "second",
            }),
          );
        else if (text.startsWith("again")) {
          const first = engineRef.listAgents(chatRef.id)[0];
          await call(tools, "agent_message", "m", { to: first.id, text: "redo" });
        } else if (text.startsWith("Agent ") && wakes > 1 && results.length === 2)
          results.push(
            await call(tools, "agent_start", "third", {
              acceptance: "It is done.",
              brief: "third",
            }),
          );
        return "ok";
      },
    },
  });
  const engineRef = open();
  const chatRef = engineRef.createChat();
  await engineRef.send(chatRef.id, "chain");
  await engineRef.whenIdle();
  assert.deepEqual(
    results.map((r) => r.isError),
    [false, false],
  );
  const agent = engineRef.listAgents(chatRef.id)[0];
  await engineRef.send(chatRef.id, "again");
  await engineRef.whenIdle();
  // The agent's second turn and the reply it sends continue the chain of 'again', which has started nothing yet.
  const sent = engineRef.db
    .prepare(
      "SELECT json_extract(payload,'$.originId') AS id FROM events WHERE chat_id=? AND sender='parent'",
    )
    .all(agent.id);
  const again = engineRef.db
    .prepare("SELECT id FROM messages WHERE chat_id=? AND content='again'")
    .get(chatRef.id).id;
  assert.deepEqual(
    sent.map((e) => e.id),
    [again],
  );
  assert.equal(results.length, 3);
  assert.equal(results[2].isError, false);
  assert.equal(
    engineRef.db.prepare("SELECT count(*) AS n FROM chats WHERE origin_message_id=?").get(again).n,
    1,
  );
});

test("a pinned starter's agent_start result names no internal route id, and the agent role text gives no rule of behaviour", async (t) => {
  const results = [];
  const seen = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) {
          seen.push(messages.find((m) => m.content.startsWith("You are an agent:")).content);
          return "ok";
        }
        results.push(
          await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "work" }),
        );
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go", "one");
  await engine.whenIdle();
  assert.doesNotMatch(results[0].content, /"route":"one"/);
  assert.match(results[0].content, /"route":"This chat's model"/);
  assert.doesNotMatch(seen[0], /Nobody will answer/);
  // The role text says what the agent is, and nothing on how to behave.
  assert.doesNotMatch(seen[0], /do not ask the user|tool calls and/);
});

test("deleting a chat with Undo leaves no agent of it working: one started the moment before, and one still running", async (t) => {
  const { open } = fixture(t, {
    transport: {
      async run({ messages, signal }) {
        return isAgent(messages) ? hang(signal) : "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  const api = engine.agentApi({
    chatId: chat.id,
    role: "chat",
    route,
    originId: "o",
    toolCallId: null,
    signal: new AbortController().signal,
  });
  const running = await api.start({ brief: "running", acceptance: "a" });
  await until(() => engine.runs.has(running.agentId));
  const started = api.start({ brief: "racing", acceptance: "a" }),
    deleting = engine.scheduleChatDelete(chat.id);
  await started.catch(() => {});
  await deleting;
  engine.undoChatDelete(chat.id);
  await engine.whenIdle();
  assert.ok(engine.listAgents(chat.id).some((a) => a.id === running.agentId));
  for (const agent of engine.listAgents(chat.id)) {
    assert.equal(agent.workState, "ready");
    assert.equal(agent.outcome, "stopped");
  }
});

test("a running agent of a deleted chat stops without a word to it: an Undo at once wakes nobody", async (t) => {
  const turns = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools, signal }) {
        turns.push(isAgent(messages) ? "agent" : "chat");
        if (isAgent(messages)) return hang(signal);
        if (turns.length === 1)
          await call(tools, "agent_start", "a", { brief: "Look", acceptance: "Found" });
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go", "one");
  const [agent] = engine.listAgents(chat.id);
  await until(() => turns.includes("agent") && engine.runs.has(agent.id));
  const deleted = engine.scheduleChatDelete(chat.id);
  // Before the agent's reply has ended, when the chat is there again to be told.
  engine.undoChatDelete(chat.id);
  await deleted;
  await engine.whenIdle();
  await new Promise((resolve) => setTimeout(resolve, 60));
  await engine.whenIdle();
  assert.deepEqual(turns, ["chat", "agent"], "the chat is not woken");
  assert.equal(
    engine.db.prepare("SELECT count(*) AS n FROM events WHERE kind='agent_reply'").get().n,
    0,
  );
  assert.deepEqual(
    engine.listAgents(chat.id).map((a) => [a.workState, a.outcome]),
    [["ready", "stopped"]],
  );
});

// A preparation step that ignores its signal and never returns: an agent must still end at its deadline or on Stop.
const stuckStep = (starter, real) => ({
  prepare: async (input) =>
    input.chatId === starter() ? real.prepare(input) : new Promise(() => {}),
});

for (const step of ["context preparation", "route discovery"])
  for (const ending of ["deadline", "Stop"]) {
    test(`a stuck ${step} does not outlive the agent ${ending}, and the slot and the account count are freed`, async (t) => {
      let chatId,
        stuck = false;
      const real = {
        async prepare({ messages }) {
          return { messages, estimatedTokens: 1, sources: {} };
        },
      };
      const routes = async () =>
        step === "route discovery" && stuck ? new Promise(() => {}) : [route];
      const { open } = fixture(t, {
        limits: { agentDeadlineMs: ending === "deadline" ? 40 : 60_000 },
        routes,
        contextManager: step === "context preparation" ? stuckStep(() => chatId, real) : real,
        transport: {
          async run({ messages, tools }) {
            if (isAgent(messages)) return "done";
            if (last(messages) === "go") {
              stuck = true;
              await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "Slow" });
            }
            return "ok";
          },
        },
      });
      const engine = open();
      const chat = engine.createChat();
      chatId = chat.id;
      await engine.send(chat.id, "go");
      const [agent] = agentsOf(engine, chat.id);
      // With a 40 ms deadline the run can end before a poll sees it start, so only Stop waits for it.
      if (ending === "Stop") {
        await until(() => engine.runs.has(agent.id));
        await engine.stopAgent(agent.id);
      }
      await until(
        () => !engine.runs.has(agent.id) && row(engine, agent.id).workState !== "working",
      );
      // The starter's own wake turn may still hold its count for a moment; the stuck agent's must be gone with it.
      await until(() => engine.inFlight.size === 0);
      assert.equal(row(engine, agent.id).workState, "ready");
      if (ending === "deadline")
        assert.equal(engine.getChat(agent.id).messages.at(-1).error, "Timed out after 1 second.");
    });
  }

test("a router that never returns ends with its agent turn and does not block another chat's route choice", async (t) => {
  let stuck = false;
  const router = async ({ routes, chat }) =>
    stuck && chat.role === "agent" ? new Promise(() => {}) : { route: routes[0], reason: "first" };
  const { open } = fixture(t, {
    limits: { agentDeadlineMs: 40 },
    routers: pickWith(router),
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) return "done";
        if (last(messages) === "go") {
          stuck = true;
          await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "Slow" });
        }
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  const [agent] = agentsOf(engine, chat.id);
  await until(() => !engine.runs.has(agent.id) && row(engine, agent.id).workState !== "working");
  stuck = false;
  const other = engine.createChat();
  assert.equal((await engine.send(other.id, "hello")).messages.at(-1).content, "ok");
});

test("a post-reply indexing step that never returns does not hold a stopped agent", async (t) => {
  let chatId;
  const retriever = { index: (id) => (id === chatId ? Promise.resolve() : new Promise(() => {})) };
  const { open } = fixture(t, {
    retriever,
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) return "done";
        if (last(messages) === "go")
          await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "Slow" });
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  chatId = chat.id;
  await engine.send(chat.id, "go");
  const [agent] = agentsOf(engine, chat.id);
  await until(() => engine.runs.has(agent.id));
  await engine.stopAgent(agent.id);
  await until(() => !engine.runs.has(agent.id));
  assert.equal(row(engine, agent.id).workState, "ready");
});

test("an ended agent can be archived and brought back: it keeps its row and transcript, leaves the unverified items, and returns when its chat writes to it", async (t) => {
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools, signal }) {
        if (isAgent(messages)) {
          if (/Start working/.test(last(messages))) return hang(signal);
          return `again: ${last(messages).split("\n").at(-1)}\nEvidence: ok\nOutcome: completed`;
        }
        if (last(messages) === "go")
          await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "Archive me" });
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  const changes = [];
  engine.on("change", (event) => {
    if (event.type === "agents") changes.push(event.agents.map((a) => a.archivedAt ?? null));
  });
  await engine.send(chat.id, "go");
  const [agent] = agentsOf(engine, chat.id);
  await until(() => engine.runs.has(agent.id));
  assert.throws(() => engine.archiveAgent(agent.id), /working/);
  await engine.stopAgent(agent.id);
  await engine.whenIdle();
  assert.equal(agentsOf(engine, chat.id)[0].archivedAt, null);
  assert.throws(() => engine.archiveAgent(chat.id), /Agent not found/);

  // An unverified result is listed in the chat's inbox until its agent is archived.
  engine.db.prepare("UPDATE chats SET outcome='unreported' WHERE id=?").run(agent.id);
  assert.deepEqual(
    engine.getChat(chat.id).inbox.items.map((i) => i.kind),
    ["unverified"],
  );
  changes.length = 0;
  assert.deepEqual(engine.archiveAgent(agent.id), { id: agent.id, archived: true });
  assert.equal(typeof agentsOf(engine, chat.id)[0].archivedAt, "string");
  assert.equal(changes.length, 1, "the starter's list is told once");
  assert.deepEqual(engine.getChat(chat.id).inbox, { items: [], remaining: 0, waiting: null });
  assert.ok(engine.listChatSummaries().find((c) => c.id === chat.id).inbox.items.length === 0);
  // Archiving again, and its transcript, change nothing.
  engine.archiveAgent(agent.id);
  assert.equal(changes.length, 1);
  assert.ok(engine.getChat(agent.id).messages.length > 0);

  // A message from its chat brings it back to the list and it works.
  const api = engine.agentApi({
    chatId: chat.id,
    role: "chat",
    route,
    originId: "o",
    toolCallId: null,
    signal: new AbortController().signal,
  });
  api.message({ to: agent.id, text: "once more" });
  assert.equal(agentsOf(engine, chat.id)[0].archivedAt, null);
  await engine.whenIdle();
  assert.equal(
    engine.getChat(chat.id).messages.findLast((m) => m.sender === "agent").content,
    "again: once more\nEvidence: ok\nOutcome: completed",
  );

  // An unverified report still waiting for the chat is not listed once its agent is archived, and is still delivered later.
  engine.db.prepare("UPDATE chats SET outcome='completed' WHERE id=?").run(agent.id);
  engine.db
    .prepare(
      "INSERT INTO events(id,chat_id,kind,sender,source_id,payload,created_at) VALUES('waiting',?,'agent_reply','agent',?,?,?)",
    )
    .run(
      chat.id,
      agent.id,
      JSON.stringify({ status: "unreported", content: "no outcome line", title: "Archive me" }),
      new Date().toISOString(),
    );
  assert.deepEqual(
    engine.getChat(chat.id).inbox.items.map((i) => i.kind),
    ["unverified"],
  );
  engine.archiveAgent(agent.id);
  assert.deepEqual(engine.getChat(chat.id).inbox.items, []);
  assert.deepEqual(engine.listChatSummaries().find((c) => c.id === chat.id).inbox.items, []);
  assert.equal(
    engine.db.prepare("SELECT delivered_at AS at FROM events WHERE id='waiting'").get().at,
    null,
    "it still waits to be delivered",
  );
  engine.db
    .prepare("UPDATE events SET cancelled_at=? WHERE id='waiting'")
    .run(new Date().toISOString());

  // Deleting the chat removes its archived agent with it.
  engine.archiveAgent(agent.id);
  await engine.deleteChat(chat.id);
  assert.equal(engine.db.prepare("SELECT count(*) AS n FROM chats WHERE id=?").get(agent.id).n, 0);
});

test("the agent list says what each agent ran on and sums the tokens its replies recorded, without the account", async (t) => {
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools, onRound }) {
        if (isAgent(messages)) {
          for (const [n, usage] of [
            { inputTokens: 1000, outputTokens: 20, cachedTokens: 600 },
            { inputTokens: 1500, outputTokens: 30, cachedTokens: 900 },
          ].entries())
            onRound({ n, usage, requestChars: 1, toolCalls: 0, retries: 0, ms: 1 });
          return "done\nEvidence: ok\nOutcome: completed";
        }
        if (last(messages) !== "go") return "thanks";
        await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "count" });
        return "started";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  const [agent] = agentsOf(engine, chat.id);
  assert.deepEqual(
    [agent.provider, agent.model, agent.tokensIn, agent.tokensOut, agent.cached],
    ["test", "model", 2500, 50, 1500],
  );
  assert.ok(["high", "low"].includes(agent.effort));
  assert.doesNotMatch(JSON.stringify(agent), /account A/);
});

test("an agent that fails still shows what its requests used", async (t) => {
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools, onRound }) {
        if (isAgent(messages)) {
          onRound({
            n: 0,
            usage: { inputTokens: 700, outputTokens: 9 },
            requestChars: 1,
            toolCalls: 0,
            retries: 0,
            ms: 1,
          });
          throw Error("the provider is down");
        }
        if (last(messages) !== "go") return "thanks";
        await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "count" });
        return "started";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  const [agent] = agentsOf(engine, chat.id);
  assert.equal(agent.outcome, "failed");
  const rounds = engine.listRounds(agent.id);
  assert.equal(agent.tokensIn, 700 * rounds.length);
  assert.equal(agent.tokensOut, 9 * rounds.length);
  assert.ok(rounds.length >= 1);
});

test("a message from an agent says to the app who sent it, whether it is a report and how it ended, and the model reads the same", async (t) => {
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) {
          await call(tools, "agent_message", "m", { to: "parent", text: "halfway there" });
          return "stuck\nEvidence: ok\nOutcome: blocked";
        }
        if (last(messages) !== "go") return "thanks";
        await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "look" });
        return "started";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  const [agent] = agentsOf(engine, chat.id);
  const sent = engine.getChat(chat.id).messages.filter((m) => m.sender === "agent");
  assert.deepEqual(
    sent.map((m) => [m.agentNote, m.content.split("\n")[0]]),
    [
      [{ agentId: agent.id, title: "look", kind: "message" }, "halfway there"],
      [
        { agentId: agent.id, title: "look", kind: "report", status: "blocked", evidence: "ok" },
        "stuck",
      ],
    ],
  );
  assert.ok(sent.every((m) => m.eventLabel.includes("not from the user")));
  assert.ok(engine.getChat(chat.id).messages.every((m) => m.sender === "agent" || !m.agentNote));
});

test("the user writes to an agent in words: it answers, and its starter is told what was asked", async (t) => {
  const seen = [];
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools }) {
        seen.push(messages);
        if (isAgent(messages))
          return last(messages).startsWith("Is it")
            ? "No, only the new router."
            : "found it\nEvidence: ok\nOutcome: completed";
        if (last(messages) !== "go") return "noted";
        await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "look" });
        return "started";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  const [agent] = agentsOf(engine, chat.id);
  assert.equal(agent.outcome, "completed");

  await engine.send(agent.id, "Is it live too?", route.id);
  await engine.whenIdle();
  const mine = engine.getChat(agent.id).messages.slice(-2);
  assert.deepEqual(
    mine.map((m) => [m.role, m.content]),
    [
      ["user", "Is it live too?"],
      ["assistant", "No, only the new router."],
    ],
  );
  const reports = engine.getChat(chat.id).messages.filter((m) => m.sender === "agent");
  assert.equal(reports.length, 2);
  assert.match(
    reports[1].eventLabel,
    /^The user wrote to this agent directly:\n> Is it live too\?\n/,
  );
  assert.match(reports[1].eventLabel, /answered them \(this report is not from the user\)/);
  assert.equal(reports[1].content, "No, only the new router.");
  assert.equal(reports[1].agentNote.status, "completed", "its card keeps the state of its work");
  assert.doesNotMatch(reports[0].eventLabel, /wrote to this agent/);
  assert.equal(agentsOf(engine, chat.id)[0].outcome, "completed", "a chat about the work keeps it");

  engine.setPreferredRoute(agent.id, "automatic");
  engine.setPreferredEffort(agent.id, "high");
  await assert.rejects(
    engine.send(agent.id, "see this", route.id, { attachmentIds: ["x"] }),
    /text only/,
  );
  await assert.rejects(engine.setChatWorkspace(agent.id, null), /read-only/);
  assert.throws(() => engine.renameChat(agent.id, "mine"), /read-only/);
  engine.archiveAgent(agent.id);
  await assert.rejects(engine.send(agent.id, "hello", route.id), /archived/);
});

test("Stop takes back what the agent had not taken, and the starter still hears what it was told", async (t) => {
  let agentTurns = 0;
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools, signal }) {
        if (isAgent(messages)) {
          agentTurns++;
          if (agentTurns === 2) await hang(signal);
          return "found it\nEvidence: ok\nOutcome: completed";
        }
        if (last(messages) !== "go") return "noted";
        await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "look" });
        return "started";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await engine.whenIdle();
  const [agent] = agentsOf(engine, chat.id);
  const running = engine.send(agent.id, "Use branch X instead", route.id).catch(() => {});
  await until(() => agentTurns === 2);
  assert.equal((await engine.send(agent.id, "and the docs", route.id)).queued, true);
  await engine.stopAgent(agent.id);
  await running;
  await engine.whenIdle();
  assert.equal(agentTurns, 2, "nothing started it again");
  assert.equal(engine.getChat(agent.id).draft, "and the docs");
  engine.saveDraft(agent.id, "");
  assert.equal(engine.getChat(agent.id).draft, "", "the box took it");
  const report = engine.getChat(chat.id).messages.findLast((m) => m.sender === "agent");
  assert.match(
    report.eventLabel,
    /^The user wrote to this agent directly:\n> Use branch X instead\n/,
  );
  assert.match(report.eventLabel, /was stopped by the user/);
});

test("work that never stated an outcome stays unverified, however it was talked to", async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let agentTurns = 0;
  const { open } = fixture(t, {
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) {
          if (++agentTurns === 1) await held;
          return "looked";
        }
        if (last(messages) !== "go") return "noted";
        await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "look" });
        return "started";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await until(() => agentTurns === 1);
  const [agent] = agentsOf(engine, chat.id);
  await engine.send(agent.id, "also check Y", route.id);
  release();
  await engine.whenIdle();
  const report = engine.getChat(chat.id).messages.findLast((m) => m.sender === "agent");
  assert.equal(report.agentNote.status, "unreported");
  assert.match(report.eventLabel, /Treat its work as unverified/);
});

test("an agent can be started on a model only a pick may start (Claude Code), named or inherited, and its turn says it was picked; Automatic never runs one", async (t) => {
  const pickOnly = {
    id: "pick",
    provider: "claude",
    account: "Claude Code",
    model: "claude-opus-5-5",
    chatPickOnly: true,
    efforts: ["low", "high"],
  };
  const ran = [];
  let named = true;
  const { open } = fixture(t, {
    routes: [route, pickOnly],
    transport: {
      async run({ messages, tools, route: r, chatPick }) {
        if (isAgent(messages)) {
          ran.push({ id: r.id, chatPick: chatPick === true });
          return "Done.\nEvidence: ok\nOutcome: completed";
        }
        if (last(messages) === "go")
          await call(tools, "agent_start", "s", {
            acceptance: "It is done.",
            brief: "Review",
            ...(named ? { model: "claude:claude-opus-5-5" } : {}),
          });
        return "ok";
      },
    },
  });
  const engine = open();
  // Named by the chat that starts it.
  const chat = engine.createChat();
  await engine.send(chat.id, "go", "one");
  await engine.whenIdle();
  assert.deepEqual(ran, [{ id: "pick", chatPick: true }]);
  // Unnamed, it inherits a starter that runs on the pick.
  named = false;
  const onPick = engine.createChat();
  engine.setPreferredRoute(onPick.id, "pick");
  await engine.send(onPick.id, "go", "pick");
  await engine.whenIdle();
  assert.deepEqual(ran.at(-1), { id: "pick", chatPick: true });
  // Unnamed from a chat on Automatic, it runs on Automatic, which never picks it.
  const auto = engine.createChat();
  await engine.send(auto.id, "go", "automatic");
  await engine.whenIdle();
  assert.deepEqual(ran.at(-1), { id: "one", chatPick: false });
  // Side work (learning, the loop check) still never starts it.
  assert.ok((await engine.allRoutes()).every((r) => r.id !== "pick"));
  assert.ok((await engine.agentRoutes()).some((r) => r.id === "pick"));
});

test("an agent started on a model whose source is a plugin ID saves the short address, not the account's", async (t) => {
  const long = { id: "vendor/model:hash:large", provider: "vendor/model", model: "large" };
  const { open } = fixture(t, {
    routes: [route, long],
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) return "Done.\nEvidence: ok\nOutcome: completed";
        if (last(messages) === "go")
          await call(tools, "agent_start", "s", {
            acceptance: "It is done.",
            brief: "Review",
            model: "vendor/model:large",
          });
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go", "one");
  await engine.whenIdle();
  const [agent] = agentsOf(engine, chat.id);
  assert.equal(engine.getChat(agent.id).preferredRoute, "vendor/model:large");
});

test("an agent that takes its starter's account-tied pick saves the short address, and asks for a pick again once it is marked", async (t) => {
  const long = { id: "vendor/model:hash:large", provider: "vendor/model", model: "large" };
  const { open } = fixture(t, {
    routes: [route, long],
    restrictBackgroundPlanUsage: true,
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) return "Done.\nEvidence: ok\nOutcome: completed";
        if (last(messages) === "go")
          await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "Review" });
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  engine.setPreferredRoute(chat.id, long.id);
  await engine.send(chat.id, "go", long.id);
  await engine.whenIdle();
  const [agent] = agentsOf(engine, chat.id);
  assert.equal(engine.getChat(agent.id).preferredRoute, "vendor/model:large");
  const events = [];
  engine.on("change", (event) => event.type === "preferredRoute" && events.push(event.chatId));
  engine.markPicksAgain(["vendor/model"])();
  assert.ok(events.includes(agent.id), "an open agent pane is told");
  await assert.rejects(
    engine.send(agent.id, "also this", "vendor/model:large"),
    /Choose a model again\./,
  );
  engine.setPreferredRoute(agent.id, "test:fixture");
});

test("an agent takes its starter's model without looking models up again", async (t) => {
  // Billed to a key, so it is not among the models an agent may be started on by name.
  const long = {
    id: "vendor/model:hash:large",
    provider: "vendor/model",
    model: "large",
    billing: "key",
  };
  let lookups = 0;
  let during = false;
  let engine;
  let chat;
  const { open } = fixture(t, {
    routes: async () => {
      // Once it is started, the agent looks for its own model.
      if (during && !agentsOf(engine, chat.id).length) lookups++;
      return [route, long];
    },
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) return "Done.\nEvidence: ok\nOutcome: completed";
        if (last(messages) === "go") {
          during = true;
          await call(tools, "agent_start", "s", { acceptance: "It is done.", brief: "Review" });
          during = false;
        }
        return "ok";
      },
    },
  });
  engine = open();
  chat = engine.createChat();
  engine.setPreferredRoute(chat.id, long.id);
  await engine.send(chat.id, "go", long.id);
  await engine.whenIdle();
  const [agent] = agentsOf(engine, chat.id);
  assert.equal(engine.getChat(agent.id).preferredRoute, "vendor/model:large");
  assert.equal(lookups, 0);
});

for (const pickedMeanwhile of [false, true])
  test(`a running reply starts no agent on a model whose plugin was replaced${pickedMeanwhile ? ", also after another model was picked" : ""}`, async (t) => {
    const long = { id: "vendor/model:hash:large", provider: "vendor/model", model: "large" };
    let started;
    let engine;
    let chat;
    const { open } = fixture(t, {
      routes: [route, long],
      transport: {
        async run({ messages, tools }) {
          if (last(messages) !== "go") return "ok";
          engine.markPicksAgain(["vendor/model"])();
          if (pickedMeanwhile) engine.setPreferredRoute(chat.id, "test:model");
          started = await call(tools, "agent_start", "s", {
            acceptance: "It is done.",
            brief: "Review",
          });
          return "ok";
        },
      },
    });
    engine = open();
    chat = engine.createChat();
    engine.setPreferredRoute(chat.id, "vendor/model:large");
    await engine.send(chat.id, "go", "vendor/model:large");
    await engine.whenIdle();
    assert.equal(started.isError, true);
    assert.match(started.content, /Choose a model again\./);
    assert.deepEqual(agentsOf(engine, chat.id), []);
  });

test("a failed agent's report never suggests a model only a pick may start", async (t) => {
  const pickOnly = {
    id: "pick",
    provider: "claude",
    account: "Claude Code",
    model: "claude-opus-5-5",
    chatPickOnly: true,
  };
  // The suggestions are models the user chose to show (model-catalog.ts PICKED_MODELS).
  const sol = { id: "sol", provider: "codex", account: "a", model: "gpt-6.2-sol" };
  const luna = { id: "luna", provider: "codex", account: "a", model: "gpt-6-luna" };
  const { open } = fixture(t, {
    routes: [sol, luna, pickOnly],
    transport: {
      async run({ messages, tools }) {
        if (isAgent(messages)) throw Object.assign(new Error("refused"), { code: "REFUSED" });
        if (last(messages) === "go")
          await call(tools, "agent_start", "s", {
            acceptance: "It is done.",
            brief: "Work",
            model: "codex:gpt-6.2-sol",
          });
        return "ok";
      },
    },
  });
  const engine = open();
  const chat = engine.createChat();
  await engine.send(chat.id, "go", "automatic");
  await engine.whenIdle();
  const report = engine
    .getChat(chat.id)
    .messages.find((m) => m.sender === "agent" && /agent_start/.test(m.content ?? ""));
  assert.ok(report, "the report suggests a restart");
  assert.match(report.content, /codex:gpt-6-luna/);
  assert.doesNotMatch(report.content, /claude:/);
});
