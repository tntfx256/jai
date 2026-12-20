import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";

const dbPath = () => join(mkdtempSync(join(tmpdir(), "jai-compaction-")), "chats.sqlite");
const big = {
  id: "acct:big",
  provider: "fake",
  model: "big",
  identity: "acct",
  contextWindow: 4000,
  efforts: ["low", "high"],
  defaultEffort: "high",
};
const small = {
  id: "acct:small",
  provider: "fake",
  model: "small",
  identity: "acct",
  contextWindow: 4000,
  efforts: ["low", "medium"],
  defaultEffort: "medium",
};
const other = {
  id: "other:small",
  provider: "fake",
  model: "small",
  identity: "other",
  contextWindow: 4000,
};
const isCompaction = (request) =>
  request.messages.at(-1).content.startsWith("Summarize the historical source");
// Enough long turns to pass 65% of a 4,000-token window.
async function fill(engine, chat, turns = 5) {
  for (let i = 0; i < turns; i++)
    await engine.send(chat.id, `question ${i} ` + "x".repeat(2400), "fake:big");
}

test("a summary is saved as soon as it is written, so a turn that then fails does not pay for it twice", async () => {
  let failNext = false;
  const compactions = [];
  const engine = new FixtureChatEngine({
    dbPath: dbPath(),
    routes: [big],
    retriever: null,
    transport: {
      run: async (request) => {
        if (isCompaction(request)) {
          compactions.push(request);
          return "the summary";
        }
        if (failNext) {
          failNext = false;
          throw new Error("Service failed");
        }
        return "answer " + "y".repeat(2400);
      },
    },
  });
  const chat = engine.createChat("c");
  await fill(engine, chat, 3);
  assert.equal(compactions.length, 0);
  failNext = true;
  await assert.rejects(
    engine.send(chat.id, "question 3 " + "x".repeat(2400), "fake:big"),
    /Service failed/,
  );
  const afterFailure = compactions.length;
  assert.ok(afterFailure >= 1, "the failing turn compacted");
  const stored = engine.getChat(chat.id);
  assert.equal(stored.summary, "the summary");
  assert.ok(stored.compactedThrough);
  assert.ok(
    compactions
      .slice(0, afterFailure)
      .some((r) => r.messages.some((m) => m.content.includes("question 0 "))),
  );
  // The next turn starts from the stored summary: what it folds builds on that summary and never reads the folded turns again.
  await engine.send(chat.id, "short follow-up", "fake:big");
  const later = compactions.slice(afterFailure);
  assert.ok(later.length >= 1);
  assert.ok(
    later.every((r) => r.messages.some((m) => m.content === "Previous summary:\nthe summary")),
  );
  assert.ok(later.every((r) => !r.messages.some((m) => m.content.includes("question 0 "))));
  await engine.whenIdle();
  engine.close();
});

test("compactionModel names a cheaper model of the same account, at its lowest effort; the turn stays on its own model", async () => {
  const seen = [];
  const engine = new FixtureChatEngine({
    dbPath: dbPath(),
    routes: [big, small, other],
    retriever: null,
    transport: {
      run: async (request) => {
        seen.push({
          compaction: isCompaction(request),
          id: request.route.id,
          effort: request.route.effort,
        });
        return isCompaction(request) ? "summary" : "answer " + "y".repeat(2400);
      },
    },
  });
  assert.equal(engine.getSettings().compactionModel, null);
  engine.setSetting("compactionModel", "fake:small");
  assert.throws(() => engine.setSetting("compactionModel", "not a model"), /Invalid setting/);
  const chat = engine.createChat("c");
  await fill(engine, chat);
  const compactions = seen.filter((s) => s.compaction),
    answers = seen.filter((s) => !s.compaction);
  assert.ok(compactions.length >= 1);
  assert.ok(
    compactions.every((s) => s.id === "acct:small" && s.effort === "low"),
    JSON.stringify(compactions),
  );
  assert.ok(answers.every((s) => s.id === "acct:big"));
  await engine.whenIdle();
  engine.close();
});

test("without the setting, with a model the account does not offer, or when the cheaper model fails, the turn's own model writes the summary", async () => {
  for (const [setting, routes, failSmall] of [
    [null, [big, small], false],
    ["fake:small", [big, other], false],
    ["fake:small", [big, small], true],
  ]) {
    const seen = [];
    const engine = new FixtureChatEngine({
      dbPath: dbPath(),
      routes,
      retriever: null,
      transport: {
        run: async (request) => {
          if (isCompaction(request)) {
            seen.push(request.route.id);
            if (failSmall && request.route.id === "acct:small") throw new Error("small is down");
            return "summary";
          }
          return "answer " + "y".repeat(2400);
        },
      },
    });
    if (setting) engine.setSetting("compactionModel", setting);
    const chat = engine.createChat("c");
    await fill(engine, chat);
    assert.ok(seen.includes("acct:big"), JSON.stringify([setting, seen]));
    assert.equal(seen.includes("acct:small"), failSmall);
    assert.equal(engine.getChat(chat.id).summary, "summary");
    await engine.whenIdle();
    engine.close();
  }
});

test("routes that do not say whose account they are never share a compaction model", async () => {
  // Same provider, no identity on either: nothing says they are one account, so the cheaper model is not used.
  const anonBig = { ...big, id: "a:big", identity: undefined },
    anonSmall = { ...small, id: "b:small", identity: undefined };
  const labelled = [
    { ...anonBig, account: "Work" },
    { ...anonSmall, account: "Work" },
  ];
  for (const routes of [[anonBig, anonSmall], labelled]) {
    const seen = [];
    const engine = new FixtureChatEngine({
      dbPath: dbPath(),
      routes,
      retriever: null,
      transport: {
        run: async (request) => {
          if (isCompaction(request)) {
            seen.push(request.route.id);
            return "summary";
          }
          return "answer " + "y".repeat(2400);
        },
      },
    });
    engine.setSetting("compactionModel", "fake:small");
    await fill(engine, engine.createChat("c"));
    assert.ok(seen.length >= 1);
    assert.ok(
      seen.every((id) => id === "a:big"),
      JSON.stringify(seen),
    );
    await engine.whenIdle();
    engine.close();
  }
});
