import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";

const route = {
  id: "one",
  provider: "test",
  account: "account A",
  model: "model",
  efforts: ["high", "low"],
  effortModels: { high: "model-high", low: "model-low" },
};
const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });
const isAgent = (messages) =>
  messages.some((m) => m.role === "system" && m.content.startsWith("You are an agent:"));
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

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "jai-spawn-"));
  const dbPath = join(dir, "db.sqlite");
  const tools = createMacTools({ workspaceRoot: dir, alternatives: {}, selection: {} });
  const engines = [];
  const open = (transport, routes = [route]) => {
    const engine = new FixtureChatEngine({
      dbPath,
      routes,
      toolRegistry: tools,
      transport: { run: transport },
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
  return { open };
}
const wakeEvent = {
  kind: "agent_message",
  sender: "agent",
  sourceId: null,
  payload: { title: "Earlier", agentId: "earlier", content: "go" },
};
// Only the wake event and the typed requests ask for an agent; the agents' own replies that come back must not start more.
const asks = (messages) =>
  messages
    .slice(messages.findLastIndex((m) => m.role === "assistant") + 1)
    .some((m) => /\ngo(\n|$)|^(one|two|a new request)$/.test(m.content));
const agentsOf = (engine, chatId) =>
  engine.db
    .prepare(
      "SELECT id,brief,work_state AS state FROM chats WHERE parent_chat_id=? AND role='agent' ORDER BY rowid",
    )
    .all(chatId);
const kickoffs = (engine) =>
  engine.db.prepare("SELECT count(*) AS n FROM events WHERE kind='agent_kickoff'").get().n;
const start = (tools, id, brief) =>
  call(tools, "agent_start", id, { brief, acceptance: "It is done." });

test("a wake turn redelivered after its agent_start committed finds the same agent, even with a differently worded brief", async (t) => {
  const { open } = fixture(t);
  let first;
  const results = [];
  const run = async ({ messages, tools, signal }) => {
    if (isAgent(messages)) return "Outcome: blocked";
    if (!asks(messages)) return "ok";
    if (!first) {
      first = true;
      const r = await start(tools, "s1", "Compare the stores");
      results.push(r);
      return hang(signal);
    }
    const r = await start(tools, "s1", "Look at both stores and compare them");
    results.push(r);
    return "ok";
  };
  const one = open(run);
  const chat = one.createChat();
  one.queueEvent(chat.id, wakeEvent);
  await until(() => agentsOf(one, chat.id).length === 1);
  one.interruptRuns();
  await one.whenIdle();
  one.close();

  const two = open(run);
  two.recover();
  await two.whenIdle();
  const agents = agentsOf(two, chat.id);
  assert.equal(agents.length, 1);
  assert.equal(kickoffs(two), 1);
  assert.equal(results.length, 2);
  assert.equal(results[1].isError, false);
  assert.equal(JSON.parse(results[1].content).agentId, JSON.parse(results[0].content).agentId);
  assert.match(JSON.parse(results[1].content).note, /already started/i);
  const receipts = two.listToolCalls(chat.id).filter((c) => c.name === "agent_start");
  assert.deepEqual(
    receipts.map((c) => c.status),
    ["complete", "complete"],
  );
});

test("a redelivered start reports the model its agent was started on, even when the regenerated call names another", async (t) => {
  const { open } = fixture(t);
  const claude = { id: "claude-route", provider: "claude", account: "account A", model: "model" };
  let first;
  const results = [];
  const named = (tools, model) =>
    call(tools, "agent_start", "s1", {
      brief: "Compare the stores",
      acceptance: "It is done.",
      model,
    });
  const run = async ({ messages, tools, signal }) => {
    if (isAgent(messages)) return "Outcome: blocked";
    if (!asks(messages)) return "ok";
    if (!first) {
      first = true;
      results.push(await named(tools, "claude:model"));
      return hang(signal);
    }
    results.push(await named(tools, "claude:other"));
    return "ok";
  };
  const one = open(run, [route, claude]);
  const chat = one.createChat();
  one.queueEvent(chat.id, wakeEvent);
  await until(() => agentsOf(one, chat.id).length === 1);
  one.interruptRuns();
  await one.whenIdle();
  one.close();
  const two = open(run, [route, claude]);
  two.recover();
  await two.whenIdle();
  assert.equal(agentsOf(two, chat.id).length, 1);
  assert.equal(results.length, 2);
  assert.equal(JSON.parse(results[0].content).route, "claude:model");
  assert.match(JSON.parse(results[1].content).note, /already started/i);
  assert.equal(JSON.parse(results[1].content).route, "claude:model");
});

test("the redelivered start is not blocked by the running-agent limit it already counts in", async (t) => {
  const { open } = fixture(t);
  let runs = 0;
  const run = async ({ messages, tools, signal }) => {
    if (isAgent(messages)) return hang(signal);
    if (!asks(messages)) return "ok";
    runs++;
    const out = [];
    for (const n of [1, 2, 3]) out.push(await start(tools, `s${n}`, `goal ${n}`));
    if (runs === 1) {
      await new Promise((r) => setTimeout(r, 30));
      return hang(signal);
    }
    assert.ok(
      out.every((r) => !r.isError),
      JSON.stringify(out),
    );
    return "ok";
  };
  const one = open(run);
  const chat = one.createChat();
  one.queueEvent(chat.id, wakeEvent);
  await until(() => agentsOf(one, chat.id).length === 3);
  one.interruptRuns();
  await one.whenIdle();
  one.close();
  const two = open(run);
  two.recover();
  await until(() => runs === 2);
  await two.whenIdle();
  assert.equal(agentsOf(two, chat.id).length, 3);
});

test("an agent whose turn had begun and was finished as interrupted is reported as not running, so the starter uses agent_message", async (t) => {
  const { open } = fixture(t);
  let runs = 0,
    seen;
  const run = async ({ messages, tools, signal }) => {
    if (isAgent(messages)) return hang(signal);
    if (!asks(messages)) return "ok";
    runs++;
    if (runs === 1) {
      await start(tools, "s1", "Compare");
      return hang(signal);
    }
    seen = await start(tools, "s1", "Compare");
    return "ok";
  };
  const one = open(run);
  const chat = one.createChat();
  one.queueEvent(chat.id, wakeEvent);
  await until(() => agentsOf(one, chat.id).length === 1);
  await until(() => agentsOf(one, chat.id)[0].state === "working" && one.runs.size === 2);
  one.interruptRuns();
  await one.whenIdle();
  one.close();
  const two = open(run);
  two.recover();
  await until(() => seen);
  await two.whenIdle();
  assert.equal(agentsOf(two, chat.id).length, 1);
  assert.equal(JSON.parse(seen.content).state, "idle");
  assert.match(JSON.parse(seen.content).note, /agent_message/);
});

test("a failure inside the start transaction rolls back every row, and the retry starts exactly one agent", async (t) => {
  const { open } = fixture(t);
  let fail = true;
  const run = async ({ messages, tools }) => {
    if (isAgent(messages)) return "Outcome: blocked";
    if (!asks(messages)) return "ok";
    return JSON.stringify(await start(tools, "s1", "Compare"));
  };
  const engine = open(run);
  const chat = engine.createChat();
  const original = engine.insertEvent.bind(engine);
  engine.insertEvent = (id, event) => {
    if (fail && event.kind === "agent_kickoff") {
      fail = false;
      throw new Error("disk full");
    }
    return original(id, event);
  };
  engine.queueEvent(chat.id, wakeEvent);
  await engine.whenIdle();
  assert.equal(agentsOf(engine, chat.id).length, 0);
  assert.equal(kickoffs(engine), 0);
  assert.deepEqual(
    engine
      .listToolCalls(chat.id)
      .filter((c) => c.name === "agent_start")
      .map((c) => c.status),
    ["error"],
  );
  engine.queueEvent(chat.id, wakeEvent);
  await engine.whenIdle();
  assert.equal(agentsOf(engine, chat.id).length, 1);
});

test("crash before the start commits: no row exists, the receipt is interrupted, and the redelivered turn starts exactly one", async (t) => {
  const { open } = fixture(t);
  let gated = false,
    release;
  // A named model makes the start wait for the route lookup, so the engine can stop while nothing has been written.
  const routes = () =>
    gated
      ? new Promise((r) => {
          release = () => r([route]);
        })
      : Promise.resolve([route]);
  let runs = 0;
  const run = async ({ messages, tools, signal }) => {
    if (isAgent(messages)) return "Outcome: blocked";
    if (!asks(messages)) return "ok";
    runs++;
    if (runs === 1) {
      gated = true;
      call(tools, "agent_start", "s1", {
        brief: "Compare",
        acceptance: "x",
        model: "test:model",
      }).catch(() => {});
      return hang(signal);
    }
    return JSON.stringify(
      await call(tools, "agent_start", "s1", {
        brief: "Compare",
        acceptance: "x",
        model: "test:model",
      }),
    );
  };
  const one = open(run, routes);
  const chat = one.createChat();
  one.queueEvent(chat.id, wakeEvent);
  await until(() => release);
  assert.equal(agentsOf(one, chat.id).length, 0);
  one.interruptRuns();
  gated = false;
  release();
  await one.whenIdle();
  assert.equal(agentsOf(one, chat.id).length, 0);
  assert.deepEqual(
    one
      .listToolCalls(chat.id)
      .filter((c) => c.name === "agent_start")
      .map((c) => c.status),
    ["interrupted"],
  );
  one.close();
  const two = open(run, routes);
  two.recover();
  await two.whenIdle();
  assert.equal(agentsOf(two, chat.id).length, 1);
  assert.equal(kickoffs(two), 1);
});

test("the same brief in two different requests starts two agents", async (t) => {
  const { open } = fixture(t);
  const run = async ({ messages, tools }) =>
    isAgent(messages)
      ? "Outcome: blocked"
      : !asks(messages)
        ? "ok"
        : JSON.stringify(await start(tools, "s1", "Compare"));
  const engine = open(run);
  const chat = engine.createChat();
  await engine.send(chat.id, "one", route.id);
  await engine.send(chat.id, "two", route.id);
  await engine.whenIdle();
  assert.equal(agentsOf(engine, chat.id).length, 2);
});

// The agents of these tests never finish, so the failed turn's batch stays claimed and the next turn reuses it.
for (const [name, next] of [
  ["the next typed request", (engine) => engine.send(engine.chatId, "a new request", route.id)],
  ["the next wake turn", (engine) => engine.queueEvent(engine.chatId, wakeEvent)],
]) {
  test(`a wake turn that started an agent and then failed does not capture the agent_start of ${name}`, async (t) => {
    const { open } = fixture(t);
    let runs = 0,
      second;
    const run = async ({ messages, tools, signal }) => {
      if (isAgent(messages)) return hang(signal);
      if (!asks(messages)) return "ok";
      runs++;
      if (runs === 1) {
        await start(tools, "s1", "First goal");
        throw new Error("model failed");
      }
      second = await start(tools, "s1", "New request goal");
      return "ok";
    };
    const engine = open(run);
    const chat = engine.createChat();
    engine.chatId = chat.id;
    engine.queueEvent(chat.id, wakeEvent);
    await until(() => runs === 1 && !engine.runs.has(chat.id));
    assert.equal(
      engine.db
        .prepare(
          "SELECT count(*) AS n FROM events WHERE chat_id=? AND claimed_at IS NOT NULL AND delivered_at IS NULL",
        )
        .get(chat.id).n,
      1,
    );
    const pending = next(engine);
    await until(() => second);
    assert.equal(second.isError, false);
    assert.doesNotMatch(second.content, /already started/i);
    assert.deepEqual(
      agentsOf(engine, chat.id).map((a) => a.brief.split("\n")[0]),
      ["First goal", "New request goal"],
    );
    engine.interruptRuns();
    await engine.whenIdle();
    await Promise.resolve(pending).catch(() => {});
  });
}

test("a failed start transaction does not leave a gap that a later typed request collides with", async (t) => {
  const { open } = fixture(t);
  let runs = 0,
    fail = true;
  const run = async ({ messages, tools }) => {
    if (isAgent(messages)) return "Outcome: blocked";
    if (!asks(messages)) return "ok";
    runs++;
    const first = await start(tools, "s1", "Alpha");
    const second = await start(tools, "s2", "Beta");
    if (runs === 1) throw new Error(`model failed after ${first.isError}/${second.isError}`);
    return JSON.stringify([first, second].map((r) => r.isError));
  };
  const engine = open(run);
  const chat = engine.createChat();
  const original = engine.insertEvent.bind(engine);
  engine.insertEvent = (id, event) => {
    if (fail && event.kind === "agent_kickoff") {
      fail = false;
      throw new Error("disk full");
    }
    return original(id, event);
  };
  engine.queueEvent(chat.id, wakeEvent);
  await engine.whenIdle();
  await engine.send(chat.id, "a new request", route.id);
  await engine.whenIdle();
  const calls = engine.listToolCalls(chat.id).filter((c) => c.name === "agent_start");
  assert.ok(
    calls.every((c) => !/UNIQUE|constraint/i.test(c.result ?? "")),
    JSON.stringify(calls.map((c) => c.result)),
  );
  assert.ok(agentsOf(engine, chat.id).some((a) => a.brief.startsWith("Alpha")));
});
