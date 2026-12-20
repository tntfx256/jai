import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { ContextManager } from "../../plugins/context/src/context.ts";
import { runRounds } from "../src/rounds.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { ToolRegistry, toolContracts } from "../src/tools/registry.ts";
import { routers } from "../../plugins/router/src/routers.ts";
/** The router plugin's slots with their pick replaced: the plan, admission and efforts stay the real ones. */
const pickWith = (route) =>
  Object.fromEntries(Object.entries(routers).map(([tag, slot]) => [tag, { ...slot, route }]));

// A host's notes: what the engine tells the model for the host, once, without storing it, without attributing it to the user, and
// without waking an idle chat. The engine only pulls: at the next model step of a running turn (the steering pull after a tool round)
// or at the start of the next turn (a turn note). A note it did not place stays with the host.

const LABEL = "Note from JAI (not from the user): ";
const BODY = "the user closed your browser tab. You can go on without it.";
const route = { id: "one", provider: "test", account: "a", model: "model", contextWindow: 100_000 };
const bash = { id: "c1", name: "bash", arguments: { command: "ls" } };
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("Timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** A host with notes it owes: it offers them with `told`, and forgets one only when it is told. */
function fakeHost({ everyone, failTold = false } = {}) {
  const owed = new Map();
  const host = {
    asked: [],
    told: [],
    /** Owes the note to a chat from now on. */
    owe(chatId, text = BODY) {
      owed.set(chatId, [...(owed.get(chatId) ?? []), text]);
    },
    owedFor: (chatId) => owed.get(chatId) ?? [],
    notes(chatId, role) {
      host.asked.push({ chatId, role });
      if (everyone && !owed.has(chatId)) owed.set(chatId, [everyone]);
      return (owed.get(chatId) ?? []).map((text) => ({
        text,
        told() {
          host.told.push(text);
          // A host that fails here has not forgotten the note: it offers it again.
          if (failTold) throw new Error("host broke");
          owed.set(
            chatId,
            (owed.get(chatId) ?? []).filter((item) => item !== text),
          );
        },
      }));
    },
  };
  return host;
}

/** A model that follows a script over the real rounds, as an adapter does; `steer: false` is an adapter that cannot take a steer. */
function sessionOver(request, script, sends, { steer = true } = {}) {
  const wire = request.messages.map((m) => ({ role: m.role, content: m.content }));
  let round = 0;
  const session = {
    size: JSON.stringify(wire).length,
    contextWindow: request.route.contextWindow,
    async send({ onText, signal }) {
      const messages = wire.map((m) => ({ ...m }));
      sends.push(messages);
      const step = await script({ round: round++, messages, signal, route: request.route });
      if (step.text) onText(step.text);
      const calls = step.calls ?? [];
      if (calls.length) wire.push({ role: "assistant", content: step.text ?? "", calls });
      return { calls, chars: JSON.stringify(calls).length + (step.text?.length ?? 0) };
    },
    results(list) {
      for (const r of list)
        wire.push({ role: "tool", id: r.call.id, content: r.content, isError: r.isError });
    },
  };
  if (steer)
    session.steer = (messages) => {
      const items = messages
        .filter((m) => typeof m === "string" && m.trim().length > 0)
        .map((content) => ({ role: "user", content }));
      if (!items.length) return 0;
      wire.push(...items);
      return JSON.stringify(items).length;
    };
  return session;
}

/** An engine over a scripted model, with one plain chat and the host's notes. `script` is called for every model request of every turn. */
function world(t, { host, script, steer = true, onTool, ...options }) {
  const dir = mkdtempSync(join(tmpdir(), "jai-host-notes-"));
  const registry = new ToolRegistry(toolContracts).register("bash", {
    id: "fake-bash",
    version: "1",
    execute: async () => {
      await onTool?.();
      return { content: "ran", isError: false };
    },
  });
  const sends = [];
  const turns = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [route],
    toolRegistry: registry,
    retriever: null,
    hostNotes: host.notes,
    ...options,
    transport: {
      run(request) {
        turns.push(request);
        return runRounds(sessionOver(request, script, sends, { steer }), {
          ...request,
          retry: { attempts: 0 },
        });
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
  return { engine, sends, turns, chat: engine.createChat() };
}
const said = (messages, role = "user") =>
  messages.filter((m) => m.role === role).map((m) => m.content);
const withNote = (messages, role) => said(messages, role).filter((c) => c.includes(BODY));

test("a note owed while a tool runs reaches the model at its next step, labelled, and is not stored or the user's", async (t) => {
  const host = fakeHost();
  const env = world(t, {
    host,
    onTool: () => host.owe(env.chat.id),
    script: ({ round }) => (round === 0 ? { calls: [bash] } : { text: "done" }),
  });
  await env.engine.send(env.chat.id, "look around");
  await env.engine.whenIdle();
  // Round 0 saw no note. Round 1 saw it after the tool's result, as the last message, with the label the engine adds.
  assert.deepEqual(withNote(env.sends[0], "user"), []);
  assert.deepEqual(env.sends[1].at(-1), { role: "user", content: LABEL + BODY });
  assert.equal(env.sends[1].at(-2).role, "tool");
  assert.deepEqual(host.told, [BODY]);
  assert.deepEqual(host.owedFor(env.chat.id), []);
  // It was never the user's: nothing is stored for it, and the turn took no steer from the queue.
  const stored = env.engine.getChat(env.chat.id).messages;
  assert.deepEqual(
    stored.map((m) => m.role),
    ["user", "assistant"],
  );
  assert.ok(stored.every((m) => !String(m.content).includes("Note from JAI")));
  // A steer of the user's is an event in a batch; a plain turn with a note has neither.
  const count = (table) => env.engine.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  assert.equal(count("events"), 0, "no event: the note took nothing from the user's queue");
  assert.equal(count("event_batches"), 0, "no batch: the turn was not led by a steer");
});

test("a note owed between turns is a turn note at the start of the next one, once, and wakes nothing", async (t) => {
  const host = fakeHost();
  const env = world(t, {
    host,
    script: ({ round }) => ({ text: `answer ${round}` }),
  });
  await env.engine.send(env.chat.id, "first");
  host.owe(env.chat.id);
  // An idle chat is not woken: nothing runs, nothing is asked of the engine, and the host still owes the note.
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(env.turns.length, 1);
  assert.equal(env.engine.runs.size, 0);
  assert.deepEqual(host.told, []);
  await env.engine.send(env.chat.id, "second");
  assert.deepEqual(withNote(env.sends[0], "system"), [], "the first turn had none");
  assert.deepEqual(withNote(env.sends[1], "system"), [LABEL + BODY]);
  assert.deepEqual(withNote(env.sends[1], "user"), []);
  assert.deepEqual(host.told, [BODY]);
  await env.engine.send(env.chat.id, "third");
  assert.deepEqual(withNote(env.sends[2], "system"), [], "told once");
  assert.equal(
    env.engine.getChat(env.chat.id).messages.filter((m) => String(m.content).includes(BODY)).length,
    0,
    "not stored",
  );
});

test("a route without tools is told at the start of a turn, and a note owed while it answers waits for the next turn", async (t) => {
  const host = fakeHost();
  const later = "the user closed it again.";
  const env = world(t, {
    host,
    routes: [{ ...route, supportsTools: false }],
    script: ({ round }) => {
      if (round === 0) host.owe(env.chat.id, later);
      return { text: "an answer" };
    },
  });
  host.owe(env.chat.id);
  await env.engine.send(env.chat.id, "first");
  assert.deepEqual(withNote(env.sends[0], "system"), [LABEL + BODY]);
  assert.deepEqual(host.told, [BODY]);
  // This model takes no step pull, so the note owed during its answer is the next turn's.
  assert.deepEqual(host.owedFor(env.chat.id), [later]);
  await env.engine.send(env.chat.id, "second");
  assert.deepEqual(
    said(env.sends[1], "system").filter((c) => c === LABEL + later),
    [LABEL + later],
  );
  assert.deepEqual(host.told, [BODY, later]);
});

test("a note told at the start of a turn is not told again at the turn's later steps", async (t) => {
  const host = fakeHost();
  const env = world(t, {
    host,
    script: ({ round }) => (round === 0 ? { calls: [bash] } : { text: "done" }),
  });
  host.owe(env.chat.id);
  await env.engine.send(env.chat.id, "go");
  const seen = env.sends.flatMap((messages) => withNote(messages, "user"));
  assert.deepEqual(seen, [], "no steer carried it");
  assert.deepEqual(
    withNote(env.sends[1], "system"),
    [LABEL + BODY],
    "it stays in the turn's context",
  );
  assert.deepEqual(host.told, [BODY]);
});

test("a note owed while the model writes its final answer is not pulled, and is told at the next turn", async (t) => {
  const host = fakeHost();
  const env = world(t, {
    host,
    script: ({ round }) => {
      if (round === 0) host.owe(env.chat.id);
      return { text: "That is my answer." };
    },
  });
  await env.engine.send(env.chat.id, "go");
  assert.deepEqual(host.told, []);
  assert.deepEqual(host.owedFor(env.chat.id), [BODY]);
  await env.engine.send(env.chat.id, "and now?");
  assert.deepEqual(withNote(env.sends[1], "system"), [LABEL + BODY]);
  assert.deepEqual(host.told, [BODY]);
});

test("an adapter that cannot take a steer is never pulled from: the note stays owed for the next turn", async (t) => {
  const host = fakeHost();
  const env = world(t, {
    host,
    steer: false,
    onTool: () => host.owe(env.chat.id),
    script: ({ round }) => (round === 0 ? { calls: [bash] } : { text: "done" }),
  });
  await env.engine.send(env.chat.id, "go");
  assert.deepEqual(withNote(env.sends[1], "user"), []);
  assert.deepEqual(host.told, []);
  assert.deepEqual(host.owedFor(env.chat.id), [BODY]);
  await env.engine.send(env.chat.id, "next");
  assert.deepEqual(withNote(env.sends[2], "system"), [LABEL + BODY]);
  assert.deepEqual(host.told, [BODY]);
});

test("a turn note the context shed is not told: it stays owed and goes at the next pull", async (t) => {
  const host = fakeHost();
  const real = new ContextManager();
  let shed = true,
    answerAtOnce = false;
  const env = world(t, {
    host,
    // What the context reports when it dropped the turn notes to fit (context.test covers the dropping itself).
    contextManager: {
      prepare: async (args) => {
        if (!shed) return real.prepare(args);
        const context = await real.prepare({ ...args, notes: [] });
        return { ...context, dropped: [...(context.dropped ?? []), "turn notes"] };
      },
    },
    script: ({ round }) => (round === 0 && !answerAtOnce ? { calls: [bash] } : { text: "done" }),
  });
  host.owe(env.chat.id);
  await env.engine.send(env.chat.id, "go");
  // Not placed at the start, so not told there; the steering pull after the tool round placed it, and told it.
  assert.deepEqual(withNote(env.sends[0], "system"), []);
  assert.deepEqual(env.sends[1].at(-1), { role: "user", content: LABEL + BODY });
  assert.deepEqual(host.told, [BODY]);
  // Shed again, in a turn whose model answers at once: nothing pulls it, so it stays owed; the next turn that keeps notes tells it.
  host.owe(env.chat.id);
  answerAtOnce = true;
  await env.engine.send(env.chat.id, "again");
  assert.deepEqual(host.told, [BODY], "a shed note is not told");
  assert.deepEqual(host.owedFor(env.chat.id), [BODY]);
  shed = false;
  await env.engine.send(env.chat.id, "once more");
  assert.deepEqual(host.told, [BODY, BODY]);
});

test("a note told in a turn whose request then failed on one account is told once, and carried to the next account", async (t) => {
  const host = fakeHost();
  const dir = mkdtempSync(join(tmpdir(), "jai-host-notes-failover-"));
  const accounts = ["a", "b"].map((identity) => ({
    id: `claude:${identity}`,
    provider: "claude",
    model: "m",
    account: identity,
    identity,
  }));
  const seen = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: accounts,
    retriever: null,
    hostNotes: host.notes,
    routers: pickWith(({ routes }) => ({ route: routes[0], reason: "test" })),
    transport: {
      isQuotaError: (error) => error?.code === "QUOTA_EXHAUSTED",
      async run(request) {
        seen.push({ route: request.route.id, notes: withNote(request.messages, "system") });
        if (request.route.identity === "a") {
          // The request was answered (the note was placed), then the account ran out before anything was shown.
          request.onRound?.({ n: 0, requestChars: 1, toolCalls: 0, retries: 0, ms: 1 });
          throw Object.assign(new Error("quota"), { code: "QUOTA_EXHAUSTED" });
        }
        request.onRound?.({ n: 0, requestChars: 1, toolCalls: 0, retries: 0, ms: 1 });
        return "answered";
      },
    },
  });
  t.after(async () => {
    await engine.whenIdle();
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat();
  host.owe(chat.id);
  await engine.send(chat.id, "go");
  assert.deepEqual(
    seen.map((s) => s.route),
    ["claude:a", "claude:b"],
  );
  assert.deepEqual(seen[0].notes, [LABEL + BODY]);
  assert.deepEqual(seen[1].notes, [LABEL + BODY], "the second account's model has not seen it");
  assert.deepEqual(host.told, [BODY], "told once");
});

test("a request that failed before the model answered leaves the note owed", async (t) => {
  const host = fakeHost();
  const env = world(t, {
    host,
    script: ({ round }) => {
      if (round === 0 && !env.failed) {
        env.failed = true;
        throw new Error("The service is down");
      }
      return { text: "back" };
    },
  });
  host.owe(env.chat.id);
  await assert.rejects(env.engine.send(env.chat.id, "go"), /service is down/);
  assert.deepEqual(host.told, []);
  assert.deepEqual(host.owedFor(env.chat.id), [BODY]);
  await env.engine.send(env.chat.id, "try again");
  assert.deepEqual(host.told, [BODY]);
});

test("the pull takes only what fits in the room, after the user's own steers, puts the note first, and offers a pending note once", async (t) => {
  const host = fakeHost();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let request;
  const dir = mkdtempSync(join(tmpdir(), "jai-host-notes-room-"));
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    hostNotes: host.notes,
    transport: {
      async run(given) {
        request = given;
        entered.resolve();
        await release.promise;
        return "ok";
      },
    },
  });
  t.after(async () => {
    release.resolve();
    await engine.whenIdle();
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat();
  const turn = engine.send(chat.id, "go");
  await entered.promise;
  host.owe(chat.id);
  const wire = (text) => JSON.stringify({ role: "user", content: text }).length;
  const steerText = "use the other page";
  const round = (n) => request.onRound({ n, requestChars: 1, toolCalls: 0, retries: 0, ms: 1 });
  // No room: nothing is pulled, nothing is told.
  assert.deepEqual(request.pollSteering(10), []);
  assert.deepEqual(host.told, []);
  // A room that fits the user's steer or the note, but not both: the user's words win it, and the note stays owed.
  await engine.send(chat.id, steerText, undefined, { now: true });
  const either = Math.max(wire(steerText), wire(LABEL + BODY));
  assert.ok(either < wire(steerText) + wire(LABEL + BODY), "the room is too small for both");
  assert.deepEqual(request.pollSteering(either), [steerText]);
  assert.deepEqual(host.told, []);
  assert.deepEqual(host.owedFor(chat.id), [BODY]);
  // Room for the note alone: it goes, and it is not told until a request that carries it is answered.
  assert.deepEqual(request.pollSteering(wire(LABEL + BODY)), [LABEL + BODY]);
  assert.deepEqual(host.told, []);
  assert.deepEqual(
    request.pollSteering(Infinity),
    [],
    "a note that waits for its answer is not offered again",
  );
  round(1);
  assert.deepEqual(host.told, [BODY]);
  assert.deepEqual(request.pollSteering(Infinity), []);
  // Both fit: the note comes first, and the user's words last.
  host.owe(chat.id);
  await engine.send(chat.id, "and then stop", undefined, { now: true });
  assert.deepEqual(request.pollSteering(Infinity), [LABEL + BODY, "and then stop"]);
  release.resolve();
  await turn;
});

test("a turn that was stopped or ended pulls nothing and asks the host nothing", async (t) => {
  const host = fakeHost();
  const entered = Promise.withResolvers();
  let request;
  const dir = mkdtempSync(join(tmpdir(), "jai-host-notes-stop-"));
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    hostNotes: host.notes,
    transport: {
      run(given) {
        request = given;
        entered.resolve();
        return new Promise((_resolve, reject) =>
          given.signal.addEventListener("abort", () => reject(new Error("stopped")), {
            once: true,
          }),
        );
      },
    },
  });
  t.after(async () => {
    await engine.whenIdle();
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat();
  host.owe(chat.id);
  const turn = engine.send(chat.id, "go").catch(() => {});
  await entered.promise;
  const asked = host.asked.length;
  engine.interruptRuns();
  await turn;
  assert.deepEqual(request.pollSteering(Infinity), []);
  assert.equal(host.asked.length, asked, "the host was not asked after the stop");
  assert.deepEqual(host.told, []);
});

test("a host that throws does not stop a turn, at its start or at a step", async (t) => {
  const host = fakeHost();
  const failing = (chatId, role) => {
    host.asked.push({ chatId, role });
    throw new Error("host broke");
  };
  const env = world(t, {
    host: { notes: failing },
    script: ({ round }) => (round === 0 ? { calls: [bash] } : { text: "done" }),
  });
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  try {
    await env.engine.send(env.chat.id, "go");
  } finally {
    console.error = original;
  }
  assert.equal(env.engine.getChat(env.chat.id).messages.at(-1).content, "done");
  assert.ok(host.asked.length >= 2, "asked at the start and at the step");
  assert.ok(errors.length >= 2, "and said so");
});

test("every role is asked for its own chat's notes, and told them at its turn's start", async (t) => {
  const host = fakeHost({ everyone: BODY });
  const dir = mkdtempSync(join(tmpdir(), "jai-host-notes-roles-"));
  const registry = createMacTools({
    workspaceRoot: dir,
    alternatives: {
      bash: [{ id: "fixture-bash", version: "1", execute: async () => ({ content: "ok" }) }],
    },
    selection: { bash: "fixture-bash@1" },
  });
  const kindOf = (definitions) =>
    definitions.some((d) => d.name === "agent_start") ? "chat" : "agent";
  const firsts = {};
  const started = {};
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    toolRegistry: registry,
    retriever: null,
    hostNotes: host.notes,
    transport: {
      async run({ messages, tools, onRound }) {
        const kind = kindOf(tools.definitions);
        firsts[kind] ??= messages;
        const text = messages.findLast((m) => m.role === "user").content;
        if (text === "go") {
          const receipt = await tools.call({
            id: "s",
            name: "agent_start",
            arguments: { brief: `work ${kind}`, acceptance: "It is done." },
          });
          started[kind] = JSON.parse(receipt.content).agentId;
        }
        onRound?.({ n: 0, requestChars: 1, toolCalls: 0, retries: 0, ms: 1 });
        return kind === "agent" ? "Done\nEvidence: ok\nOutcome: completed" : "ok";
      },
    },
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    await registry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  const roles = ["chat", "agent"];
  await until(() => roles.every((role) => firsts[role]));
  await engine.whenIdle();
  const ids = {
    chat: chat.id,
    agent: started.chat,
  };
  for (const role of roles) {
    assert.ok(
      host.asked.some((a) => a.role === role && a.chatId === ids[role]),
      `${role} asked for its own chat`,
    );
    assert.deepEqual(withNote(firsts[role], "system"), [LABEL + BODY], role);
  }
  assert.equal(host.told.length, 2, "each chat's own note, once");
});

/** An answer that never comes until the turn is stopped, which then ends the request as a stop does. */
const hangUntilStopped = (signal) =>
  new Promise((_resolve, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );

test("a note pulled at a step stays owed when the request that carries it fails, and the next turn tells it", async (t) => {
  const host = fakeHost();
  let mode = "tool then fail";
  const env = world(t, {
    host,
    onTool: () => host.owe(env.chat.id),
    script: ({ round }) => {
      if (mode !== "tool then fail") return { text: "back" };
      if (round === 0) return { calls: [bash] };
      throw new Error("The service is down");
    },
  });
  await assert.rejects(env.engine.send(env.chat.id, "go"), /service is down/);
  assert.deepEqual(
    env.sends[1].at(-1),
    { role: "user", content: LABEL + BODY },
    "it was in the request",
  );
  assert.deepEqual(host.told, [], "that request failed: the model never answered it");
  assert.deepEqual(host.owedFor(env.chat.id), [BODY]);
  mode = "plain";
  await env.engine.send(env.chat.id, "again");
  assert.deepEqual(withNote(env.sends[2], "system"), [LABEL + BODY]);
  assert.deepEqual(host.told, [BODY]);
});

test("a note pulled at a step stays owed when the turn is stopped while the request that carries it is out", async (t) => {
  const host = fakeHost();
  const entered = Promise.withResolvers();
  const env = world(t, {
    host,
    onTool: () => host.owe(env.chat.id),
    script: ({ round, signal }) => {
      if (round === 0) return { calls: [bash] };
      entered.resolve();
      return hangUntilStopped(signal);
    },
  });
  const turn = env.engine.send(env.chat.id, "go").catch(() => {});
  await entered.promise;
  assert.deepEqual(env.sends[1].at(-1), { role: "user", content: LABEL + BODY });
  env.engine.interruptRuns();
  await turn;
  assert.deepEqual(host.told, [], "a request that was stopped did not carry it");
  assert.deepEqual(host.owedFor(env.chat.id), [BODY]);
});

test("a turn note stays owed when the turn is stopped during the first request", async (t) => {
  const host = fakeHost();
  const entered = Promise.withResolvers();
  const env = world(t, {
    host,
    script: ({ signal }) => {
      entered.resolve();
      return hangUntilStopped(signal);
    },
  });
  host.owe(env.chat.id);
  const turn = env.engine.send(env.chat.id, "go").catch(() => {});
  await entered.promise;
  assert.deepEqual(withNote(env.sends[0], "system"), [LABEL + BODY]);
  env.engine.interruptRuns();
  await turn;
  assert.deepEqual(host.told, []);
  assert.deepEqual(host.owedFor(env.chat.id), [BODY]);
});

test("a note placed at a step is not a steer: a turn that took it, then a call round that ran nothing, then a usage limit still fails over", async (t) => {
  const host = fakeHost();
  const dir = mkdtempSync(join(tmpdir(), "jai-host-notes-flags-"));
  const registry = new ToolRegistry(toolContracts).register("bash", {
    id: "fake-bash",
    version: "1",
    execute: async () => ({ content: "ran", isError: false }),
  });
  const accounts = ["a", "b"].map((identity) => ({
    id: `claude:${identity}`,
    provider: "claude",
    model: "m",
    account: identity,
    identity,
    contextWindow: 100_000,
  }));
  const sends = [];
  const routes = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: accounts,
    toolRegistry: registry,
    retriever: null,
    hostNotes: host.notes,
    routers: pickWith(({ routes: offered }) => ({ route: offered[0], reason: "test" })),
    transport: {
      isQuotaError: (error) => error?.code === "QUOTA_EXHAUSTED",
      run(request) {
        routes.push(request.route.id);
        const script = ({ round, route: used }) => {
          if (used.identity === "b") return { text: "answered" };
          if (round === 0) {
            host.owe(chat.id);
            // A call the model could not form: answered without running, so no tool was dispatched.
            return { calls: [{ id: "x", name: "bash", arguments: {}, invalid: "bad arguments" }] };
          }
          throw Object.assign(new Error("quota"), { code: "QUOTA_EXHAUSTED" });
        };
        return runRounds(sessionOver(request, script, sends), {
          ...request,
          retry: { attempts: 0 },
        });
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
  await engine.send(chat.id, "go");
  assert.deepEqual(routes, ["claude:a", "claude:b"], "the second account answered");
  assert.deepEqual(
    sends[1].at(-1),
    { role: "user", content: LABEL + BODY },
    "the first took the note at its step",
  );
  assert.deepEqual(
    withNote(sends.at(-1), "system"),
    [LABEL + BODY],
    "the second was given it again",
  );
  assert.deepEqual(host.told, [BODY], "told once, by the answer that carried it");
  assert.equal(engine.getChat(chat.id).messages.at(-1).content, "answered");
});

test("a host that cannot forget a note it was told is not told it again in the turn, nor at a step", async (t) => {
  const host = fakeHost({ failTold: true });
  const env = world(t, {
    host,
    script: ({ round }) => (round === 0 ? { calls: [bash] } : { text: "done" }),
  });
  host.owe(env.chat.id);
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  try {
    await env.engine.send(env.chat.id, "go");
  } finally {
    console.error = original;
  }
  assert.deepEqual(host.told, [BODY], "told once");
  assert.equal(errors.length, 1, "and the failure was logged");
  assert.deepEqual(withNote(env.sends[1], "system"), [LABEL + BODY]);
  assert.deepEqual(withNote(env.sends[1], "user"), [], "no second copy as a steer");
});
