import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";

// retryAfterFailure: a turn that a temporary failure ended (a model service still failing, a dropped connection, a route that stopped
// responding) is tried again by itself, twice at most, with a note that asks the model to check state before repeating a change. Other
// errors still wait for the user. With it on, agents and scheduled runs that a limit or a temporary failure stopped resume too: an agent
// stays at work (its starter is not told it failed) and a scheduled run stays running. The sweep is called by hand here.

const route = { id: "one", provider: "test", account: "a", model: "model" };
const quota = () => Object.assign(new Error("Usage limit reached."), { code: "QUOTA_EXHAUSTED" });
const dropped = () =>
  Object.assign(new Error("The model service sent nothing for 120 seconds."), { transient: true });
const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });
const isAgent = (messages) =>
  messages.some(
    (m) =>
      m.role === "system" &&
      typeof m.content === "string" &&
      m.content.startsWith("You are an agent:"),
  );
const text = (messages) =>
  messages
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n");
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async (engine) => {
  for (let i = 0; i < 4; i++) {
    await engine.whenIdle();
    await pause(20);
  }
};
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw Error("timeout");
    await pause(5);
  }
};

/**
 * An engine with retryAfterFailure and resumeAfterLimit on (unless said). `chat(request, n)` answers the chat's requests and
 * `agent(request, k)` an agent's; throw dropped() or quota() to fail a turn. `free()` says whether a route is free for the sweep.
 */
function fixture(
  t,
  { chat = async () => "ok", agent = async () => "Done.\nEvidence: ok\nOutcome: completed" },
  { retry = true, resume = true, limits = {}, free = () => true, clock } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "jai-retry-"));
  const tools = createMacTools({ workspaceRoot: dir, alternatives: {}, selection: {} });
  const requests = [],
    agentRequests = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: () => (free() ? [route] : [{ ...route, exhausted: true }]),
    toolRegistry: tools,
    retriever: null,
    retryAfterFailure: retry,
    resumeAfterLimit: resume,
    ...(clock ? { scheduleClock: clock } : {}),
    limits: {
      resumeSweepMs: 3_600_000,
      resumeBackoffMs: [0, 0, 0],
      resumeGraceMs: 0,
      retryBackoffMs: [0, 0],
      ...limits,
    },
    transport: {
      isQuotaError: (error) => error?.code === "QUOTA_EXHAUSTED",
      async run(request) {
        if (request.purpose) return '{"loop": false, "confidence": 0}';
        if (isAgent(request.messages)) {
          agentRequests.push(request.messages);
          return agent(request, agentRequests.length - 1);
        }
        requests.push(request.messages);
        return chat(request, requests.length - 1);
      },
    },
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    if (!engine.closed) engine.close();
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, requests, agentRequests };
}
/** A turn that runs a command and then fails, so no in-turn retry takes it. */
const workThen =
  (error) =>
  async ({ tools }) => {
    await call(tools, "bash", "b1", { command: "echo wrote-the-file" });
    throw error();
  };
const failedReplies = (engine, chatId) =>
  engine.getChat(chatId).messages.filter((m) => m.role === "assistant" && m.status === "error");
const start = async (engine, words = "write the file and commit") => {
  const chat = engine.createChat();
  await engine.send(chat.id, words, route.id).catch(() => {});
  await settle(engine);
  return chat;
};

test("a turn a temporary failure ended is tried again by itself, with a note to check state first", async (t) => {
  const { engine, requests } = fixture(t, {
    chat: (request, n) => (n === 0 ? workThen(dropped)(request) : "Committed. Done."),
  });
  const chat = await start(engine);
  const [stopped] = failedReplies(engine, chat.id);
  assert.equal(stopped.metrics.resume.kind, "failure");
  assert.equal(stopped.metrics.resume.n, 1);
  assert.match(stopped.error, /JAI tries again at about .+ \(try 1 of 2\)\./);
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 2);
  const sent = text(requests[1]);
  assert.match(sent, /Trying again after an error \(not from the user\)/);
  assert.match(sent, /stopped on an error that looked temporary/);
  assert.match(sent, /check the current state before you repeat anything/);
  // The stopped turn's calls come with it.
  assert.match(sent, /wrote-the-file/);
  const last = engine.getChat(chat.id).messages.at(-1);
  assert.equal(last.status, "complete");
  assert.equal(engine.getChat(chat.id).queuePaused ?? null, null);
});

test("two tries at most: a third failure waits for the user", async (t) => {
  const { engine, requests } = fixture(t, { chat: workThen(dropped) });
  const chat = await start(engine);
  for (let i = 0; i < 4; i++) {
    await engine.resumeSweep();
    await settle(engine);
  }
  assert.equal(requests.length, 3, "the first turn and two tries");
  const replies = failedReplies(engine, chat.id);
  assert.equal(replies.length, 3);
  assert.deepEqual(
    replies.map((m) => m.metrics.resume?.n ?? null),
    [1, 2, null],
  );
});

test("an error that is not temporary is not tried again", async (t) => {
  const { engine, requests } = fixture(t, {
    chat: workThen(() => Object.assign(new Error("Bad request."), { status: 400 })),
  });
  const chat = await start(engine);
  assert.equal(failedReplies(engine, chat.id)[0].metrics?.resume, undefined);
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 1);
});

test("off: a temporary failure waits for the user as before", async (t) => {
  const { engine, requests } = fixture(t, { chat: workThen(dropped) }, { retry: false });
  const chat = await start(engine);
  const [stopped] = failedReplies(engine, chat.id);
  assert.equal(stopped.metrics?.resume, undefined);
  assert.doesNotMatch(stopped.error, /tries again/);
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 1);
});

test("after a limit, a typed turn that fails for a moment is tried again", async (t) => {
  // What is typed after a limit goes at once (Nick, 11 December 2026); when its turn fails for a moment, the limit's pause is still
  // stored, and the try must not be held by it.
  let free = false;
  const plan = [workThen(quota), workThen(dropped), async () => "ok"];
  const { engine, requests } = fixture(
    t,
    { chat: (request, n) => plan[Math.min(n, 2)](request) },
    { free: () => free },
  );
  const chat = await start(engine, "Start");
  assert.equal(engine.getChat(chat.id).queuePaused, "limited");
  await engine.send(chat.id, "continue", route.id).catch(() => {});
  await settle(engine);
  free = true;
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 3, "the typed turn's failure was tried again");
  assert.equal(engine.getChat(chat.id).messages.at(-1).status, "complete");
});

test("a message the user sends before the try takes its place", async (t) => {
  const { engine, requests } = fixture(t, {
    chat: (request, n) => (n === 0 ? workThen(dropped)(request) : "ok"),
  });
  const chat = await start(engine);
  await engine.send(chat.id, "never mind, stop there", route.id);
  await settle(engine);
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 2, "the user's turn only");
  assert.doesNotMatch(text(requests[1]), /Trying again after an error/);
});

/** Starts an agent from a chat; returns the chat and the agent's id. */
const withAgent = async (engine) => {
  const chat = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  await until(() => engine.listAgents(chat.id).length === 1);
  return { chat, agentId: engine.listAgents(chat.id)[0].id };
};
const starter = async (request) => {
  const last = request.messages.findLast((m) => m.role === "user")?.content ?? "";
  if (last === "go")
    return JSON.stringify(
      await call(request.tools, "agent_start", "s", {
        brief: "Compare the stores",
        acceptance: "Says which store is faster.",
      }),
    );
  return "noted";
};
const reports = (engine, chatId) =>
  engine
    .getChat(chatId)
    .messages.filter((m) => m.role === "user" && m.sender === "agent")
    .map((m) => m.content);

test("an agent a limit stopped stays at work and resumes; its starter hears only the finished report", async (t) => {
  const { engine, agentRequests } = fixture(t, {
    chat: starter,
    agent: (request, k) =>
      k === 0 ? workThen(quota)(request) : "Store B.\nEvidence: ran it\nOutcome: completed",
  });
  const { chat, agentId } = await withAgent(engine);
  await settle(engine);
  assert.equal(engine.getChat(agentId).workState, "working");
  assert.deepEqual(reports(engine, chat.id), [], "no failure reported");
  const [stopped] = failedReplies(engine, agentId);
  assert.equal(stopped.metrics.resume.kind, "limit");
  // Nothing the stopped turn was given is left claimed: a restart would otherwise call it cut off.
  assert.equal(
    engine.db
      .prepare(
        "SELECT count(*) AS n FROM events WHERE chat_id=? AND claimed_at IS NOT NULL AND delivered_at IS NULL AND cancelled_at IS NULL",
      )
      .get(agentId).n,
    0,
  );
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(agentRequests.length, 2);
  assert.match(text(agentRequests[1]), /Resuming after the usage limit \(not from the user\)/);
  assert.equal(engine.getChat(agentId).workState, "ready");
  assert.equal(engine.getChat(agentId).outcome, "completed");
});

test("an agent that waits too long for a free route reports it failed; a stopped agent is not resumed", async (t) => {
  let free = true;
  let failNext = false;
  const { engine, agentRequests } = fixture(
    t,
    {
      chat: starter,
      agent: (request, k) => {
        if (k === 0 || failNext) {
          failNext = false;
          return workThen(dropped)(request);
        }
        return "never";
      },
    },
    { free: () => free, limits: { resumeGiveUpMs: 150 } },
  );
  const { chat, agentId } = await withAgent(engine);
  await settle(engine);
  assert.equal(engine.getChat(agentId).workState, "working");
  free = false;
  await pause(200);
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(agentRequests.length, 1);
  assert.equal(engine.getChat(agentId).workState, "failed");
  assert.match(
    engine.db
      .prepare("SELECT payload FROM events WHERE chat_id=? AND kind='agent_reply'")
      .get(chat.id).payload,
    /No route came free; JAI stopped waiting\./,
  );
  // A stopped agent: its resume is not queued. Its first turn fails for a moment, so a resume is planned before the Stop.
  failNext = true;
  const second = await withAgent(engine);
  await settle(engine);
  assert.equal(failedReplies(engine, second.agentId)[0].metrics.resume.kind, "failure");
  assert.equal(engine.getChat(second.agentId).workState, "working");
  await engine.stopAgent(second.agentId);
  free = true;
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(agentRequests.length, 2, "the second agent's first turn only");
});

test("a scheduled run a temporary failure stopped stays running, says why, and finishes when the try succeeds", async (t) => {
  let now = new Date(2026, 11, 8, 8, 0);
  const { engine, requests } = fixture(
    t,
    { chat: (request, n) => (n === 0 ? workThen(dropped)(request) : "Here is your day.") },
    { clock: () => now },
  );
  const s = engine.schedules.create({
    name: "Morning brief",
    task: "Summarise my day.",
    trigger: { kind: "time", cron: "0 9 * * 1-5" },
  });
  now = new Date(2026, 11, 8, 9, 0, 20);
  engine.schedules.check();
  await until(() => requests.length === 1);
  await settle(engine);
  let [run] = engine.schedules.get(s.id).runs;
  assert.equal(run.state, "working");
  assert.match(run.reason, /JAI tries again at about/);
  await engine.resumeSweep();
  await settle(engine);
  [run] = engine.schedules.get(s.id).runs;
  assert.equal(run.state, "done");
  assert.equal(run.reason, null);
});

test("a scheduled run that waits too long for a free route fails, so later runs are not missed", async (t) => {
  let now = new Date(2026, 11, 8, 8, 0);
  let free = true;
  const { engine, requests } = fixture(
    t,
    { chat: workThen(quota) },
    { clock: () => now, free: () => free, limits: { resumeGiveUpMs: 150 } },
  );
  const s = engine.schedules.create({
    name: "Morning brief",
    task: "Summarise my day.",
    trigger: { kind: "time", cron: "0 9 * * 1-5" },
  });
  now = new Date(2026, 11, 8, 9, 0, 20);
  engine.schedules.check();
  await until(() => requests.length === 1);
  await settle(engine);
  assert.equal(engine.schedules.get(s.id).runs[0].state, "working");
  free = false;
  await pause(200);
  await engine.resumeSweep();
  await settle(engine);
  const [run] = engine.schedules.get(s.id).runs;
  assert.equal(run.state, "failed");
  assert.match(run.reason, /No route came free; JAI stopped waiting\./);
});

test("an open question holds a planned resume, of a limit or a failure", async (t) => {
  for (const [error, options] of [
    [quota, { retry: false }],
    [dropped, {}],
  ]) {
    const { engine, requests } = fixture(t, { chat: workThen(error) }, options);
    const chat = await start(engine);
    engine.db
      .prepare(
        "INSERT INTO decisions(id,chat_id,question,options,recommended,state,created_at) VALUES('d1',?,'Which one?','[\"a\",\"b\"]',0,'open',?)",
      )
      .run(chat.id, new Date().toISOString());
    await engine.resumeSweep();
    await settle(engine);
    assert.equal(requests.length, 1, "nothing resumed while the question is open");
  }
});

test("a chain that alternates limits and temporary failures still ends", async (t) => {
  let n = 0;
  const { engine, requests } = fixture(t, {
    chat: (request) => workThen(n++ % 2 ? dropped : quota)(request),
  });
  await start(engine);
  for (let i = 0; i < 12; i++) {
    await engine.resumeSweep();
    await settle(engine);
  }
  assert.ok(requests.length <= 6, `chain ran ${requests.length} turns`);
});

test("an agent whose limit resets past the give-up time reports it failed at once", async (t) => {
  const { engine, agentRequests } = fixture(
    t,
    { chat: starter, agent: workThen(quota) },
    { limits: { resumeGiveUpMs: 1000 } },
  );
  engine.transport.cooldowns = () => [
    { routeId: route.id, resetAt: Date.now() + 2 * 86_400_000, estimated: false },
  ];
  const { chat, agentId } = await withAgent(engine);
  await settle(engine);
  assert.equal(agentRequests.length, 1);
  assert.equal(engine.getChat(agentId).workState, "failed");
  assert.equal(reports(engine, chat.id).length, 1);
});

test("Stop ends a scheduled run that waits to resume, and a restart keeps a resuming run open", async (t) => {
  let now = new Date(2026, 11, 8, 8, 0);
  const { engine, requests } = fixture(
    t,
    { chat: (request, n) => (n === 0 ? workThen(dropped)(request) : "Here is your day.") },
    { clock: () => now },
  );
  const s = engine.schedules.create({
    name: "Morning brief",
    task: "Summarise my day.",
    trigger: { kind: "time", cron: "0 9 * * 1-5" },
  });
  now = new Date(2026, 11, 8, 9, 0, 20);
  engine.schedules.check();
  await until(() => requests.length === 1);
  await settle(engine);
  let [run] = engine.schedules.get(s.id).runs;
  assert.equal(run.state, "working");
  assert.equal(engine.schedules.stopRun(run.id), true);
  [run] = engine.schedules.get(s.id).runs;
  assert.equal(run.state, "stopped");
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 1, "a stopped run is not resumed");
});

test("after a restart a scheduled run waiting to resume stays running and finishes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-retry-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = new Date(2026, 11, 8, 8, 0);
  let n = 0;
  const open = () =>
    new FixtureChatEngine({
      dbPath: join(dir, "db.sqlite"),
      routes: [route],
      retriever: null,
      retryAfterFailure: true,
      resumeAfterLimit: true,
      scheduleClock: () => now,
      limits: { resumeSweepMs: 3_600_000, retryBackoffMs: [0, 0] },
      transport: {
        async run(request) {
          if (request.purpose) return '{"loop": false, "confidence": 0}';
          if (n++ === 0) throw dropped();
          return "Here is your day.";
        },
      },
    });
  let engine = open();
  const s = engine.schedules.create({
    name: "Morning brief",
    task: "Summarise my day.",
    trigger: { kind: "time", cron: "0 9 * * 1-5" },
  });
  now = new Date(2026, 11, 8, 9, 0, 20);
  engine.schedules.check();
  await until(() => n === 1);
  await settle(engine);
  engine.close();
  engine = open();
  engine.recover();
  t.after(() => {
    if (!engine.closed) engine.close();
  });
  assert.equal(engine.schedules.get(s.id).runs[0].state, "working");
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(n, 2);
  assert.equal(engine.schedules.get(s.id).runs[0].state, "done");
});

test("a route that keeps its own conversation is not tried again after a failure", async (t) => {
  const { engine, requests } = fixture(t, { chat: workThen(dropped) });
  engine.routes = [{ ...route, managedSession: true }];
  const chat = await start(engine);
  assert.equal(failedReplies(engine, chat.id)[0].metrics?.resume, undefined);
  await engine.resumeSweep();
  await settle(engine);
  assert.equal(requests.length, 1);
});

test("a limit that resets past the give-up time says JAI stopped waiting", async (t) => {
  const { engine } = fixture(
    t,
    { chat: starter, agent: workThen(quota) },
    { limits: { resumeGiveUpMs: 1000 } },
  );
  engine.transport.cooldowns = () => [
    { routeId: route.id, resetAt: Date.now() + 2 * 86_400_000, estimated: false },
  ];
  const { agentId } = await withAgent(engine);
  await settle(engine);
  assert.match(
    failedReplies(engine, agentId)[0].error,
    /resets too late to wait for; JAI stopped waiting\./,
  );
});

test("Stop on a waiting run takes back a note the sweep already queued", async (t) => {
  let now = new Date(2026, 11, 8, 8, 0);
  const { engine, requests } = fixture(
    t,
    { chat: (request, n) => (n === 0 ? workThen(dropped)(request) : "Here is your day.") },
    { clock: () => now },
  );
  const s = engine.schedules.create({
    name: "Morning brief",
    task: "Summarise my day.",
    trigger: { kind: "time", cron: "0 9 * * 1-5" },
  });
  now = new Date(2026, 11, 8, 9, 0, 20);
  engine.schedules.check();
  await until(() => requests.length === 1);
  await settle(engine);
  const [run] = engine.schedules.get(s.id).runs;
  // The note is queued but no turn has taken it (as when the chat cannot start yet).
  engine.insertEvent(run.chatId, {
    kind: "continue",
    sender: "engine",
    payload: { content: "x", resume: 1, kind: "failure" },
  });
  assert.equal(engine.schedules.stopRun(run.id), true);
  engine.wakeSoon(run.chatId);
  await settle(engine);
  assert.equal(requests.length, 1, "the run's task did not run after its Stop");
});

test("a try after a failure that would fall past the give-up time says the work waited too long, not that a limit resets", async (t) => {
  const { engine } = fixture(
    t,
    { chat: starter, agent: workThen(dropped) },
    { limits: { resumeGiveUpMs: 150 } },
  );
  const { agentId } = await withAgent(engine);
  await settle(engine);
  assert.equal(engine.getChat(agentId).workState, "working");
  await pause(200);
  await engine.resumeSweep();
  await settle(engine);
  const last = failedReplies(engine, agentId).at(-1);
  assert.match(last.error, /This work has waited .+ to go on; JAI stopped trying again\./);
  assert.doesNotMatch(last.error, /limit resets/);
  assert.equal(engine.getChat(agentId).workState, "failed");
});
