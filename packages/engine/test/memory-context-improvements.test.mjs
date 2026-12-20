import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalRetriever, encodeVector, decodeVector } from "../src/index.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { ContextManager } from "../../plugins/context/src/context.ts";
import { createLearnedMemoryV3, memorySystems } from "../../plugins/memory/src/memory.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";
import { bm25Recall, bm25SearchMemory, createHybridRecall } from "../../plugin-api/src/recall.ts";
import { formatMaskedToolResult, runRounds } from "../src/rounds.ts";
import { splitLessonTrigger } from "../../plugins/memory/src/lessons.ts";
import { PERSONAL_STORE } from "../../plugins/memory/src/learned-store.ts";
import { runAgent } from "./memory-fixture.mjs";

const route = {
  id: "one",
  provider: "test",
  account: "A",
  model: "model",
  contextWindow: 200_000,
  efforts: ["low", "high"],
};
const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });

test("C1: Tier-1 proactive batch observation masking fires once stale outputs reach threshold without masking every round", async () => {
  const roundsStored = [];
  const maskedIds = new Set();
  const maskCalls = [];
  let step = 0;
  const steps = Array.from({ length: 8 }, (_, i) => ({
    calls: [{ id: `c${i}`, name: "bash", arguments: { command: `step ${i}` } }],
  })).concat([{ text: ["All 8 rounds finished."] }]);

  const session = {
    size: 2000,
    contextWindow: 50_000,
    async send({ onText }) {
      const cur = steps[step++];
      for (const t of cur.text ?? []) onText(t);
      return { calls: cur.calls ?? [], chars: 20 };
    },
    results(list) {
      roundsStored.push(list.map((r) => ({ ...r })));
    },
    maskableChars(keep) {
      const cutoff = roundsStored.length - Math.max(0, keep);
      if (cutoff <= 0) return 0;
      let total = 0;
      for (let i = 0; i < cutoff; i++) {
        for (const r of roundsStored[i]) {
          if (maskedIds.has(r.call.id)) continue;
          const stub = formatMaskedToolResult({
            name: r.call.name,
            callId: r.call.id,
            content: r.content,
            isError: r.isError,
          });
          if (stub.length < r.content.length) total += r.content.length - stub.length;
        }
      }
      return total;
    },
    maskObservations(keep) {
      maskCalls.push({ round: roundsStored.length, keep });
      const cutoff = roundsStored.length - Math.max(0, keep);
      if (cutoff <= 0) return 0;
      let reclaimed = 0;
      for (let i = 0; i < cutoff; i++) {
        for (const r of roundsStored[i]) {
          if (maskedIds.has(r.call.id)) continue;
          const stub = formatMaskedToolResult({
            name: r.call.name,
            callId: r.call.id,
            content: r.content,
            isError: r.isError,
          });
          if (stub.length < r.content.length) {
            reclaimed += r.content.length - stub.length;
            r.content = stub;
          }
          maskedIds.add(r.call.id);
        }
      }
      return reclaimed;
    },
  };

  const tools = {
    definitions: [{ name: "bash", description: "bash", inputSchema: { type: "object" } }],
    call: async ({ id }) => ({ content: `${id}:` + "x".repeat(15_000), isError: false }),
  };

  const out = await runRounds(session, {
    tools,
    proactiveKeepRecentRounds: 4,
    proactiveMaskMinChars: 40_000,
    proactiveMinBudgetShare: 0.5,
  });
  assert.equal(out, "All 8 rounds finished.");
  // Batched: fired once (not on every round!) once budget pressure crossed 50% of soft budget (65k chars on 50k window).
  assert.equal(maskCalls.length, 1);
  assert.equal(maskCalls[0].keep, 3);
  assert.match(roundsStored[0][0].content, /^\[Output of bash \(c0,/);
  assert.match(roundsStored[2][0].content, /^\[Output of bash \(c2,/);
  assert.match(roundsStored[7][0].content, /^c7:x+/);

  // On a huge 200k window where 8x15k = 120k is well below 50% of soft budget (260k), Tier-1 stays off.
  let hugeMasks = 0;
  let hugeStep = 0;
  const hugeSession = {
    size: 2000,
    contextWindow: 200_000,
    async send({ onText }) {
      const cur = steps[hugeStep++];
      for (const t of cur.text ?? []) onText(t);
      return { calls: cur.calls ?? [], chars: 20 };
    },
    results() {},
    maskableChars: () => 80_000,
    maskObservations: () => {
      hugeMasks++;
      return 80_000;
    },
  };
  await runRounds(hugeSession, {
    tools,
    proactiveKeepRecentRounds: 4,
    proactiveMaskMinChars: 40_000,
    proactiveMinBudgetShare: 0.5,
  });
  assert.equal(hugeMasks, 0);
});

/** A masking session in the shape of C1's, which honours `retain` and `keepRetained` as an adapter does and records how it was asked. */
function maskingSession({ contextWindow, size = 2000, steps }) {
  const stored = [],
    masked = new Set(),
    maskCalls = [],
    estimateOptions = [];
  let step = 0;
  const reclaimable = (keep, options, mask) => {
    const cutoff = stored.length - Math.max(0, keep);
    let total = 0;
    for (let i = 0; i < Math.max(0, cutoff); i++) {
      for (const r of stored[i]) {
        if (options?.keepRetained && r.retain) continue;
        if (masked.has(r.call.id)) continue;
        const stub = formatMaskedToolResult({
          name: r.call.name,
          callId: r.call.id,
          content: r.content,
          isError: r.isError,
        });
        if (stub.length < r.content.length) {
          total += r.content.length - stub.length;
          if (mask) r.content = stub;
        }
        if (mask) masked.add(r.call.id);
      }
    }
    return total;
  };
  const session = {
    size,
    contextWindow,
    async send({ final, onText }) {
      const cur = final ? { text: ["Checkpoint: stopped."] } : steps[step++];
      for (const t of cur.text ?? []) onText(t);
      return { calls: cur.calls ?? [], chars: cur.chars ?? 20 };
    },
    results(list, { checkpoint }) {
      stored.push(list.map((r) => ({ ...r })));
      session.checkpoint = checkpoint;
    },
    maskableChars(keep, options) {
      estimateOptions.push(options);
      return reclaimable(keep, options, false);
    },
    maskObservations(keep, options) {
      maskCalls.push({ round: stored.length, keep, options });
      return reclaimable(keep, options, true);
    },
  };
  return { session, stored, maskCalls, estimateOptions };
}
const skillTools = (bashChars, pageChars = 15_000) => ({
  definitions: [
    { name: "bash", description: "bash", inputSchema: { type: "object" } },
    { name: "skill_read", description: "skill", inputSchema: { type: "object" }, retain: true },
  ],
  call: async ({ id, name }) => ({
    content: `${id}:` + "x".repeat(name === "skill_read" ? pageChars : bashChars),
    isError: false,
  }),
});
/** Rounds of one tool each: the pages of a skill (a cursor picks the page, and the first call has none) or bash. */
const rounds = (...groups) =>
  groups.flatMap(([name, count]) =>
    Array.from({ length: count }, (_, i) => ({
      calls: [
        {
          id: `${name === "skill_read" ? "p" : "b"}${i}`,
          name,
          arguments:
            name === "skill_read"
              ? { name: "demo", ...(i ? { cursor: `c${i}` } : {}) }
              : { command: "ls" },
        },
      ],
    })),
  );
const plainStub = (r) =>
  /^\[Output of (skill_read|bash) \((p|b)\d+, \d+ chars\) masked to save context\.\]$/.test(
    r.content,
  );

test("C1b: Tier-1 masking leaves retained v2 skill pages alone and is never triggered by them; an exhausted context masks them last, with the plain stub", async () => {
  // 100,000-token window: soft = 260k, so Tier 1 arms at 130k.
  // Five 15k skill pages, then eight 15k bash rounds: the stale bash outputs trip the threshold; the pages beside them must not be touched.
  const mixed = maskingSession({
    contextWindow: 100_000,
    steps: [...rounds(["skill_read", 5], ["bash", 8]), { text: ["Read and ran."] }],
  });
  assert.equal(
    await runRounds(mixed.session, {
      tools: skillTools(15_000),
      proactiveKeepRecentRounds: 4,
      proactiveMaskMinChars: 40_000,
      proactiveMinBudgetShare: 0.5,
    }),
    "Read and ran.",
  );
  assert.ok(
    mixed.maskCalls.length >= 1,
    "stale bash output past the threshold is still masked by Tier 1",
  );
  assert.ok(
    mixed.maskCalls.every((c) => c.keep === 3 && c.options?.keepRetained === true),
    JSON.stringify(mixed.maskCalls),
  );
  assert.ok(mixed.estimateOptions.every((o) => o?.keepRetained === true));
  const pages = mixed.stored.slice(0, 5).map(([r]) => r);
  assert.ok(
    pages.every((r) => r.retain === true && r.content.startsWith(`${r.call.id}:x`)),
    "a retained page was masked",
  );
  const bash = mixed.stored.slice(5).map(([r]) => r);
  assert.ok(bash.every((r) => r.retain === undefined));
  assert.match(bash[0].content, /^\[Output of bash \(b0, \d+ chars\) masked to save context\.\]$/);
  assert.match(bash.at(-1).content, /^b7:x+/);

  // Pages alone, ten of them past the arming size, would have counted for 80k at the old rule and trigger nothing now.
  const only = maskingSession({
    contextWindow: 100_000,
    steps: [...rounds(["skill_read", 10], ["bash", 2]), { text: ["Read."] }],
  });
  assert.equal(
    await runRounds(only.session, {
      tools: skillTools(100),
      proactiveKeepRecentRounds: 4,
      proactiveMaskMinChars: 64_000,
    }),
    "Read.",
  );
  assert.ok(
    only.estimateOptions.length > 0 && only.estimateOptions.every((o) => o?.keepRetained === true),
  );
  assert.equal(only.maskCalls.length, 0);
  assert.ok(only.stored.slice(0, 10).every(([r]) => r.content.startsWith(`${r.call.id}:x`)));
  assert.ok(
    only.session.maskableChars(3) >= 64_000,
    "without keepRetained these pages would have tripped Tier 1",
  );

  // An exhausted context (a 40,000-token window, 104k units, with 30k the turn began with) masks what is not retained first: three pages and eight
  // bash rounds of 8k fill it, the older bash outputs are enough to free, and the pages stay whole.
  const late = maskingSession({
    contextWindow: 40_000,
    size: 30_000,
    steps: [...rounds(["skill_read", 3], ["bash", 8]), { text: ["Done."] }],
  });
  assert.equal(await runRounds(late.session, { tools: skillTools(8000) }), "Done.");
  assert.ok(
    late.maskCalls.length >= 1 && late.maskCalls.every((c) => c.options?.keepRetained === true),
    JSON.stringify(late.maskCalls),
  );
  assert.ok(
    late.stored.slice(0, 3).every(([r]) => r.content.startsWith(`${r.call.id}:x`)),
    "a page was masked while masking what is not retained freed enough",
  );
  assert.ok(late.stored.slice(3).filter(([r]) => plainStub(r)).length >= 3);

  // When that is not enough, the pages that fell out of the kept rounds are masked too, with the stub any result gets, and the turn goes on: eleven
  // pages of 8k fill the window by the ninth, and nothing but pages can be freed.
  const last = maskingSession({
    contextWindow: 40_000,
    size: 30_000,
    steps: [...rounds(["skill_read", 11]), { text: ["Read all."] }],
  });
  assert.equal(await runRounds(last.session, { tools: skillTools(100, 8000) }), "Read all.");
  assert.ok(!last.session.checkpoint);
  assert.ok(
    last.maskCalls.some((c) => c.options === undefined),
    "the retained pass never ran",
  );
  const masked = last.stored.flat().filter(plainStub);
  assert.ok(masked.length >= 5, `${masked.length} pages masked`);
  assert.ok(
    masked.every((r) => last.stored.flat().indexOf(r) < 9),
    "a page of the newest rounds was masked",
  );
  assert.match(last.stored.at(-1)[0].content, /^p10:x+/);

  // A read too big for the budget (twelve pages, 180k characters, at a 24,000-token window) is read to its end, whatever the masking: all twelve
  // pages arrive with the plain stubs on those that fell out, as on main.
  const big = maskingSession({
    contextWindow: 24_000,
    size: 30_000,
    steps: [...rounds(["skill_read", 12]), { text: ["Read all."] }],
  });
  assert.equal(await runRounds(big.session, { tools: skillTools(100) }), "Read all.");
  assert.equal(big.stored.length, 12);
  assert.ok(!big.session.checkpoint);
  assert.ok(big.stored.flat().filter(plainStub).length >= 6);
});

test("C2: mid-session memory_write freezes stable prefix across turns and delivers delta in volatile tail", async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-c2-cache-")));
  const home = path.join(dir, "home");
  await fs.mkdir(path.join(home, ".agents", "memories"), { recursive: true });
  await fs.writeFile(path.join(home, ".agents", "memories", "style.md"), "Keep answers concise.\n");
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  const requests = [];
  let turn = 0;
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    memory: memorySystems["learned-v3"],
    transport: {
      run: async ({ messages, tools }) => {
        requests.push({ messages, tools: tools.definitions.map((d) => d.name) });
        if (turn === 0) {
          turn++;
          await call(tools, "memory_write", "w1", {
            op: "add",
            name: "deploy-day",
            text: "Deploys run on Tuesdays.",
            reason: "User said so.",
          });
          await call(tools, "memory_write", "w2", {
            op: "add",
            name: "staging-vpc",
            text: "Staging lives in vpc-42.",
            reason: "User said so.",
          });
          return "Saved both.";
        }
        return "Done.";
      },
    },
  });
  t.after(async () => {
    await engine.shutdown();
    engine.close();
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  engine.learned.create({
    storeId: PERSONAL_STORE,
    kind: "memory",
    name: "region",
    text: "Primary region is eu-central-1.",
    author: "user",
  });
  const chat = engine.createChat("C2");
  await engine.send(chat.id, "Remember deploy day and staging vpc.", route.id);
  await engine.send(chat.id, "What else should we verify?", route.id);

  assert.equal(requests.length, 2);
  // Tool schemas remained identical across Turn 1 and Turn 2.
  assert.deepEqual(requests[0].tools, requests[1].tools);
  // Stable prefix blocks before the first user message stayed byte-for-byte identical.
  const stable0 = requests[0].messages.slice(
    0,
    requests[0].messages.findIndex((m) => m.role === "user"),
  );
  const stable1 = requests[1].messages.slice(
    0,
    requests[1].messages.findIndex((m) => m.role === "user"),
  );
  assert.deepEqual(stable1, stable0);
  assert.ok(stable0.some((m) => m.content.includes("region")));
  // Mid-session memory updates arrived in the volatile tail after the latest user message.
  const tail1 = requests[1].messages.slice(
    requests[1].messages.findLastIndex((m) => m.role === "user") + 1,
  );
  const delta = tail1.find((m) => m.content.startsWith("Memory updates in this session"));
  assert.ok(delta, "expected volatile memory delta block");
  assert.match(delta.content, /\+ memory deploy-day:/);
  assert.match(delta.content, /\+ memory staging-vpc:/);
});

test("C3: single-chunk first compaction skips redundant retrieve() and token-budgeted recent window preserves active turn behind tiny acks", async () => {
  let retrieveCalls = 0;
  let compactRelated;
  const cm = new ContextManager({ contextWindow: 10_000, recentTurns: 1 });
  // Older turn is <= sourceCap (4,000 chars) so first compaction runs in a single chunk while total > 65% trigger (26,000 chars).
  const msgs = [
    { id: "u1", role: "user", status: "complete", content: "topic ".repeat(250) },
    { id: "a1", role: "assistant", status: "complete", content: "answer ".repeat(250) },
    {
      id: "u2",
      role: "user",
      status: "complete",
      content: "latest question " + "detail ".repeat(3500),
    },
  ];
  await cm.prepare({
    messages: msgs,
    route: { id: "r", provider: "test", model: "m", contextWindow: 10_000 },
    chatId: "c1",
    retriever: {
      retrieve: async () => {
        retrieveCalls++;
        return { backend: "test", messages: [{ id: "u1", role: "user", content: "topic" }] };
      },
    },
    compactor: {
      compact: async (x) => {
        compactRelated = x.relevant;
        return "## Goal & Constraints\n- topic\n## Files & Artifacts\n- none\n## Decisions & Evidence\n- none\n## Failed Attempts / Avoid\n- none\n## Current State & Next Step\n- continue";
      },
    },
  });
  assert.equal(retrieveCalls, 0);
  assert.deepEqual(compactRelated, []);

  // Token-budgeted recent window: 3 tiny ack turns ("ok", "yes", "next") do not fold a real recent working turn.
  const cmBudget = new ContextManager({
    contextWindow: 12_000,
    recentTurns: 3,
    recentBudgetRatio: 0.15,
  });
  let compactedSource = "";
  const ackMsgs = [
    { id: "old-u", role: "user", status: "complete", content: "background ".repeat(3500) },
    { id: "old-a", role: "assistant", status: "complete", content: "history ".repeat(3500) },
    {
      id: "work-u",
      role: "user",
      status: "complete",
      content: "REAL_WORKING_SPEC: keep this active " + "spec ".repeat(200),
    },
    { id: "work-a", role: "assistant", status: "complete", content: "Drafted spec." },
    { id: "ack1", role: "user", status: "complete", content: "ok" },
    { id: "ack1a", role: "assistant", status: "complete", content: "sure" },
    { id: "ack2", role: "user", status: "complete", content: "yes" },
    { id: "ack2a", role: "assistant", status: "complete", content: "done" },
    { id: "ack3", role: "user", status: "complete", content: "next" },
  ];
  const res = await cmBudget.prepare({
    messages: ackMsgs,
    route: { id: "r", provider: "test", model: "m", contextWindow: 12_000 },
    chatId: "c2",
    compactor: {
      compact: async (x) => {
        compactedSource += x.messages[0].content;
        return "## Goal & Constraints\n- bg\n## Files & Artifacts\n- none\n## Decisions & Evidence\n- none\n## Failed Attempts / Avoid\n- none\n## Current State & Next Step\n- continue";
      },
    },
  });
  assert.ok(
    !compactedSource.includes("REAL_WORKING_SPEC"),
    "working turn should stay active behind tiny ack turns",
  );
  assert.ok(res.messages.some((m) => m.content.includes("REAL_WORKING_SPEC")));
});

test("C4: LocalRetriever stores Float32 BLOBs, reads legacy JSON vectors, and filters off-topic cosine noise", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE chats(id TEXT PRIMARY KEY)");
  db.prepare("INSERT INTO chats(id) VALUES('c1')").run();
  const vecFor = (t) =>
    /database|postgres|pool/i.test(t)
      ? [0.99, 0.08, 0.05]
      : /holiday|travel/i.test(t)
        ? [0.08, 0.99, 0.05]
        : [0.05, 0.08, 0.99];
  const embedder = {
    embedMany: (texts) =>
      texts.map((t) => ({ backend: "macos-natural-language:en", vector: vecFor(t) })),
    embed: (t) => ({ backend: "macos-natural-language:en", vector: vecFor(t) }),
  };
  const retriever = new LocalRetriever(db, { embeddings: embedder, maxTurns: 1 });
  const msgs = [
    {
      id: "m1",
      role: "user",
      content: "Postgres database connection pooling settings",
      status: "complete",
    },
    { id: "m2", role: "assistant", content: "Set pool max to 20.", status: "complete" },
  ];
  await retriever.index("c1", msgs);

  // Stored as binary Float32Array BLOB (Uint8Array), not JSON text.
  const row = db.prepare("SELECT vector FROM chunk_embeddings WHERE message_id='m1'").get();
  assert.ok(row.vector instanceof Uint8Array);
  assert.equal(row.vector.byteLength, 12);
  assert.equal(decodeVector(encodeVector([1, 2, 3])).length, 3);

  // Off-topic query with cosine ~0.16 < 0.30 returns empty (no noisy injection).
  const off = await retriever.retrieve({
    chatId: "c1",
    messages: msgs,
    focus: "holiday travel plans",
  });
  assert.deepEqual(off.messages, []);

  // Legacy JSON-text vector row still decodes cleanly and matches on-topic queries.
  db.prepare("UPDATE chunk_embeddings SET vector=? WHERE message_id='m1'").run(
    JSON.stringify([0.99, 0.08, 0.05]),
  );
  const on = await retriever.retrieve({ chatId: "c1", messages: msgs, focus: "postgres pooling" });
  assert.equal(on.messages[0].content, "Postgres database connection pooling settings");
  db.close();
});

test("M1 & M4: learned@3 suppresses unrelated/chronically-unused lessons, gates low-signal reflections, and surfaces existing_playbook for edits", async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-m1-m4-")));
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  const reflectionRequests = [];
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry: registry,
    memory: memorySystems["learned-v3"],
    reflectChats: true,
    transport: {
      run: async ({ purpose, tools, messages }) => {
        if (purpose === "reflection") {
          reflectionRequests.push(messages);
          const payload = JSON.parse(messages[1].content.replace(/^The turn, as JSON data:\n/, ""));
          const existing = payload.existing_playbook?.[0];
          if (existing) {
            return JSON.stringify({
              verdicts: [],
              ops: [
                {
                  op: "edit",
                  id: existing.id,
                  base_rev: existing.rev,
                  text: "When migrating SQLite schemas, run PRAGMA foreign_key_check and verify journal mode.",
                  scope: "lasting",
                  evidence: "#1",
                },
              ],
            });
          }
          return JSON.stringify({ verdicts: [], ops: [] });
        }
        const user = messages.findLast((m) => m.role === "user")?.content ?? "";
        if (user.includes("trigger-error")) {
          await call(tools, "bash", "b1", { command: "exit 1" });
          return "Fixed SQLite migration check.\nEvidence: ran foreign_key_check\nOutcome: completed";
        }
        await call(tools, "bash", "b2", { command: "echo ok" });
        return "Done.\nEvidence: printed ok\nOutcome: completed";
      },
    },
  });
  t.after(async () => {
    await engine.shutdown();
    engine.close();
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  engine.setSetting("learnFromWork", true);
  engine.setSetting("useLessons", true);
  const pid = PERSONAL_STORE;

  assert.deepEqual(
    splitLessonTrigger("When migrating SQLite schemas, run PRAGMA foreign_key_check."),
    {
      trigger: "migrating SQLite schemas",
      body: "run PRAGMA foreign_key_check.",
    },
  );

  const sqlLesson = engine.learned.create({
    storeId: pid,
    kind: "lesson",
    text: "When migrating SQLite schemas, run PRAGMA foreign_key_check.",
    author: "model",
  });
  const noisyLesson = engine.learned.create({
    storeId: pid,
    kind: "lesson",
    text: "Always check the output format and verify the code before finishing.",
    author: "model",
  });
  for (let i = 0; i < 5; i++) {
    engine.db
      .prepare(
        "INSERT INTO learned_uses(item_id,rev,turn_id,verdict,evidence,outcome_source) VALUES(?,?,?,?,?,?)",
      )
      .run(noisyLesson.id, noisyLesson.rev, `u-${i}`, "unused", null, "verified");
  }
  // Unrelated prompt gets 0 lessons (neither sqlLesson nor chronically unused noisyLesson).
  assert.deepEqual(
    engine.memory.selectLessons(pid, "Check the output format of the CSS button code."),
    [],
  );
  // Relevant prompt gets sqlLesson only.
  const picked = engine.memory.selectLessons(
    pid,
    "Add a SQLite schema migration and run foreign_key_check.",
  );
  assert.deepEqual(
    picked.map((l) => l.id),
    [sqlLesson.id],
  );

  // M4 selective reflection gating: clean 1-tool completion with no lessons shown skips reflection.
  const cClean = engine.createChat("Clean");
  await engine.send(cClean.id, "Print ok.", route.id);
  await engine.whenIdle();
  assert.equal(reflectionRequests.length, 0);

  // Error-recovery turn where sqlLesson was NOT shown in prompt triggers reflection, receives `existing_playbook` with sqlLesson
  // (matched from the reply), and edits it in place (rev 2, no duplicate add).
  const cErr = engine.createChat("Err");
  await engine.send(cErr.id, "trigger-error on database upgrade", route.id);
  await engine.whenIdle();
  assert.equal(reflectionRequests.length, 1);
  assert.equal(engine.learned.get(sqlLesson.id).rev, 2);
  assert.match(engine.learned.get(sqlLesson.id).text, /verify journal mode/);
});

test("M2 & M3: bm25Recall/search, hybrid multilingual embedder, timestamps, and chat_search scoping", async (t) => {
  // Hybrid embedder unlocks cross-language recall (English query -> Turkish memory).
  const crossEmbed = {
    embedMany: (texts) =>
      texts.map((t) => ({
        backend: "multilingual-test",
        vector: /rate limit|kullanım hakkı|sınır/i.test(t) ? [1, 0] : [0, 1],
      })),
    embed: (t) => ({
      backend: "multilingual-test",
      vector: /rate limit|kullanım hakkı|sınır/i.test(t) ? [1, 0] : [0, 1],
    }),
  };
  const hybrid = createHybridRecall(crossEmbed);
  const docs = [
    {
      name: "tr-limit",
      source: "tr-limit.md",
      text: "Kullanım hakkı bittiğinde hangi hesabın denendiğini günlükte göster.",
    },
    { name: "deploy", source: "deploy.md", text: "Deploy to staging before production." },
  ];
  const crossHits = await hybrid(docs, "Where do I see rate limit account attempts?", docs);
  assert.equal(crossHits[0].name, "tr-limit");

  // bm25SearchMemory returns empty on unrelated queries (no-answer precision).
  assert.deepEqual(bm25SearchMemory("lunar aquarium launch date", docs), []);
  assert.ok(bm25Recall(docs, "staging deploy production", docs).some((m) => m.name === "deploy"));

  // chat_search + timestamps on learned@3.
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-m3-history-")));
  const home = path.join(dir, "home");
  await fs.mkdir(path.join(home, ".agents", "memories"), { recursive: true });
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  let historyResult, seenRequest;
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "chats.sqlite"),
    routes: [route],
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    memory: (env) => createLearnedMemoryV3(env),
    transport: {
      run: async ({ messages, tools }) => {
        seenRequest = messages;
        const user = messages.findLast((m) => m.role === "user")?.content ?? "";
        if (user.includes("search history")) {
          historyResult = await call(tools, "chat_search", "h1", {
            query: "JWKS dual-key overlap",
          });
          return "Found earlier answer.";
        }
        if (user.includes("Forgotten"))
          return "Deleted answer omega-token-999 on JWKS dual-key overlap.";
        return "Use dual-key JWKS rotation with a 24-hour overlap window.";
      },
    },
  });
  t.after(async () => {
    await engine.shutdown();
    engine.close();
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  engine.learned.create({
    storeId: PERSONAL_STORE,
    kind: "memory",
    name: "jwks-policy",
    text: "JWKS endpoint sits at /.well-known/jwks.json.",
    author: "model",
    reach: "recall",
  });

  const [folder] = (await engine.createFolder("Auth")).folders;
  const first = engine.createChat("Auth Chat", { folderId: folder.id });
  await engine.send(first.id, "How should we rotate JWKS keys?", route.id);
  const deleted = engine.createChat("Deleted");
  await engine.send(deleted.id, "Forgotten question about JWKS dual-key overlap", route.id);
  await engine.scheduleChatDelete(deleted.id);
  const agent = await runAgent(engine, "Agent work on JWKS dual-key overlap", {
    brief: "JWKS dual-key overlap",
    starter: first.id,
  });
  await engine.whenIdle();
  assert.ok(engine.getChat(agent.chat.id).messages.length);

  const second = engine.createChat("Followup");
  // Off by default until searchPastChats is enabled.
  assert.equal(engine.getSettings().searchPastChats, false);
  engine.setSetting("searchPastChats", true);
  await engine.send(
    second.id,
    "Please search history for the JWKS endpoint and dual-key overlap.",
    route.id,
  );

  // Timestamps appear in learned@3 recalled memory attribution.
  assert.match(
    JSON.stringify(seenRequest),
    /learned memory jwks-policy \(id [0-9a-f-]+, rev 1, updated \d{4}-\d{2}-\d{2}\)/,
  );
  // chat_search found the other chat's answer, whatever folder it is in; not a deleted chat's, and not an agent's transcript.
  assert.match(historyResult.content, /24-hour overlap window/);
  assert.match(historyResult.content, /chat "Auth Chat"/);
  assert.doesNotMatch(historyResult.content, /omega-token-999|Agent work|Followup/);
  // Sanitized tool history keeps no raw past-chat excerpt.
  const calls = engine.listToolCalls(second.id);
  assert.equal(calls.find((c) => c.name === "chat_search").result, "Chat history search");
});

test("PR #921 review regressions: excerpts, stopwords, sender attribution, compaction floor, memory deletion, BM25 edge cases, and lesson safeguards", async (t) => {
  // #4: Compaction never extends cutoffTurnIdx to 0 (which would disable compaction on large pinned guides + big turn 0).
  let compacted = 0;
  const cm = new ContextManager({ contextWindow: 32_000, recentTurns: 3, recentBudgetRatio: 0.15 });
  const bigGuides = {
    guides: [{ source: "AGENTS.md", text: "g".repeat(70_000) }],
    catalog: [],
    memory: [],
    memoryCatalog: [],
  };
  const res = await cm.prepare({
    messages: [
      { id: "u1", role: "user", status: "complete", content: "first ".repeat(2500) },
      { id: "a1", role: "assistant", status: "complete", content: "reply ".repeat(2500) },
      { id: "u2", role: "user", status: "complete", content: "ok" },
      { id: "a2", role: "assistant", status: "complete", content: "done" },
      { id: "u3", role: "user", status: "complete", content: "yes" },
      { id: "a3", role: "assistant", status: "complete", content: "sure" },
      { id: "u4", role: "user", status: "complete", content: "next" },
    ],
    workspace: bigGuides,
    route: { id: "r", provider: "test", model: "m", contextWindow: 32_000 },
    chatId: "c-big",
    compactor: {
      compact: async () => {
        compacted++;
        return "## Goal & Constraints\n- ok\n## Files & Artifacts\n- none\n## Decisions & Evidence\n- none\n## Failed Attempts / Avoid\n- none\n## Current State & Next Step\n- next";
      },
    },
  });
  assert.ok(compacted >= 1, "compaction must still run instead of setting cutoff=0");
  assert.ok(res.compactedThrough);

  // #5, #7, #3: chat_search centers excerpts on matched terms, strips question stopwords, and attributes non-user events accurately.
  const db = new DatabaseSync(":memory:");
  db.exec('CREATE TABLE chats(id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT "")');
  db.exec(
    "CREATE TABLE messages(id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, role TEXT NOT NULL, sender TEXT, content TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL)",
  );
  db.prepare("INSERT INTO chats(id,title) VALUES('c1','Past')").run();
  const filler = "unrelated prose ".repeat(250);
  for (let i = 0; i < 6; i++) {
    db.prepare(
      "INSERT INTO messages(id,chat_id,role,sender,content,status,created_at) VALUES(?,'c1','assistant',NULL,?,'complete',?)",
    ).run(`m${i}`, `JWKS rotation uses a 24-hour overlap. ${filler}`, `2026-11-2${i}T10:00:00Z`);
  }
  db.prepare(
    "INSERT INTO messages(id,chat_id,role,sender,content,status,created_at) VALUES('lunch','c1','user','user','What did we decide about lunch yesterday?','complete','2026-11-21T10:00:00Z')",
  ).run();
  db.prepare(
    "INSERT INTO messages(id,chat_id,role,sender,content,status,created_at) VALUES('evt','c1','user','agent','Agent report: kubernetes ingress approved for production','complete','2026-11-22T10:00:00Z')",
  ).run();
  const retriever = new LocalRetriever(db, {
    embeddings: {
      embed: () => ({ backend: "test", vector: [1] }),
      embedMany: (ts) => ts.map(() => ({ backend: "test", vector: [1] })),
    },
  });
  const jwksHits = await retriever.searchChats({
    chatIds: ["c1"],
    query: "JWKS rotation",
    limit: 6,
    maxChars: 8000,
  });
  assert.equal(jwksHits.length, 6);
  assert.ok(
    jwksHits.every(
      (h) => h.excerpt.includes("JWKS rotation") && h.excerpt.includes("24-hour overlap"),
    ),
  );
  const k8sHits = await retriever.searchChats({
    chatIds: ["c1"],
    query: "what did we decide about kubernetes",
    limit: 6,
  });
  assert.ok(k8sHits.some((h) => h.messageId === "evt" && h.sender === "agent"));
  assert.ok(
    !k8sHits.some((h) => h.messageId === "lunch"),
    "question stopwords should not pull unrelated lunch message",
  );
  db.close();

  // #13 & #14: bm25SearchMemory finds ubiquitous "deploy" + short "CI"/"S3", and bm25Recall avoids translate->transaction false positives.
  const twenty = Array.from({ length: 20 }, (_, i) => ({
    name: `note-${i}`,
    source: `note-${i}.md`,
    text: `How to deploy service ${i} to production.`,
  }));
  twenty.push({
    name: "ci-s3",
    source: "ci-s3.md",
    text: "CI uploads build artifacts to S3 buckets.",
  });
  twenty.push({
    name: "tx",
    source: "tx.md",
    text: "Database transactions use serializable isolation.",
  });
  assert.equal(bm25SearchMemory("deploy", twenty).length, 8);
  assert.ok(bm25SearchMemory("CI", twenty).some((r) => twenty[r.key].name === "ci-s3"));
  assert.ok(bm25SearchMemory("S3", twenty).some((r) => twenty[r.key].name === "ci-s3"));
  assert.deepEqual(bm25Recall(twenty, "translate this paragraph", twenty), []);

  // #10 & #15 & #11 & #12 & Minor #1: deleted memory refreshes the stable prefix, catalogue overflow doesn't emit false removal,
  // unseen lesson retire is ignored, unknown verdicts don't silence a lesson, and migrating/migration match.
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-r921-")));
  const home = path.join(dir, "home");
  await fs.mkdir(path.join(home, ".agents", "memories"), { recursive: true });
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  const sent = [];
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    memory: memorySystems["learned-v3"],
    transport: {
      run: async ({ messages }) => {
        sent.push(messages);
        return "ok";
      },
    },
  });
  t.after(async () => {
    await engine.shutdown();
    engine.close();
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const pid = PERSONAL_STORE;
  const recallMem = engine.learned.create({
    storeId: pid,
    kind: "memory",
    name: "salary-plan",
    text: "SECRET_CATALOG_DESC should vanish when retired.",
    author: "model",
    reach: "recall",
  });
  const chat = engine.createChat("Deleted memory");
  await engine.send(chat.id, "first turn", route.id);
  assert.match(JSON.stringify(sent[0]), /SECRET_CATALOG_DESC/);
  await engine.send(chat.id, "second turn", route.id);
  assert.match(JSON.stringify(sent[1]), /SECRET_CATALOG_DESC/);
  engine.learned.retire(recallMem.id, "removed by user");
  await engine.send(chat.id, "third turn", route.id);
  assert.doesNotMatch(
    JSON.stringify(sent[2]),
    /SECRET_CATALOG_DESC/,
    "deleted memory must not remain in frozen catalogue",
  );
  assert.doesNotMatch(JSON.stringify(sent[2]), /salary-plan/);

  // #12 & Minor #1: 3 unknown verdicts do NOT silence a lesson, and "migration" matches "migrating".
  const l = engine.learned.create({
    storeId: pid,
    kind: "lesson",
    text: "When migrating SQLite schemas, check foreign keys.",
    author: "model",
  });
  for (let i = 0; i < 3; i++) {
    engine.db
      .prepare(
        "INSERT INTO learned_uses(item_id,rev,turn_id,verdict,evidence,outcome_source) VALUES(?,?,?,?,?,?)",
      )
      .run(l.id, l.rev, `unk-${i}`, "unknown", null, "verified");
  }
  assert.equal(
    engine.memory.selectLessons(pid, "Plan the SQLite schema migration carefully.").length,
    1,
  );

  // #11: retire op on an unseen existing_playbook lesson is ignored (never casts harmful vote).
  engine.transaction(() => {
    engine.memory.applyReflection(
      {
        turn_id: "t-unseen",
        store_id: pid,
        outcome: "failed",
        evidence: "boom",
        outcome_source: "verified",
        shown: "[]",
      },
      {
        verdicts: [],
        ops: [{ op: "retire", id: l.name, base_rev: l.rev, scope: "lasting", evidence: "#1" }],
      },
      {
        labels: ["#1"],
        reply: "failed",
        promptedOutcome: "failed",
        proposalIds: [],
        editableLessons: [{ id: l.id, name: l.name, rev: l.rev }],
      },
    );
  });
  assert.equal(
    engine.db
      .prepare("SELECT count(*) AS n FROM learned_uses WHERE item_id=? AND verdict='harmful'")
      .get(l.id).n,
    0,
  );
});
