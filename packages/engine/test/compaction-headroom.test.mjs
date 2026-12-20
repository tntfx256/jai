import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measurementFor } from "../../plugins/context/src/context.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { ContextManager, SUMMARY_SECTIONS } from "../../plugins/context/src/context.ts";
import { runRounds } from "../src/rounds.ts";
import { softBudgetTokens } from "../../plugin-api/src/budget.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { png } from "./fixtures/pictures.mjs";

// A compaction line that sits right on a turn's own budget leaves the turn no room: it starts a hair under the line, never compacts, and
// the turn budget cuts it into a checkpoint after one tool round, again and again. These tests run the whole engine against a scripted
// model that reports provider token counts, and the context manager on its own, to check that compaction keeps a working room.
const COMPACT_PREFIX = "Summarize the historical source";
const summary = () => SUMMARY_SECTIONS.map((name) => `## ${name}\n- ok`).join("\n");
const routeFor = (contextWindow) => ({ id: "r", provider: "test", model: "m", contextWindow });
const readFile = (id) => ({ id, name: "read_file", arguments: { path: "notes.txt" } });
/** Filler of an exact length. */
const filler = (chars, seed = "lorem ipsum ") =>
  seed.repeat(Math.ceil(chars / seed.length)).slice(0, chars);
const isAgent = (messages) =>
  messages.some((m) => m.role === "system" && m.content.startsWith("You are an agent:"));
const lastText = (messages) => messages.findLast((m) => m.role === "user").content;

/**
 * An engine whose model is scripted but whose rounds are the real ones (runRounds). Each request reports the provider's token count as
 * its wire characters (messages plus tool definitions) over four, divided by `ratio`: ratio 1.07 is a provider whose tokens are 7%
 * longer than four characters; it may be a function of the request. A request that asks to summarise is answered with a full structured summary and counted.
 * script({ request, round, final }) returns { text, calls } for each model request of a turn, and no calls when `final` is set.
 */
function setup(
  t,
  { window, ratio = 1, script, fileChars = 2000, images = false, engineOptions = {} },
) {
  const dir = mkdtempSync(join(tmpdir(), "jai-headroom-"));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "notes.txt"), filler(fileChars, "notes line. "));
  const tools = createMacTools({ workspaceRoot: workspace, fileTools: true });
  const seen = { compactions: 0, requests: [] };
  const transport = {
    async run(request) {
      if (request.messages.at(-1)?.content?.startsWith(COMPACT_PREFIX)) {
        seen.compactions++;
        return summary();
      }
      const toolChars = JSON.stringify(request.tools?.definitions ?? []).length;
      const wire = request.messages.map(({ role, content }) => ({ role, content }));
      const wireChars = () => JSON.stringify(wire).length + toolChars;
      seen.requests.push({ messages: request.messages });
      let round = 0,
        results = [];
      const session = {
        size: wireChars(),
        contextWindow: request.route.contextWindow,
        async send({ final, onText, onRequest }) {
          const chars = wireChars();
          onRequest?.(chars);
          const step = await script({ request, round: round++, final, results });
          if (step.text) onText(step.text);
          const calls = final ? [] : (step.calls ?? []);
          if (calls.length) wire.push({ role: "assistant", content: step.text ?? "", calls });
          return {
            calls,
            chars: JSON.stringify(calls).length + (step.text?.length ?? 0),
            usage: {
              inputTokens: Math.ceil(
                chars / 4 / (typeof ratio === "function" ? ratio(request) : ratio),
              ),
              outputTokens: 40,
            },
          };
        },
        results(list) {
          results = list;
          for (const r of list) wire.push({ role: "tool", id: r.call.id, content: r.content });
        },
      };
      return runRounds(session, { ...request, retry: { attempts: 0 } });
    },
  };
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [{ ...routeFor(window), ...(images ? { supportsImages: true } : {}) }],
    retriever: null,
    toolRegistry: tools,
    transport,
    ...engineOptions,
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    if (!engine.closed) engine.close();
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, seen, workspace };
}

/** Complete turns written straight into the chat, as a chat that has run for a while: a user message and a reply of the sizes given. */
function seed(engine, chatId, turns, { userChars = 400, replyChars }) {
  const insert = engine.db.prepare(
    "INSERT INTO messages(id,chat_id,role,content,status,created_at) VALUES(?,?,?,?,'complete','2026-01-01T00:00:00.000Z')",
  );
  for (let i = 0; i < turns; i++) {
    insert.run(randomUUID(), chatId, "user", `Seeded question ${i}. ${filler(userChars, "ask ")}`);
    insert.run(
      randomUUID(),
      chatId,
      "assistant",
      `Seeded answer ${i}. ${filler(replyChars, "reply ")}`,
    );
  }
}
/** The replies the engine wrote, in order: the seeded ones carry no metrics. */
const replies = (engine, chatId) =>
  engine.getChat(chatId).messages.filter((m) => m.role === "assistant" && m.metrics);
const requestsOf = (engine, chatId, messageId) =>
  engine.listRounds(chatId).filter((r) => r.messageId === messageId);
const checkpointEvents = (engine, chatId, { open = false } = {}) =>
  engine.db
    .prepare(
      `SELECT count(*) AS n FROM events WHERE chat_id=? AND kind='checkpoint'${open ? " AND delivered_at IS NULL AND cancelled_at IS NULL" : ""}`,
    )
    .get(chatId).n;
const hasSummary = (messages) =>
  messages.some(
    (m) => m.role === "system" && m.content.startsWith("Earlier conversation summary: "),
  );
/** Reads the notes file in every round of a turn, then answers. */
const reads =
  (rounds, answer = "All reads done.") =>
  ({ final, round }) =>
    final || round >= rounds
      ? { text: answer }
      : { text: `Reading the notes, round ${round + 1}.`, calls: [readFile(`c${round}`)] };

test("the soft budget of a turn is one function of the window, shared by the budget and the context manager", () => {
  assert.equal(softBudgetTokens(32_000), 20_800);
  assert.equal(softBudgetTokens(200_000), 130_000);
  assert.equal(softBudgetTokens(272_000), 176_800);
  assert.equal(softBudgetTokens(500_000), 325_000);
  assert.equal(softBudgetTokens(1_000_000), 650_000);
  assert.equal(softBudgetTokens(1_000_000, { maxTokens: 200_000 }), 200_000);
  assert.equal(softBudgetTokens(undefined), 20_800);
  assert.equal(softBudgetTokens(0, { fallbackWindow: 10_000 }), 6_500);
  assert.equal(softBudgetTokens(100_000, { trigger: 0.5, maxTokens: 40_000 }), 40_000);
});

test("T1: a turn that would start in the band just under the compaction line compacts first and runs all its tool rounds in one turn", async (t) => {
  const { engine, seen } = setup(t, { window: 32_000, script: reads(4) });
  const chat = engine.createChat();
  // Six turns of about 63% of the 32,000-token window: under the 65% line, so the old rule never compacted. With the tool definitions
  // the first request is already past the 20,800-token budget of the turn, which ends it in a checkpoint after its first tool round.
  seed(engine, chat.id, 6, { replyChars: 13_000 });
  await engine.send(chat.id, "Please read the notes four times.", "r");
  await engine.whenIdle();
  const [reply, ...later] = replies(engine, chat.id);
  assert.ok(
    reply.metrics.compactorCalls >= 1,
    `compacted before the turn: ${reply.metrics.compactorCalls}`,
  );
  assert.equal(later.length, 0, "one reply, no continuation turn");
  assert.ok(seen.compactions >= 1);
  assert.ok(engine.getChat(chat.id).compactedThrough, "the fold is saved");
  assert.equal(seen.requests.length, 1, "one turn");
  assert.ok(hasSummary(seen.requests[0].messages), "the first request already carries the summary");
  assert.equal(requestsOf(engine, chat.id, reply.id).length, 5);
  assert.equal(reply.metrics.checkpoint, undefined);
  assert.equal(checkpointEvents(engine, chat.id), 0);
  assert.ok(reply.content.endsWith("All reads done."));
});

test("T2: the compaction size is in the units of the turn budget, so a provider whose tokens run long still triggers at the line", async (t) => {
  const { engine, seen } = setup(t, {
    window: 200_000,
    ratio: 1.07,
    script: ({ request }) =>
      lastText(request.messages).startsWith("First")
        ? { text: filler(8_000, "reply ") }
        : { text: "ok" },
  });
  const chat = engine.createChat();
  // About 117,000 tokens of history, under the 122,000-token trigger (the 130,000-token line less 8,000 of room).
  seed(engine, chat.id, 8, { replyChars: 58_000 });
  await engine.send(chat.id, "First question.", "r");
  await engine.whenIdle();
  const first = replies(engine, chat.id).at(-1);
  const [round0] = engine.listRounds(chat.id);
  assert.equal(first.metrics.compactorCalls, 0, "the first turn is under the trigger");
  // The provider counted fewer tokens than the estimate (ratio 1.07), and the wire carries what the history estimate leaves out (the
  // tool definitions and the framing), which the turn's budget counts: startTokens is the first request in the budget's units.
  assert.ok(first.metrics.inputTokens < first.metrics.estimatedTokens);
  assert.equal(first.metrics.startTokens, Math.ceil(round0.requestChars / 4));
  const gap = first.metrics.startTokens - first.metrics.estimatedTokens;
  assert.ok(gap > 1_000, `the wire carries more than the estimate counts: ${gap}`);
  // The second turn's history is the first's plus its 2,000-token reply and this question. The question is sized so the estimate
  // alone lands half the gap under the trigger, and the gap added back lands half of it over: only the budget's units compact.
  const length = 4 * (122_000 - Math.floor(gap / 2) - first.metrics.estimatedTokens - 2_000);
  await engine.send(chat.id, `Second question. ${filler(length, "more ")}`.slice(0, length), "r");
  await engine.whenIdle();
  const second = replies(engine, chat.id).at(-1);
  assert.ok(
    second.metrics.compactorCalls >= 1,
    "the second turn starts above the trigger in the budget's units",
  );
  assert.ok(hasSummary(seen.requests.at(-1).messages));
  assert.ok(engine.getChat(chat.id).compactedThrough);
});

test("T3: a checkpoint continuation that would start under the compaction line compacts before its first request and keeps working", async (t) => {
  const { engine, seen } = setup(t, {
    window: 32_000,
    script: ({ request, round, final }) => {
      const continuation = lastText(request.messages).startsWith("Note from JAI");
      if (!continuation)
        return final
          ? { text: `Checkpoint: read the notes. ${filler(4_000)}` }
          : { text: `Reading ${round}.`, calls: [readFile(`a${round}`)] };
      return final || round >= 4
        ? { text: "Finished." }
        : { text: `Continuing ${round}.`, calls: [readFile(`b${round}`)] };
    },
  });
  const chat = engine.createChat();
  // About 48% of the window: under the trigger (52%), so the first turn does not compact. It has only a few thousand tokens of room,
  // which its tool rounds fill, and its checkpoint then takes the next turn's prompt over the trigger.
  seed(engine, chat.id, 6, { replyChars: 10_000 });
  await engine.send(chat.id, "Please read the notes.", "r");
  await engine.whenIdle();
  const [first, second, ...rest] = replies(engine, chat.id);
  assert.equal(first.metrics.checkpoint, true, "the first turn fills its room and checkpoints");
  assert.equal(rest.length, 0);
  assert.equal(first.metrics.compactorCalls, 0);
  assert.equal(
    checkpointEvents(engine, chat.id),
    1,
    "exactly one checkpoint, the one that continued",
  );
  assert.ok(
    second.metrics.compactorCalls >= 1,
    `the continuation compacts: ${second.metrics.compactorCalls}`,
  );
  assert.equal(second.metrics.checkpoint, undefined, "the continuation is not cut short again");
  assert.ok(second.content.endsWith("Finished."));
  assert.equal(requestsOf(engine, chat.id, second.id).length, 5, "four tool rounds and the answer");
  assert.ok(
    hasSummary(seen.requests.at(-1).messages),
    "the continuation's first request carries the summary",
  );
});

test("T4: a hidden agent whose first prompt is in the band compacts before its turn and reports once, without a checkpoint", async (t) => {
  const { engine, seen } = setup(t, {
    window: 32_000,
    script: ({ request, round, final }) => {
      if (isAgent(request.messages))
        return final || round >= 4
          ? { text: "Four reads done.\nEvidence: read the notes\nOutcome: completed" }
          : { text: `Reading ${round}.`, calls: [readFile(`a${round}`)] };
      return round === 0 && lastText(request.messages).startsWith("Start an agent")
        ? {
            text: "Starting an agent.",
            calls: [
              {
                id: "s1",
                name: "agent_start",
                arguments: { brief: "Read the notes four times", acceptance: "Four reads done." },
              },
            ],
          }
        : { text: "Started." };
    },
  });
  // The agent is woken once its chat exists; it has run for a while before, as an agent that was resumed would have.
  const wake = engine.wakeSoon.bind(engine);
  const seeded = new Set();
  engine.wakeSoon = (id, options) => {
    if (
      !seeded.has(id) &&
      engine.db.prepare("SELECT role FROM chats WHERE id=?").get(id)?.role === "agent"
    ) {
      seeded.add(id);
      seed(engine, id, 6, { replyChars: 13_000 });
    }
    return wake(id, options);
  };
  const chat = engine.createChat();
  await engine.send(chat.id, "Start an agent to read the notes.", "r");
  await engine.whenIdle();
  const agentId = engine.db.prepare("SELECT id FROM chats WHERE role='agent'").get().id;
  const [agentReply, ...agentLater] = replies(engine, agentId);
  assert.ok(
    agentReply.metrics.compactorCalls >= 1,
    `compacted: ${agentReply.metrics.compactorCalls}`,
  );
  assert.equal(agentLater.length, 0, "one turn, no continuation");
  assert.equal(agentReply.metrics.checkpoint, undefined);
  assert.equal(checkpointEvents(engine, agentId), 0);
  assert.equal(requestsOf(engine, agentId, agentReply.id).length, 5);
  assert.ok(seen.compactions >= 1);
  const reports = engine.db
    .prepare("SELECT payload FROM events WHERE chat_id=? AND kind='agent_reply'")
    .all(chat.id)
    .map((r) => JSON.parse(r.payload));
  assert.equal(reports.length, 1);
  assert.equal(reports[0].status, "completed");
});

/** A history of `turns` whole turns with a small tail, and what ContextManager.prepare says about it at a given size. */
function boundary(window, { turns = 5, chars = 200, ...options } = {}) {
  const messages = [];
  for (let i = 0; i < turns; i++)
    messages.push(
      { id: `u${i}`, role: "user", status: "complete", content: filler(chars, "q ") },
      { id: `a${i}`, role: "assistant", status: "complete", content: filler(chars, "a ") },
    );
  messages.push({ id: "last", role: "user", status: "complete", content: filler(chars, "z ") });
  const manager = new ContextManager({ recentTurns: 1, ...options });
  const route = { contextWindow: window };
  return {
    manager,
    /** The compactor calls of a prompt that measures `tokens` tokens, by a provider count on an earlier request. */
    async callsAt(tokens, { chatId = "boundary" } = {}) {
      const plain = await manager.prepare({ messages, route });
      assert.ok(plain.estimatedTokens < tokens, "the history alone is under the size under test");
      let calls = 0;
      const compactor = {
        compact: async () => {
          calls++;
          return summary();
        },
      };
      const out = await manager.prepare({
        messages,
        route,
        compactor,
        chatId,
        measured: { inputTokens: tokens, estimatedTokens: plain.estimatedTokens },
      });
      assert.equal(out.compactorCalls, calls);
      return calls;
    },
  };
}

test("T5: the trigger is the turn's soft line less its room, never above the line", async () => {
  // 200,000-token window: line 130,000, room 8,000.
  assert.equal(await boundary(200_000).callsAt(121_900), 0);
  assert.ok((await boundary(200_000).callsAt(122_100)) > 0);
  // 32,000-token window: line 20,800, target 12,800, room 4,000 (half of what lies between them).
  assert.equal(await boundary(32_000).callsAt(16_700), 0);
  assert.ok((await boundary(32_000).callsAt(16_900)) > 0);
  // 24,000-token window: line 15,600, target 9,600, room 3,000.
  assert.equal(await boundary(24_000).callsAt(12_500), 0);
  assert.ok((await boundary(24_000).callsAt(12_700)) > 0);
  // A 1,000-token window: line 650, target 400, room 125.
  assert.equal(await boundary(1_000, { chars: 40 }).callsAt(520), 0);
  assert.ok((await boundary(1_000, { chars: 40 }).callsAt(530)) > 0);
  // 500,000-token window: line 325,000, room 20,000 (4% of it). 1,000,000: line 650,000, room 40,000.
  assert.equal(await boundary(500_000).callsAt(304_900), 0);
  assert.ok((await boundary(500_000).callsAt(305_100)) > 0);
  assert.equal(await boundary(1_000_000).callsAt(609_900), 0);
  assert.ok((await boundary(1_000_000).callsAt(610_100)) > 0);
});

test("T5: the room is an option, and no room puts the trigger back on the line", async () => {
  assert.equal(new ContextManager().turnRoomTokens, undefined);
  assert.equal(await boundary(32_000, { turnRoomTokens: 0 }).callsAt(20_700), 0);
  assert.ok((await boundary(32_000, { turnRoomTokens: 0 }).callsAt(20_900)) > 0);
  assert.equal(await boundary(32_000, { turnRoomTokens: 1_000 }).callsAt(19_700), 0);
  assert.ok((await boundary(32_000, { turnRoomTokens: 1_000 }).callsAt(19_900)) > 0);
  for (const bad of [-1, Number.NaN, Infinity, "8000"])
    assert.throws(() => new ContextManager({ turnRoomTokens: bad }), /turn room/i);
  // A manager with a lower trigger keeps its own line: 60% of 32,000 is 19,200, the target 9,600, and half of what lies between is 4,800.
  assert.equal(await boundary(32_000, { trigger: 0.6, target: 0.3 }).callsAt(14_300), 0);
  assert.ok((await boundary(32_000, { trigger: 0.6, target: 0.3 }).callsAt(14_500)) > 0);
});

test("T6: after a compaction the next turns keep growing without compacting again", async (t) => {
  const { engine, seen } = setup(t, {
    window: 32_000,
    script: ({ request, round, final }) =>
      lastText(request.messages).startsWith("Please read")
        ? reads(4)({ round, final })
        : // 1,400 characters (2,000 before ask_user's longer text and 1,800 before the schedule trigger's zone words, 10 December
          // 2026; 1,600 before the no-send rule in the Bash tool's description, 1,400 before the email tools, 12 December): five follow-ups stay under the trigger.
          { text: `Answer. ${filler(700, "short reply ")}` },
  });
  const chat = engine.createChat();
  seed(engine, chat.id, 6, { replyChars: 13_000 });
  await engine.send(chat.id, "Please read the notes four times.", "r");
  await engine.whenIdle();
  const compactionsAfterFirst = seen.compactions;
  assert.ok(compactionsAfterFirst >= 1);
  for (let i = 1; i <= 5; i++) {
    await engine.send(chat.id, `Follow-up ${i}.`, "r");
    await engine.whenIdle();
    assert.equal(replies(engine, chat.id).at(-1).metrics.compactorCalls, 0, `follow-up ${i}`);
  }
  assert.equal(seen.compactions, compactionsAfterFirst);
  assert.equal(checkpointEvents(engine, chat.id), 0);
});

test("T7: with the compaction breaker open, a prompt between the trigger and the line takes the fallback trim and calls no compactor", async () => {
  const manager = new ContextManager({
    contextWindow: 32_000,
    recentTurns: 1,
    breakerCooldownTurns: 3,
  });
  const route = { provider: "test", model: "m", contextWindow: 32_000 };
  const history = [];
  for (let i = 0; i < 6; i++)
    history.push(
      { id: `u${i}`, role: "user", status: "complete", content: filler(400, "q ") },
      { id: `a${i}`, role: "assistant", status: "complete", content: filler(400, "a ") },
    );
  history.push({ id: "last", role: "user", status: "complete", content: filler(400, "z ") });
  const plain = await manager.prepare({ messages: history, route });
  let calls = 0,
    broken = true;
  const compactor = {
    compact: async () => {
      calls++;
      if (broken) throw new Error("the summary model is down");
      return summary();
    },
  };
  const at = (tokens) => ({
    messages: history,
    route,
    compactor,
    chatId: "breaker",
    measured: { inputTokens: tokens, estimatedTokens: plain.estimatedTokens },
  });
  // Over the line: the compaction fails, the breaker opens and the trim answers.
  const failed = await manager.prepare(at(21_000));
  assert.ok(calls > 0);
  assert.ok(failed.dropped?.includes("compaction fallback"));
  const spent = calls;
  // Between the trigger (16,800) and the line (20,800), the open breaker still decides: no compactor call, the same trim.
  const between = await manager.prepare(at(18_500));
  assert.equal(calls, spent, "no compactor call during the cooldown");
  assert.ok(between.dropped?.includes("compaction fallback"));
  assert.ok(between.inputTokens < 18_500, "trimmed below what it was");
  // Under the trigger nothing happens at all.
  const under = await manager.prepare(at(16_000));
  assert.equal(under.dropped, undefined);
  assert.equal(calls, spent);
});

test("T8: with kept messages on, a turn that would start in the band still compacts first, starts with its working room and runs all its tool rounds", async (t) => {
  const { engine, seen } = setup(t, {
    window: 32_000,
    script: reads(4),
    engineOptions: { keptMessages: true },
  });
  const chat = engine.createChat();
  seed(engine, chat.id, 6, { replyChars: 13_000 });
  await engine.send(chat.id, "Please read the notes four times.", "r");
  await engine.whenIdle();
  const [reply, ...later] = replies(engine, chat.id);
  assert.ok(
    reply.metrics.compactorCalls >= 1,
    `compacted before the turn: ${reply.metrics.compactorCalls}`,
  );
  assert.equal(later.length, 0, "one reply, no continuation turn");
  assert.equal(reply.metrics.checkpoint, undefined);
  assert.equal(checkpointEvents(engine, chat.id), 0);
  assert.equal(requestsOf(engine, chat.id, reply.id).length, 5);
  // The first request carries the block, and it still starts under the compaction trigger: the line (20,800) less the room (4,000).
  const first = seen.requests[0].messages;
  assert.ok(
    first.some(
      (m) =>
        m.role === "system" && m.content.startsWith("Earlier messages of the user, word for word"),
    ),
  );
  assert.ok(reply.metrics.keptCount > 0);
  assert.ok(
    reply.metrics.startTokens <= 16_800,
    `the turn starts with its room: ${reply.metrics.startTokens}`,
  );
  assert.ok(reply.content.endsWith("All reads done."));
});

// The chat this comes from (10 December 2026): 138,751 tokens by the estimate and 217,701 by the provider, in a 1M window, with a picture
// in its history. Replies with a picture were left out of the measurement, so the chat never folded and each turn ended after one step.
test("P1: a chat with a picture in its history is measured by its own replies and folds at the line", async () => {
  const picture = {
    type: "image",
    attachmentId: "pic",
    mimeType: "image/png",
    byteSize: 10,
    data: "AA==",
  };
  const messages = [];
  for (let i = 0; i < 20; i++)
    messages.push(
      {
        id: `u${i}`,
        role: "user",
        status: "complete",
        content: filler(400, "ask "),
        ...(i === 2 ? { parts: [picture] } : {}),
      },
      { id: `a${i}`, role: "assistant", status: "complete", content: filler(27_200, "reply ") },
    );
  messages.push({ id: "now", role: "user", status: "complete", content: "go on" });
  const route = { ...routeFor(1_000_000), supportsImages: true };
  let folds = 0;
  const prepare = (measured) => {
    folds = 0;
    // The line was 200,000 tokens then.
    return new ContextManager({ maxTriggerTokens: 200_000, turnRoomTokens: 8_000 }).prepare({
      messages,
      route,
      chatId: "c",
      compactor: { compact: async () => (folds++, summary()) },
      measured,
    });
  };
  const plain = await prepare(undefined);
  assert.equal(folds, 0);
  assert.ok(Math.abs(plain.estimatedTokens - 138_751) < 2_500, String(plain.estimatedTokens));
  const size = { inputTokens: 217_701, estimatedTokens: plain.estimatedTokens };
  await prepare([{ ...size, media: ["pic"] }]);
  assert.ok(folds > 0, "a reply that held the same picture measures this prompt");
  await prepare([{ ...size, media: ["another"] }]);
  assert.equal(folds, 0, "a reply that held another picture says nothing about it");
});

test("P2: which measurement fits a prompt", () => {
  const of = (inputTokens, ...media) => ({
    inputTokens,
    estimatedTokens: 1,
    ...(media.length ? { media } : {}),
  });
  const list = [of(1, "a"), of(2, "a", "b"), of(3), of(4, "a"), of(5)];
  assert.equal(
    measurementFor(list, ["a"], 100).inputTokens,
    1,
    "the newest with the same pictures",
  );
  assert.equal(measurementFor(list, ["a", "b"], 100).inputTokens, 2);
  assert.equal(measurementFor(list, [], 100).inputTokens, 3, "none: the newest without any");
  assert.equal(
    measurementFor(list, ["c"], 100).inputTokens,
    3,
    "a new picture: the newest without any",
  );
  assert.equal(
    measurementFor([of(101, "a"), of(3)], ["a"], 100).inputTokens,
    3,
    "more than the window is no count",
  );
  assert.equal(
    measurementFor(of(7), ["a"], 100).inputTokens,
    7,
    "one measurement, as a caller may pass it",
  );
  assert.equal(measurementFor(undefined, [], 100), undefined);
});

test("P3: with the whole engine, a chat with a picture folds once it nears the line and no turn begins full", async (t) => {
  // A provider that counts 2.6 characters a token, as Claude did in that chat.
  const { engine } = setup(t, { window: 64_000, ratio: 0.65, images: true, script: reads(2) });
  const chat = engine.createChat();
  const picture = await engine.addDraftAttachment(chat.id, {
    filename: "a.png",
    bytes: png(64, 64),
  });
  await engine.send(chat.id, "Look at this.", "r", { attachmentIds: [picture.id] });
  await engine.whenIdle();
  const [first] = replies(engine, chat.id);
  assert.deepEqual(
    first.metrics.media,
    [picture.id],
    "the reply says which pictures its request held",
  );
  for (let i = 0; i < 12; i++) {
    await engine.send(chat.id, `Question ${i}. ${filler(9_000, "more ")}`, "r");
    await engine.whenIdle();
  }
  const all = replies(engine, chat.id);
  assert.ok(
    all.some((r) => r.metrics.compactorCalls > 0),
    "it folded",
  );
  assert.equal(all.length, 13, "no turn was cut short and continued");
  for (const r of all)
    assert.ok(r.metrics.startTokens < softBudgetTokens(64_000), String(r.metrics.startTokens));
});

/** Every turn begins over the soft budget, whatever is folded: the tool definitions alone weigh that much to this provider. */
const alwaysFull = (t, engineOptions) =>
  setup(t, { window: 32_000, ratio: 0.2, script: reads(9), engineOptions });

test("P4: a chat that begins full with nothing left to fold stops after two turns and says why", async (t) => {
  const { engine } = alwaysFull(t);
  const chat = engine.createChat();
  await engine.send(chat.id, "Please read the notes.", "r");
  await engine.whenIdle();
  const all = replies(engine, chat.id);
  assert.deepEqual(
    all.map((r) => r.metrics.checkpoint),
    [true, true],
  );
  for (const r of all)
    assert.ok(
      r.metrics.startTokens >= softBudgetTokens(32_000) - 750,
      String(r.metrics.startTokens),
    );
  assert.doesNotMatch(all[0].content, /JAI stopped here/);
  assert.match(
    all[1].content,
    /JAI stopped here: this conversation already fills its context limit/,
  );
  assert.equal(checkpointEvents(engine, chat.id), 1);
  // The next message starts a chain of its own, and still gives one turn, not five.
  await engine.send(chat.id, "And now?", "r");
  await engine.whenIdle();
  assert.equal(replies(engine, chat.id).length, 3);
  assert.equal(checkpointEvents(engine, chat.id), 1);
});

test("P5: after a turn that began full, recent turns that fill the line by themselves are folded too, and the work goes on", async (t) => {
  const { engine } = setup(t, { window: 32_000, script: reads(3) });
  const chat = engine.createChat();
  // One turn, and recent for the next two, so nothing folds it until a turn has begun full and ended after one step.
  seed(engine, chat.id, 1, { replyChars: 74_000 });
  await engine.send(chat.id, "Please read the notes three times.", "r");
  await engine.whenIdle();
  const all = replies(engine, chat.id);
  assert.deepEqual(
    all.map((r) => [r.metrics.checkpoint ?? false, r.metrics.compactorCalls > 0]),
    [
      [true, false],
      [false, true],
    ],
  );
  assert.ok(all[1].content.endsWith("All reads done."));
});

test("P6: a request that fills the line by itself is folded when its turn goes on, and the checkpoint it goes on from stays word for word", async (t) => {
  const { engine, seen } = setup(t, { window: 32_000, script: reads(3) });
  const chat = engine.createChat();
  await engine.send(chat.id, `Read the notes. ${filler(76_000, "spec ")}`, "r");
  await engine.whenIdle();
  const all = replies(engine, chat.id);
  assert.deepEqual(
    all.map((r) => r.metrics.checkpoint ?? false),
    [true, false],
  );
  const sent = seen.requests[1].messages;
  assert.ok(hasSummary(sent));
  assert.ok(
    sent.some((m) => m.role === "assistant" && m.content === all[0].content),
    "the checkpoint is in the next request as it was written",
  );
});

/** A chat that starts an agent; `full` says whose requests always begin over the budget. */
const withAgent = (t, full) =>
  setup(t, {
    window: 32_000,
    // The weights that put each one's first request over the soft budget and under the hard one.
    ratio: ({ messages }) =>
      isAgent(messages) !== (full === "agent") ? 1 : full === "agent" ? 0.085 : 0.2,
    script: ({ request, round, final }) => {
      if (isAgent(request.messages))
        return final || full !== "agent"
          ? { text: "Read.\nEvidence: the notes\nOutcome: completed" }
          : { text: `Reading ${round}.`, calls: [readFile(`a${round}`)] };
      if (round === 0 && lastText(request.messages).startsWith("Start an agent"))
        return {
          text: "Starting an agent.",
          calls: [
            {
              id: "s1",
              name: "agent_start",
              arguments: { brief: "Read the notes", acceptance: "The notes are read." },
            },
          ],
        };
      return final || full === "agent"
        ? { text: "Noted." }
        : { text: `Looking ${round}.`, calls: [readFile(`p${round}`)] };
    },
  });

test("P7: an agent that always begins full is reported blocked after two turns, with the reason", async (t) => {
  const { engine } = withAgent(t, "agent");
  const chat = engine.createChat();
  await engine.send(chat.id, "Start an agent to read the notes.", "r");
  await engine.whenIdle();
  const agent = engine.db
    .prepare("SELECT id,outcome,outcome_evidence AS evidence FROM chats WHERE role='agent'")
    .get();
  assert.equal(replies(engine, agent.id).length, 2);
  assert.equal(checkpointEvents(engine, agent.id), 1);
  assert.equal(agent.outcome, "blocked");
  assert.match(agent.evidence, /JAI stopped here/);
  const reports = engine.db
    .prepare("SELECT count(*) AS n FROM events WHERE chat_id=? AND kind='agent_reply'")
    .get(chat.id).n;
  assert.equal(reports, 1);
});

test("P8: a chat that always begins full takes one turn for an agent's report and does not restart itself", async (t) => {
  const { engine } = withAgent(t, "chat");
  const chat = engine.createChat();
  await engine.send(chat.id, "Start an agent to read the notes.", "r");
  await engine.whenIdle();
  const all = replies(engine, chat.id);
  const woken = engine.db
    .prepare("SELECT count(*) AS n FROM events WHERE chat_id=? AND kind='agent_reply'")
    .get(chat.id).n;
  assert.equal(woken, 1, "the agent reported");
  assert.equal(checkpointEvents(engine, chat.id), 1, "only the first full turn went on by itself");
  assert.ok(all.length <= 3, `${all.length} turns`);
  assert.match(all.at(-1).content, /JAI stopped here/);
});

test("C1: a request that fills the context twice ends with its answer, each time going on from what it wrote down", async (t) => {
  const { engine, workspace } = setup(t, {
    window: 32_000,
    script: ({ request, round, final }) => {
      const turn = request.messages.filter(
        (m) => m.role === "assistant" && m.content.includes("Checkpoint: part"),
      ).length;
      if (final) return { text: `Checkpoint: part ${turn + 1} is read.` };
      if (turn === 2 && round === 1) return { text: "All three parts are read." };
      return { text: `Looking ${round}. `, calls: [readFile(`t${turn}r${round}`)] };
    },
  });
  const chat = engine.createChat();
  // A chat with no folder works in its own scratch folder.
  mkdirSync(join(workspace, chat.id), { recursive: true });
  writeFileSync(join(workspace, chat.id, "notes.txt"), filler(14_000, "a line of the notes.\n"));
  await engine.send(chat.id, "Read everything.", "r");
  await engine.whenIdle();
  const all = replies(engine, chat.id);
  // The reply says where its checkpoint begins, after what the model said while it worked.
  assert.deepEqual(
    all.map(({ content, metrics: m }) => [
      m.continued ?? false,
      content.slice(0, m.checkpointAt ?? 0).startsWith("Looking 0."),
      content.slice(m.checkpointAt ?? 0).trim(),
    ]),
    [
      [true, true, "Checkpoint: part 1 is read."],
      [true, true, "Checkpoint: part 2 is read."],
      [false, false, "Looking 0. \n\nAll three parts are read."],
    ],
  );
});
