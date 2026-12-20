import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { ToolRegistry, toolContracts } from "../src/tools/registry.ts";

// ask_user in a plain chat: the question is shown, the turn ends, and the user's answer (a click or a typed message) leads the next one.

const route = { id: "test:fixture", provider: "test", model: "fixture" };
const hang = (signal) =>
  new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
  );
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("Timed out");
    await delay(5);
  }
};
const said = (messages) => messages.findLast((m) => m.role === "user").content;
const names = (tools) => tools.definitions.map((d) => d.name);
const isAgent = (tools) => !names(tools).includes("agent_start");
const pick = { question: "Pick?", options: ["Red", "Blue", "Green"], recommended: 2 };
let calls = 0;
const ask = (tools, args = pick) =>
  tools.call({ id: `ask-${++calls}`, name: "ask_user", arguments: args });

function setup(t, run, { dir: given } = {}) {
  const dir = given ?? mkdtempSync(join(tmpdir(), "jai-plain-ask-"));
  const toolRegistry = createMacTools({
    workspaceRoot: dir,
    alternatives: {
      bash: [{ id: "fixture-bash", version: "1", execute: async () => ({ content: "ok" }) }],
    },
    selection: { bash: "fixture-bash@1" },
  });
  const changes = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry,
    transport: { run },
  });
  engine.on("change", (change) => changes.push([change.chatId, change.type]));
  const close = async () => {
    if (engine.closed) return;
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    await toolRegistry.shutdown();
  };
  t.after(async () => {
    await close();
    if (!given) rmSync(dir, { recursive: true, force: true });
  });
  return { engine, changes, dir, close };
}
const openDecisions = (engine) =>
  engine.db.prepare("SELECT count(*) AS n FROM decisions WHERE state='open'").get().n;
const pendingEvents = (engine, id) =>
  engine.db
    .prepare(
      "SELECT count(*) AS n FROM events WHERE chat_id=? AND delivered_at IS NULL AND cancelled_at IS NULL",
    )
    .get(id).n;

test("a plain chat asks: the card is in the chat and its summary, and the picked answer leads one turn as the user's", async (t) => {
  const seen = [];
  const { engine, changes } = setup(t, async ({ messages, tools }) => {
    seen.push(said(messages));
    if (seen.length > 1) return "Used Blue";
    const result = await ask(tools);
    assert.equal(result.isError, false);
    assert.equal(JSON.parse(result.content).state, "waiting");
    return "asked";
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  const decision = engine.getChat(chat.id).decision;
  assert.deepEqual(
    [decision.question, decision.options, decision.recommended],
    ["Pick?", ["Red", "Blue", "Green"], 1],
  );
  assert.deepEqual(engine.listChatSummaries().find((c) => c.id === chat.id).decision, decision);
  assert.ok(changes.some(([id, type]) => id === chat.id && type === "decision"));
  const before = engine.loopRun(chat.id).wakes;
  engine.answerDecision(decision.id, 1);
  await engine.whenIdle();
  assert.deepEqual(seen, [
    "go",
    'Answer to your question "Pick?": Blue\nOptions: Red, Blue, Green',
  ]);
  const answer = engine.getChat(chat.id).messages.findLast((m) => m.role === "user");
  assert.equal(answer.sender, "user");
  // `picked`: the option was clicked, so Automatic does not read its words as the user's (model-catalog.ts).
  assert.deepEqual(answer.decisionAnswer, {
    question: "Pick?",
    options: ["Red", "Blue", "Green"],
    picked: true,
  });
  assert.equal(engine.loopRun(chat.id).wakes, before, "the user's answer is not an automatic wake");
  assert.equal(engine.getChat(chat.id).decision, null);
  assert.throws(() => engine.answerDecision(decision.id, 0), /already answered/);
});

test("a typed message answers a plain chat's question", async (t) => {
  const seen = [];
  const { engine } = setup(t, async ({ messages, tools }) => {
    seen.push(said(messages));
    if (seen.length === 1) await ask(tools);
    return "ok";
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await engine.send(chat.id, "Yellow, please");
  assert.equal(
    seen[1],
    'Answer to your question "Pick?": Yellow, please\nOptions: Red, Blue, Green',
  );
  assert.equal(engine.getChat(chat.id).decision, null);
});

test("a typed answer while the asking turn still runs waits, and is sent once", async (t) => {
  const asked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const seen = [];
  const { engine } = setup(t, async ({ messages, tools }) => {
    seen.push(said(messages));
    if (seen.length > 1) return "ok";
    await ask(tools);
    asked.resolve();
    await release.promise;
    return "asked";
  });
  const chat = engine.createChat();
  const first = engine.send(chat.id, "go");
  await asked.promise;
  assert.equal((await engine.send(chat.id, "Blue")).queued, true);
  assert.equal(engine.getChat(chat.id).decision, null);
  release.resolve();
  await first;
  await engine.whenIdle();
  assert.equal(seen.length, 2);
  assert.match(seen[1], /Answer to your question "Pick\?": Blue/);
  assert.equal(pendingEvents(engine, chat.id), 0);
});

test("one question at a time, and the arguments are checked, in a plain chat too", async (t) => {
  const results = [];
  const { engine } = setup(t, async ({ tools }) => {
    for (const args of [
      { question: "q", options: ["only"], recommended: 1 },
      { question: "q", options: ["a", "A"], recommended: 1 },
      { question: "q", options: ["a", "b", "c"], recommended: 5 },
      { question: "first", options: ["a", "b"], recommended: 2 },
      { question: "second", options: ["a", "b"], recommended: 1 },
    ])
      results.push(await ask(tools, args));
    return "done";
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  assert.deepEqual(
    results.map((r) => r.isError),
    [true, true, true, false, true],
  );
  assert.match(results[4].content, /A question is already open in this chat: "first"/);
  assert.equal(openDecisions(engine), 1);
});

test("a plain chat asks in a folder, and keeps its question when it is moved and when the folder is removed", async (t) => {
  const { engine } = setup(t, async ({ tools }) => {
    assert.equal((await ask(tools)).isError, false);
    return "asked";
  });
  const [folder] = (await engine.createFolder("Folder")).folders;
  const chat = engine.createChat();
  engine.moveChat(chat.id, folder.id);
  await engine.send(chat.id, "go");
  assert.equal(engine.getChat(chat.id).decision.question, "Pick?");
  engine.removeFolder(folder.id);
  assert.equal(engine.getChat(chat.id).decision.question, "Pick?");
});

test("an agent of a plain chat cannot ask, and its report is not an answer", async (t) => {
  const agentSaw = [];
  const { engine } = setup(t, async ({ messages, tools }) => {
    if (isAgent(tools)) {
      agentSaw.push(names(tools).includes("ask_user"), (await ask(tools)).isError);
      return "Red it is.\nEvidence: looked.\nOutcome: completed";
    }
    if (said(messages) === "go") {
      await tools.call({
        id: "start",
        name: "agent_start",
        arguments: { brief: "Look", acceptance: "It is done." },
      });
      await ask(tools);
    }
    return "ok";
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  assert.deepEqual(agentSaw, [false, true]);
  assert.equal(engine.getChat(chat.id).decision.question, "Pick?", "still open");
  assert.equal(openDecisions(engine), 1);
});

test("a plain chat's question is there once after a restart in the middle of the asking turn, and its answer is sent once", async (t) => {
  const asked = Promise.withResolvers();
  const first = setup(t, async ({ tools, signal }) => {
    await ask(tools);
    asked.resolve();
    return hang(signal);
  });
  const chat = first.engine.createChat();
  const sending = first.engine.send(chat.id, "go").catch(() => {});
  await asked.promise;
  first.engine.shutdown();
  await sending;
  await first.engine.whenIdle();
  first.engine.close();
  const seen = [];
  const next = setup(
    t,
    async ({ messages }) => {
      seen.push(said(messages));
      return "ok";
    },
    { dir: first.dir },
  );
  next.engine.recover();
  await next.engine.whenIdle();
  assert.deepEqual(seen, [], "nothing runs by itself");
  const decision = next.engine.getChat(chat.id).decision;
  assert.equal(decision.question, "Pick?");
  assert.equal(openDecisions(next.engine), 1);
  next.engine.answerDecision(decision.id, 0);
  await next.engine.whenIdle();
  assert.equal(seen.length, 1);
  assert.match(seen[0], /Answer to your question "Pick\?": Red/);
});

test("Stop of the asking turn keeps the question, and the answer works", async (t) => {
  const asked = Promise.withResolvers();
  const seen = [];
  const { engine } = setup(t, async ({ messages, tools, signal }) => {
    seen.push(said(messages));
    if (seen.length > 1) return "ok";
    await ask(tools);
    asked.resolve();
    return hang(signal);
  });
  const chat = engine.createChat();
  const sending = engine.send(chat.id, "go").catch(() => {});
  await asked.promise;
  assert.equal(engine.stopReply(chat.id, engine.runs.get(chat.id).replyId), true);
  await sending;
  engine.answerDecision(engine.getChat(chat.id).decision.id, 2);
  await engine.whenIdle();
  assert.match(seen[1], /Answer to your question "Pick\?": Green/);
});

test("a plain chat's question survives Delete and Undo, cannot be answered in between, and is gone with the final delete", async (t) => {
  const seen = [];
  const { engine } = setup(t, async ({ messages, tools }) => {
    seen.push(said(messages));
    if (said(messages) === "go") await ask(tools);
    return "ok";
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  const { id } = engine.getChat(chat.id).decision;
  await engine.scheduleChatDelete(chat.id);
  assert.throws(() => engine.answerDecision(id, 0), /being deleted/);
  engine.undoChatDelete(chat.id);
  assert.equal(engine.getChat(chat.id).decision.question, "Pick?");
  engine.answerDecision(id, 0);
  await engine.whenIdle();
  assert.equal(seen.length, 2);
  await engine.send(chat.id, "go");
  assert.equal(openDecisions(engine), 1);
  await engine.scheduleChatDelete(chat.id);
  await engine.finishChatDelete(chat.id);
  assert.equal(engine.db.prepare("SELECT count(*) AS n FROM decisions").get().n, 0);
});

test("a plain chat that is being deleted cannot be answered into a new turn", async (t) => {
  let turns = 0;
  const { engine } = setup(t, async ({ tools }) => {
    if (++turns === 1) await ask(tools);
    return "ok";
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  const { id } = engine.getChat(chat.id).decision;
  await engine.deleteChat(chat.id);
  assert.throws(() => engine.answerDecision(id, 0), /not found/);
  assert.equal(turns, 1);
  assert.equal(engine.db.prepare("SELECT count(*) AS n FROM decisions").get().n, 0);
});

test("ask_user is a chat's tool alone: an agent does not have it, and a chat's is the only text of it", () => {
  const registry = new ToolRegistry(toolContracts).register("ask_user", {
    id: "x",
    version: "1",
    execute: async () => ({ content: "" }),
  });
  const [binding] = registry.snapshot();
  assert.deepEqual(binding.roles, ["chat"]);
  assert.equal(binding.definitionFor("chat"), binding.definition);
});

test("stopReply is for a chat the user types in: an agent is refused, and what it does goes on", async (t) => {
  const entered = Promise.withResolvers();
  const { engine } = setup(t, async ({ messages, tools, signal }) => {
    if (isAgent(tools)) {
      entered.resolve();
      return hang(signal);
    }
    if (said(messages) === "go")
      await tools.call({
        id: "start",
        name: "agent_start",
        arguments: { brief: "Look", acceptance: "It is done." },
      });
    return "ok";
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await entered.promise;
  const [agent] = engine.listAgents(chat.id);
  await until(() => engine.runs.has(agent.id));
  assert.equal(engine.stopReply(agent.id, engine.runs.get(agent.id).replyId), false);
  assert.equal(engine.runs.get(agent.id).signal.aborted, false);
  assert.equal(engine.stopReply("nobody", "x"), false);
  assert.equal(engine.stopReply(chat.id, undefined), false);
});

test("an agent's tool calls are told under its own id and can be read there, and no copy of an agent reaches the window as a chat", async (t) => {
  let agentId;
  const { engine } = setup(t, async ({ messages, tools }) => {
    if (isAgent(tools)) {
      await tools.call({ id: "b", name: "bash", arguments: { command: "pwd" } });
      return "Done.\nEvidence: ran it.\nOutcome: completed";
    }
    if (said(messages) === "go")
      agentId = JSON.parse(
        (
          await tools.call({
            id: "start",
            name: "agent_start",
            arguments: { brief: "Look", acceptance: "It is done." },
          })
        ).content,
      ).agentId;
    return "ok";
  });
  const events = [];
  engine.on("change", (event) => events.push(event));
  const chat = engine.createChat();
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  assert.deepEqual(
    events.filter((event) => event.chatId === agentId),
    [
      { type: "tool-activity", chatId: agentId },
      { type: "tool-activity", chatId: agentId },
    ],
  );
  const [call] = engine.toolActivity(agentId);
  assert.deepEqual([call.name, call.status], ["bash", "complete"]);
  assert.match(engine.toolDetail(agentId, call.id).input, /pwd/);
  assert.equal(engine.toolDetail(chat.id, call.id), null, "not under its starter's id");
});

test("a question that opens takes back a Send Now no step took: the message waits for the answer (docs/design/message-queue.md)", async (t) => {
  const seen = [];
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const { engine } = setup(t, async ({ messages, tools }) => {
    seen.push(said(messages));
    if (seen.length > 1) return "answered";
    entered.resolve();
    await gate.promise;
    await ask(tools);
    return "Asked";
  });
  const chat = engine.createChat("Plain");
  const first = engine.send(chat.id, "Start", route.id);
  await entered.promise;
  await engine.send(chat.id, "Go now", route.id, { now: true });
  gate.resolve();
  await first;
  await delay(50);
  await engine.whenIdle();
  assert.deepEqual(seen, ["Start"]);
  const { queuePaused, queuedMessages, decision } = engine.getChat(chat.id);
  assert.ok(decision);
  assert.equal(queuePaused, "question");
  assert.deepEqual(
    queuedMessages.map((m) => [m.content, m.state]),
    [["Go now", "waiting"]],
  );
});
