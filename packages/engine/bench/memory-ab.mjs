// Head-to-head deterministic A/B benchmark of the memory & context improvements:
// compares learned@1 / learned@2 vs learned@3 (M1, M2, M3, M4) and LocalRetriever C4 metrics (no-answer precision & BLOB speed).
// Usage: node packages/engine/bench/memory-ab.mjs [--json out.json]
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalRetriever, encodeVector, decodeVector } from "../src/index.ts";
import { FixtureChatEngine } from "../test/fixtures/engine.mjs";
import { ContextManager } from "../../plugins/context/src/context.ts";
import { PERSONAL_STORE } from "@jai/memory-plugin/learned-store";
import { memorySystems } from "@jai/memory-plugin/memory";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { runRecallBaseline } from "./recall-baseline.mjs";

const route = {
  id: "bench",
  provider: "bench",
  account: "A",
  model: "scripted",
  contextWindow: 200_000,
  efforts: ["low", "high"],
};

async function benchLessonsOverTriggering() {
  const results = {};
  for (const name of ["learned", "learned-v2", "learned-v3"]) {
    const dir = mkdtempSync(join(tmpdir(), `jai-ab-lessons-${name}-`));
    try {
      const engine = new FixtureChatEngine({
        dbPath: join(dir, "chats.sqlite"),
        routes: [route],
        retriever: null,
        memory: memorySystems[name],
        transport: { run: async () => "ok" },
      });
      const store = engine.learned;
      const seeded = [
        "When migrating SQLite schemas, run PRAGMA foreign_key_check before committing the migration.",
        "When parsing CSV exports with quoted newlines, use a stateful RFC-4180 parser rather than splitting lines.",
        "When publishing npm packages, verify the tarball contents with pnpm pack --dry-run first.",
        "When debugging OAuth refresh tokens, inspect the token expiry header before retrying authentication.",
        "When running Docker container builds, pin base image digests and check layer cache invalidation.",
        "Always verify the output format and check the code before finishing the task.",
      ];
      const items = seeded.map((text) =>
        store.create({ storeId: PERSONAL_STORE, kind: "lesson", text, author: "model" }),
      );
      // Mark the generic platitude as chronically unused (5 unused verdicts, 0 helpful) to measure precision suppression.
      const generic = items.at(-1);
      for (let i = 0; i < 5; i++) {
        engine.db
          .prepare(
            "INSERT INTO learned_uses(item_id,rev,turn_id,verdict,evidence,outcome_source) VALUES(?,?,?,?,?,?)",
          )
          .run(generic.id, generic.rev, `t-unused-${i}`, "unused", null, "verified");
      }
      // Mark the first 5 domain lessons as verified helpful (2 helpful each) so they are exploited.
      for (const item of items.slice(0, 5)) {
        for (let i = 0; i < 2; i++) {
          engine.db
            .prepare(
              "INSERT INTO learned_uses(item_id,rev,turn_id,verdict,evidence,outcome_source) VALUES(?,?,?,?,?,?)",
            )
            .run(item.id, item.rev, `t-help-${item.id}-${i}`, "helpful", "#1", "verified");
        }
      }
      const relevantPrompts = [
        "Add a new SQLite schema migration and check foreign key constraints.",
        "Parse this CSV export that contains embedded quoted newlines.",
        "Prepare the npm package release and inspect the pnpm pack tarball.",
        "Debug why OAuth refresh tokens fail with an expiry error.",
        "Fix the Docker container build cache invalidation issue.",
      ];
      const unrelatedPrompts = [
        "Check the output format of the color picker CSS file and update the button code.",
        "Verify the layout alignment on the settings page and check the test results.",
        "Parse the command arguments and verify the output value in the script.",
        "Update the README wording and check all code examples for formatting.",
        "Run the lint check on the React component and verify the return value.",
        "Write a short changelog note summarizing the UI theme changes.",
      ];
      let relHits = 0,
        relChars = 0,
        unrelInjections = 0,
        unrelChars = 0,
        genericFires = 0;
      for (const prompt of relevantPrompts) {
        const picked = engine.memory.selectLessons(PERSONAL_STORE, prompt);
        if (picked.length > 0) relHits++;
        relChars += engine.memory.lessonBlock(picked).text.length;
        if (picked.some((l) => l.id === generic.id)) genericFires++;
      }
      for (const prompt of unrelatedPrompts) {
        const picked = engine.memory.selectLessons(PERSONAL_STORE, prompt);
        if (picked.length > 0) unrelInjections++;
        unrelChars += engine.memory.lessonBlock(picked).text.length;
        if (picked.some((l) => l.id === generic.id)) genericFires++;
      }
      results[name] = {
        relevantRecall: `${relHits}/${relevantPrompts.length}`,
        unrelatedFalseTriggers: `${unrelInjections}/${unrelatedPrompts.length}`,
        chronicUnusedFires: genericFires,
        unrelatedInjectedChars: unrelChars,
        totalInjectedChars: relChars + unrelChars,
      };
      engine.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return results;
}

async function benchReflectionGating() {
  const results = {};
  for (const name of ["learned", "learned-v2", "learned-v3"]) {
    const dir = mkdtempSync(join(tmpdir(), `jai-ab-reflect-${name}-`));
    try {
      let reflectionCalls = 0;
      const registry = createMacTools({ workspaceRoot: join(dir, "scratch") });
      const engine = new FixtureChatEngine({
        dbPath: join(dir, "chats.sqlite"),
        routes: [route],
        retriever: null,
        toolRegistry: registry,
        memory: memorySystems[name],
        reflectChats: true,
        transport: {
          run: async ({ purpose, tools, messages }) => {
            if (purpose === "reflection") {
              reflectionCalls++;
              return JSON.stringify({ verdicts: [], ops: [] });
            }
            const user = messages.findLast((m) => m.role === "user")?.content ?? "";
            if (user.includes("fail-tool")) {
              await tools.call({ id: "b1", name: "bash", arguments: { command: "exit 1" } });
              return "Recovered after command failure.\nEvidence: fixed error\nOutcome: completed";
            }
            if (user.includes("failed-outcome")) {
              await tools.call({ id: "b2", name: "bash", arguments: { command: "echo check" } });
              return "Could not satisfy check.\nEvidence: missing dep\nOutcome: failed";
            }
            await tools.call({ id: "b3", name: "bash", arguments: { command: "echo ok" } });
            return "Done.\nEvidence: printed ok\nOutcome: completed";
          },
        },
      });
      engine.setSetting("learnFromWork", true);
      engine.setSetting("useLessons", true);
      // 4 clean one-shot passes + 1 error-recovery pass + 1 failed turn = 6 turns total.
      const prompts = ["clean-1", "clean-2", "clean-3", "clean-4", "fail-tool", "failed-outcome"];
      for (const p of prompts) {
        const chat = engine.createChat(p);
        await engine.send(chat.id, p, route.id);
        await engine.whenIdle();
      }
      results[name] = {
        turns: prompts.length,
        reflectionCalls,
        cleanPassesSkipped: prompts.length - reflectionCalls,
      };
      await engine.shutdown();
      engine.close();
      await registry.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return results;
}

async function benchRetrieverAndHistory() {
  const dir = mkdtempSync(join(tmpdir(), "jai-ab-retriever-"));
  try {
    const db = new DatabaseSync(join(dir, "r.sqlite"));
    db.exec("CREATE TABLE chats(id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '')");
    db.exec(
      "CREATE TABLE messages(id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL)",
    );
    for (const [id, title] of [
      ["c1", "Auth Discussion"],
      ["c2", "Deployment Notes"],
    ]) {
      db.prepare("INSERT INTO chats(id,title) VALUES(?,?)").run(id, title);
    }
    // Simulated embeddings where unrelated queries get cosine ~0.16 (real NLEmbedding noise level).
    const vecFor = (text) =>
      /oauth|token|jwt|jwks|rotation|key/i.test(text)
        ? [0.99, 0.08, 0.05]
        : /holiday|pto|schedule/i.test(text)
          ? [0.08, 0.99, 0.05]
          : [0.05, 0.08, 0.99];
    const noisyEmbed = {
      embed: (text) => ({ backend: "macos-natural-language:en", vector: vecFor(text) }),
      embedMany: (texts) =>
        texts.map((text) => ({ backend: "macos-natural-language:en", vector: vecFor(text) })),
    };
    const retriever = new LocalRetriever(db, { embeddings: noisyEmbed, maxTurns: 2 });
    const msgs = [
      {
        id: "m1",
        role: "user",
        content: "How should we rotate OAuth JWT signing keys?",
        status: "complete",
      },
      {
        id: "m2",
        role: "assistant",
        content:
          "Use dual-key JWKS rotation with a 24-hour overlap window and kid header matching.",
        status: "complete",
      },
    ];
    for (const m of msgs) {
      db.prepare(
        "INSERT INTO messages(id,chat_id,role,content,status,created_at) VALUES(?,?,?,?,?,?)",
      ).run(m.id, "c1", m.role, m.content, m.status, "2026-11-20T10:00:00Z");
    }
    await retriever.index("c1", msgs);

    // 1. Off-topic retrieval precision (cosine ~0.16 < 0.30 floor -> should return 0 messages).
    const offTopic = await retriever.retrieve({
      chatId: "c1",
      messages: msgs,
      focus: "What is our holiday PTO schedule?",
    });
    const onTopic = await retriever.retrieve({
      chatId: "c1",
      messages: msgs,
      focus: "OAuth JWT key rotation",
    });

    // 2. Binary BLOB vs JSON storage size & decode latency (512-dim vector x 2000 rows).
    const sampleVec = Array.from({ length: 512 }, (_, i) => Math.sin(i * 0.13) * 0.5);
    const jsonStr = JSON.stringify(sampleVec);
    const blobBytes = encodeVector(sampleVec);
    const tJson0 = performance.now();
    for (let i = 0; i < 2000; i++) JSON.parse(jsonStr);
    const jsonDecodeMs = +(performance.now() - tJson0).toFixed(2);
    const tBlob0 = performance.now();
    for (let i = 0; i < 2000; i++) decodeVector(blobBytes);
    const blobDecodeMs = +(performance.now() - tBlob0).toFixed(2);

    // 3. chat_search on an assistant-earlier answer (LongMemEval 40% slice).
    const hits = await retriever.searchChats({
      chatIds: ["c1"],
      query: "JWKS overlap window rotation",
      limit: 3,
    });

    // 4. First-compaction single-chunk retrieval calls (C3).
    const cm = new ContextManager({ contextWindow: 10_000, recentTurns: 1 });
    let firstCompactRetrieveCalls = 0,
      compactRelatedCount = 0;
    const compactMsgs = [
      { id: "u1", role: "user", status: "complete", content: "garden ".repeat(200) },
      { id: "a1", role: "assistant", status: "complete", content: "flowers ".repeat(200) },
      {
        id: "u2",
        role: "user",
        status: "complete",
        content: "garden follow-up " + "context ".repeat(3200),
      },
    ];
    await cm.prepare({
      messages: compactMsgs,
      route: { id: "r", provider: "test", model: "m", contextWindow: 10_000 },
      chatId: "c1",
      retriever: {
        retrieve: async () => {
          firstCompactRetrieveCalls++;
          return { backend: "test", messages: [{ id: "u1", role: "user", content: "garden" }] };
        },
      },
      compactor: {
        compact: async (x) => {
          compactRelatedCount = x.relevant?.length ?? 0;
          return "## Goal & Constraints\n- garden\n## Files & Artifacts\n- none\n## Decisions & Evidence\n- none\n## Failed Attempts / Avoid\n- none\n## Current State & Next Step\n- answer";
        },
      },
    });

    db.close();
    return {
      retrieverOffTopicInjectedMessages: offTopic.messages.length,
      retrieverOnTopicInjectedMessages: onTopic.messages.length,
      vectorBytesJson: Buffer.byteLength(jsonStr),
      vectorBytesBlob: blobBytes.byteLength,
      vectorSizeReductionPct: +(
        (1 - blobBytes.byteLength / Buffer.byteLength(jsonStr)) *
        100
      ).toFixed(1),
      decode2000JsonMs: jsonDecodeMs,
      decode2000BlobMs: blobDecodeMs,
      crossChatAssistantHistoryHits: hits.length,
      crossChatMatchedAssistantText: hits.some(
        (h) => h.role === "assistant" && h.excerpt.includes("24-hour overlap"),
      ),
      firstCompactionSingleChunkRetrieveCalls: firstCompactRetrieveCalls,
      firstCompactionDuplicateRelatedBlocks: compactRelatedCount,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runMemoryAB() {
  const recallV1 = await runRecallBaseline({ mode: "v1" });
  const recallV3 = await runRecallBaseline({ mode: "v3" });
  const lessons = await benchLessonsOverTriggering();
  const reflection = await benchReflectionGating();
  const retrieverAndCompaction = await benchRetrieverAndHistory();
  return {
    recallBaseline: { v1: recallV1.summary, v3: recallV3.summary },
    lessons,
    reflection,
    retrieverAndCompaction,
  };
}

const result = await runMemoryAB();
const args = process.argv.slice(2),
  at = args.indexOf("--json");
console.log("=== Recall Baseline (v1 vs v3) ===");
console.table({
  "v1 paraphrase": result.recallBaseline.v1.paraphrase,
  "v3 paraphrase": result.recallBaseline.v3.paraphrase,
  "v1 no-answer": result.recallBaseline.v1["no-answer"],
  "v3 no-answer": result.recallBaseline.v3["no-answer"],
  "v1 literal-and-scope": result.recallBaseline.v1["literal-and-scope"],
  "v3 literal-and-scope": result.recallBaseline.v3["literal-and-scope"],
});
console.log("=== Lesson Selection (M1) ===");
console.table(result.lessons);
console.log("=== Reflection Gating (M4) ===");
console.table(result.reflection);
console.log("=== Retriever (C4), History Search (M3) & Compaction (C3) ===");
console.table([result.retrieverAndCompaction]);
if (at >= 0) writeFileSync(args[at + 1], JSON.stringify(result, null, 2) + "\n");
