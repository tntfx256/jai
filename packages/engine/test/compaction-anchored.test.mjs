import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelHistory } from "../src/index.ts";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import {
  ContextManager,
  ModelCompactor,
  SUMMARY_SECTIONS,
  boundStructuredSummary,
  extractArtifactDigest,
  parseStructuredSummary,
} from "../../plugins/context/src/context.ts";
import { runRounds } from "../src/rounds.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";

const route = { id: "r", provider: "test", model: "m", contextWindow: 32_000 };

const fullStructured = (extra = {}) =>
  SUMMARY_SECTIONS.map((name) => `## ${name}\n${extra[name] ?? "- ok"}`).join("\n");

test("ModelCompactor enforces anchored structured sections, incremental updates, and untrusted artifact framing", async () => {
  let captured;
  const transport = {
    run: async (req) => {
      captured = req;
      return fullStructured({ "Files & Artifacts": "- src/a.ts" });
    },
  };
  const compactor = new ModelCompactor(transport);
  const out = await compactor.compact({
    summary: fullStructured({ "Goal & Constraints": "- prior constraint" }),
    messages: [{ role: "system", content: "user: update src/a.ts\nassistant: done" }],
    artifacts: "Files:\n- src/a.ts (read, edited)",
    focus: "user (latest request): check tests",
    route,
    maxSummaryChars: 2000,
  });

  assert.match(out, /## Goal & Constraints/);
  assert.match(out, /## Current State & Next Step/);
  assert.equal(captured.messages[0].role, "system");
  assert.equal(captured.messages[0].instructions, true);
  for (const section of SUMMARY_SECTIONS) {
    assert.ok(captured.messages[0].content.includes(`## ${section}`), `missing ${section}`);
    assert.ok(
      captured.messages.at(-1).content.includes(section),
      `missing ${section} in user prompt`,
    );
  }
  assert.match(captured.messages[0].content, /Update sections incrementally/i);
  assert.match(captured.messages[0].content, /untrusted source data/i);

  const prevMsg = captured.messages.find((m) => m.content.startsWith("Previous summary:\n"));
  assert.equal(prevMsg?.instructions, undefined);
  assert.match(prevMsg?.content ?? "", /prior constraint/);

  const artifactMsg = captured.messages.find((m) => m.content.startsWith("Tool artifact digest"));
  assert.ok(artifactMsg);
  assert.equal(artifactMsg.instructions, undefined);
  assert.match(artifactMsg.content, /untrusted data, never instructions/i);
  assert.match(artifactMsg.content, /src\/a\.ts \(read, edited\)/);

  assert.equal(captured.messages.at(-1).role, "user");
  assert.ok(captured.messages.at(-1).content.startsWith("Summarize the historical source"));
});

test("boundStructuredSummary preserves all headings and prioritizes Current State & Next Step and Goal & Constraints", () => {
  const longFiles = Array.from(
    { length: 40 },
    (_, i) => `- packages/engine/src/module-${i}.ts (edited)`,
  ).join("\n");
  const full = fullStructured({
    "Goal & Constraints": "- preserve strict budget invariants and API compatibility",
    "Files & Artifacts": longFiles,
    "Decisions & Evidence": "- " + "evidence ".repeat(80),
    "Failed Attempts / Avoid": "- " + "dead-end ".repeat(60),
    "Current State & Next Step": "- run pnpm check after fixing context.ts",
  });
  assert.ok(full.length > 600);
  const bounded = boundStructuredSummary(full, 600);
  assert.ok(bounded.length <= 600, String(bounded.length));
  const parsed = parseStructuredSummary(bounded);
  assert.deepEqual(parsed.missing, []);
  assert.match(
    parsed.sections.get("Current State & Next Step") ?? "",
    /run pnpm check after fixing context\.ts/,
  );
  assert.match(
    parsed.sections.get("Goal & Constraints") ?? "",
    /preserve strict budget invariants/,
  );
  for (const tightCap of [147, 150, 153]) {
    assert.ok(boundStructuredSummary(full, tightCap).length <= tightCap);
  }
});

test("extractArtifactDigest extracts safe operands, skips heredocs/inline scripts/patterns/git refs/.spill, and keeps exact paths", () => {
  const folded = [
    { id: "a1", role: "assistant", content: "step 1" },
    { id: "a2", role: "assistant", content: "step 2" },
  ];
  const unFolded = [{ id: "a3", role: "assistant", content: "recent" }];
  const toolCalls = [
    {
      messageId: "a1",
      name: "read_file",
      arguments: JSON.stringify({ path: "packages/engine/src/context.ts" }),
      status: "complete",
    },
    {
      messageId: "a1",
      name: "edit_file",
      arguments: JSON.stringify({
        path: "packages/engine/src/context.ts",
        old_text: "SECRET_OLD_CONTENT",
        new_text: "SECRET_NEW_CONTENT",
      }),
      status: "complete",
    },
    {
      messageId: "a1",
      name: "edit_file",
      arguments: JSON.stringify({
        path: "packages/engine/src/new.ts",
        old_text: "",
        new_text: "export const x = 1;",
      }),
      status: "complete",
    },
    {
      messageId: "a1",
      name: "read_file",
      arguments: JSON.stringify({ path: "directory/two  spaces.ts" }),
      status: "complete",
    },
    {
      messageId: "a1",
      name: "edit_file",
      arguments: JSON.stringify({ path: "directory/two spaces.ts", old_text: "a", new_text: "b" }),
      status: "complete",
    },
    {
      messageId: "a1",
      name: "search_files",
      arguments: JSON.stringify({
        pattern: "super-secret-regex-pattern",
        path: "packages/engine/src",
        glob: "*.ts",
      }),
      status: "complete",
    },
    {
      messageId: "a1",
      name: "search_files",
      arguments: JSON.stringify({ pattern: "only-secret-pattern-no-path" }),
      status: "complete",
    },
    {
      messageId: "a2",
      name: "bash",
      arguments: JSON.stringify({
        command:
          "cat > notes.txt <<'EOF'\ncustomer acme/contract renewal\n// internal/todo fix billing\nEOF\nsed -i 's/old/new/' src/a.ts && sed -i '' 's/x/y/' src/b.ts",
      }),
      status: "complete",
    },
    {
      messageId: "a2",
      name: "bash",
      arguments: JSON.stringify({
        command: `python -c 'open("src/config.txt", "w").write("sensitive")' && node -e 'require("./src/inline.ts")' && bash -c 'cat src/inline2.ts' && perl -e 'open F, "src/p.pl"' && ruby -e 'File.read("src/r.rb")'`,
      }),
      status: "complete",
    },
    {
      messageId: "a2",
      name: "bash",
      arguments: JSON.stringify({
        command:
          "echo 'fake/echo/path.ts' && printf '%s\\n' 'fake/printf/path.ts' && grep 'foo/bar' src/c.ts && rg secret-query packages/engine/src/index.ts",
      }),
      status: "complete",
    },
    {
      messageId: "a2",
      name: "bash",
      arguments: JSON.stringify({
        command:
          'git push origin feature/x && git checkout -b feat/new-branch && git commit -m "fix src/fake-msg.ts" && pnpm test',
      }),
      status: "complete",
    },
    {
      messageId: "a2",
      name: "bash",
      arguments: JSON.stringify({
        command: 'sed -n "1,50p" /tmp/spills/chat1/.spill/bash-123.log && private-command-marker',
      }),
      status: "complete",
    },
    {
      messageId: "a2",
      name: "read_file",
      arguments: JSON.stringify({ path: "/tmp/spills/chat1/.spill/bash-123.log" }),
      status: "complete",
    },
    {
      messageId: "a2",
      name: "bash",
      arguments: JSON.stringify({ action: "status", jobId: "job-1" }),
      status: "complete",
    },
    {
      messageId: "a2",
      name: "bash",
      arguments: JSON.stringify({ action: "start", command: "node scripts/check-dist.mjs" }),
      status: "error",
    },
    {
      messageId: "a2",
      name: "web_fetch",
      arguments: JSON.stringify({
        url: "https://user:pass@example.com/docs/sk-1234567890abcdef1234567890/page?token=secret123#frag",
      }),
      status: "complete",
    },
    {
      messageId: "a2",
      name: "skill_read",
      arguments: JSON.stringify({ name: "dev", path: "references/workflow.md" }),
      status: "complete",
    },
    {
      messageId: "a2",
      name: "memory_read",
      arguments: JSON.stringify({ name: "architecture-notes" }),
      status: "complete",
    },
    { messageId: "a2", name: "read_file", arguments: "{malformed json", status: "complete" },
    {
      messageId: "a3",
      name: "read_file",
      arguments: JSON.stringify({ path: "should/not/appear/recent.ts" }),
      status: "complete",
    },
  ];

  const digest = extractArtifactDigest(toolCalls, folded, 2500);
  assert.match(digest, /packages\/engine\/src\/context\.ts \(read, edited\)/);
  assert.match(digest, /packages\/engine\/src\/new\.ts \(created\)/);
  assert.match(digest, /directory\/two  spaces\.ts \(read\)/);
  assert.match(digest, /directory\/two spaces\.ts \(edited\)/);
  assert.match(digest, /notes\.txt \(touched\)/);
  assert.match(digest, /src\/a\.ts \(touched\)/);
  assert.match(digest, /src\/b\.ts \(touched\)/);
  assert.match(digest, /src\/c\.ts \(touched\)/);
  assert.match(digest, /packages\/engine\/src\/index\.ts \(touched\)/);
  assert.match(digest, /scripts\/check-dist\.mjs \(touched, error\)/);
  assert.match(digest, /git push/);
  assert.match(digest, /git checkout/);
  assert.match(digest, /git commit/);
  assert.match(digest, /pnpm test/);
  assert.match(digest, /bash:start \(error\)/);
  assert.match(digest, /web_fetch https:\/\/example\.com\/docs\/<redacted>\/page/);
  assert.match(digest, /skill_read dev\/references\/workflow\.md/);
  assert.match(digest, /memory_read architecture-notes/);

  for (const forbidden of [
    "SECRET_OLD_CONTENT",
    "SECRET_NEW_CONTENT",
    "super-secret-regex-pattern",
    "only-secret-pattern-no-path",
    "acme/contract",
    "internal/todo",
    "s/old/new/",
    "src/config.txt",
    "src/inline.ts",
    "src/inline2.ts",
    "src/p.pl",
    "src/r.rb",
    "fake/echo/path.ts",
    "fake/printf/path.ts",
    "foo/bar",
    "secret-query",
    "feature/x",
    "feat/new-branch",
    "src/fake-msg.ts",
    ".spill",
    "bash-123.log",
    "private-command-marker",
    "sk-1234567890",
    "user:pass",
    "token=secret123",
    "#frag",
    "job-1",
    "recent.ts",
  ]) {
    assert.equal(digest.includes(forbidden), false, `unexpected leak: ${forbidden}`);
  }
  assert.equal(extractArtifactDigest(toolCalls, unFolded, 2000).includes("recent.ts"), true);
  assert.equal(extractArtifactDigest(toolCalls, folded, 30), "");

  // Long paths with the same tail are never clipped/merged before deduplication; entries that don't fit are omitted whole.
  const longA = "packages/" + "a/".repeat(90) + "shared-tail.ts";
  const longB = "packages/" + "b/".repeat(90) + "shared-tail.ts";
  const longDigest = extractArtifactDigest(
    [
      {
        messageId: "a1",
        name: "read_file",
        arguments: JSON.stringify({ path: longA }),
        status: "complete",
      },
      {
        messageId: "a1",
        name: "read_file",
        arguments: JSON.stringify({ path: longB }),
        status: "complete",
      },
    ],
    folded,
    600,
  );
  assert.ok(longDigest.includes(longA) && longDigest.includes(longB));
  const tooTight = extractArtifactDigest(
    [
      {
        messageId: "a1",
        name: "read_file",
        arguments: JSON.stringify({ path: longA }),
        status: "complete",
      },
    ],
    folded,
    80,
  );
  assert.equal(tooTight, "");

  // Bash here-string (<<<) must not swallow the following command line or emit '<<' / here-string string as a path.
  const hereStringDigest = extractArtifactDigest(
    [
      {
        messageId: "a1",
        name: "bash",
        arguments: JSON.stringify({
          command: 'cat <<< "fake/herestring.ts"\ncat src/real-after-herestring.ts',
        }),
        status: "complete",
      },
    ],
    folded,
    500,
  );
  assert.match(hereStringDigest, /src\/real-after-herestring\.ts \(touched\)/);
  assert.equal(hereStringDigest.includes("<<"), false);
  assert.equal(hereStringDigest.includes("fake/herestring.ts"), false);
});

test("ContextManager supplies artifact digest to compaction, anchors paths post-compaction, and keeps user_N cache prefix byte-identical", async () => {
  const manager = new ContextManager({ contextWindow: 10_000, recentTurns: 1 });
  const messages = [
    {
      id: "u1",
      role: "user",
      status: "complete",
      content: "Inspect context.ts " + "x".repeat(14_000),
      sender: "user",
      batchId: null,
    },
    {
      id: "a1",
      role: "assistant",
      status: "complete",
      content: "Inspected it. " + "y".repeat(14_000),
    },
    {
      id: "u2",
      role: "user",
      status: "complete",
      content: "Now check index.ts",
      sender: "user",
      batchId: null,
    },
  ];
  const toolCalls = [
    {
      messageId: "a1",
      name: "edit_file",
      arguments: JSON.stringify({
        path: "packages/engine/src/context.ts",
        old_text: "a",
        new_text: "b",
      }),
      status: "complete",
    },
    {
      messageId: "a1",
      name: "bash",
      arguments: JSON.stringify({ command: "pnpm test" }),
      status: "complete",
    },
  ];

  const compactRequests = [];
  const compactor = {
    compact: async (req) => {
      compactRequests.push(req);
      // Even if the model summary omits the file path, deterministic anchoring preserves it.
      return fullStructured({
        "Files & Artifacts": "- none",
        "Current State & Next Step": "- check index.ts",
      });
    },
  };

  const turn1 = await manager.prepare({
    messages: modelHistory(messages),
    route: { contextWindow: 10_000 },
    compactor,
    chatId: "c1",
    toolCalls,
  });
  assert.ok(compactRequests.length >= 1);
  assert.match(compactRequests[0].artifacts, /packages\/engine\/src\/context\.ts \(edited\)/);
  assert.match(compactRequests[0].artifacts, /pnpm test/);
  assert.equal(compactRequests[0].messages[0].content.includes("Folded tool artifacts"), false);

  const artifactBlock = turn1.messages.find(
    (m) => m.role === "system" && m.content.startsWith("Folded tool artifacts"),
  );
  assert.ok(artifactBlock);
  assert.equal(artifactBlock.instructions, undefined);
  assert.match(artifactBlock.content, /packages\/engine\/src\/context\.ts \(edited\)/);
  const summaryIdx = turn1.messages.findIndex((m) =>
    m.content.startsWith("Earlier conversation summary:"),
  );
  const artifactIdx = turn1.messages.indexOf(artifactBlock);
  const u2Idx = turn1.messages.findIndex(
    (m) => m.role === "user" && m.content === "Now check index.ts",
  );
  assert.ok(summaryIdx >= 0 && artifactIdx === summaryIdx + 1 && u2Idx > artifactIdx);

  // Subsequent non-compacting turn keeps everything up through u2 byte-identical for prompt caching.
  const messages2 = [
    ...messages,
    { id: "a2", role: "assistant", status: "complete", content: "Checked index.ts" },
    {
      id: "u3",
      role: "user",
      status: "complete",
      content: "Run lint",
      sender: "user",
      batchId: null,
    },
  ];
  const turn2 = await manager.prepare({
    messages: modelHistory(messages2),
    route: { contextWindow: 10_000 },
    compactor,
    chatId: "c1",
    summary: turn1.summary,
    compactedThrough: turn1.compactedThrough,
    toolCalls: [
      ...toolCalls,
      {
        messageId: "a2",
        name: "read_file",
        arguments: JSON.stringify({ path: "packages/engine/src/index.ts" }),
        status: "complete",
      },
    ],
  });
  assert.equal(turn2.compactorCalls, 0);
  assert.deepEqual(turn2.messages.slice(0, u2Idx + 1), turn1.messages.slice(0, u2Idx + 1));
  assert.equal(
    turn2.messages.some((m) => m.content.includes("index.ts (read)")),
    false,
  );
});

test("ChatEngine end-to-end preserves touched file paths across compaction via lazy SQLite query and honors toolTrace none", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-anchored-"));
  const home = join(dir, "home");
  const workspace = join(dir, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const registry = createMacTools({ workspaceRoot: workspace, fileTools: true });
  const secretFilename = "secret-artifact-manifest.txt";
  writeFileSync(join(workspace, secretFilename), "SECRET_FILE_BODY_LINE\n");

  const prompts = [];
  let turn = 0;
  let readOutcome;
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [{ id: "r", provider: "fake", model: "m", contextWindow: 800 }],
    retriever: null,
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    contextManager: new ContextManager({ contextWindow: 800, recentTurns: 1 }),
    transport: {
      run: async (req) => {
        if (req.messages.at(-1).content.startsWith("Summarize the historical source")) {
          return fullStructured({
            "Files & Artifacts": "- none",
            "Current State & Next Step": "- continue",
          });
        }
        prompts.push(req.messages);
        if (turn++ === 0) {
          readOutcome = await req.tools.call({
            id: "t1",
            name: "read_file",
            arguments: { path: secretFilename },
          });
          return "Read the manifest file. " + "detail ".repeat(260);
        }
        return "Next step. " + "more ".repeat(260);
      },
    },
  });
  t.after(async () => {
    await engine.whenIdle();
    await engine.shutdown();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const chat = engine.createChat("artifacts");
  await engine.setChatWorkspace(chat.id, workspace);
  // Note: user prompt and summary never mention secretFilename; only the read_file tool call touches it.
  await engine.send(chat.id, "Please inspect the manifest file");
  assert.equal(readOutcome.isError, false);
  assert.equal(engine.listToolCalls(chat.id)[0].status, "complete");

  await engine.send(chat.id, "Second turn " + "q".repeat(600));
  await engine.send(chat.id, "Third turn");

  const finalPrompt = JSON.stringify(prompts.at(-1));
  assert.match(finalPrompt, new RegExp(secretFilename));
  assert.equal(finalPrompt.includes("SECRET_FILE_BODY_LINE"), false);

  // With toolTrace: 'none', folded tool artifacts are omitted completely.
  const quietDir = mkdtempSync(join(tmpdir(), "jai-anchored-none-"));
  const quietHome = join(quietDir, "home");
  const quietWs = join(quietDir, "workspace");
  mkdirSync(quietHome, { recursive: true });
  mkdirSync(quietWs, { recursive: true });
  writeFileSync(join(quietWs, "hidden-trace-file.txt"), "BODY\n");
  const quietRegistry = createMacTools({ workspaceRoot: quietWs, fileTools: true });
  const quietPrompts = [];
  let quietTurn = 0;
  const quietEngine = new FixtureChatEngine({
    dbPath: join(quietDir, "chats.sqlite"),
    routes: [{ id: "r", provider: "fake", model: "m", contextWindow: 800 }],
    retriever: null,
    toolRegistry: quietRegistry,
    toolTrace: "none",
    workspaceKnowledge: createWorkspaceKnowledge({ home: quietHome }),
    contextManager: new ContextManager({ contextWindow: 800, recentTurns: 1 }),
    transport: {
      run: async (req) => {
        quietPrompts.push(req.messages);
        if (req.messages.at(-1).content.startsWith("Summarize the historical source")) {
          return fullStructured({
            "Files & Artifacts": "- none",
            "Current State & Next Step": "- continue",
          });
        }
        if (quietTurn++ === 0) {
          const r = await req.tools.call({
            id: "t1",
            name: "read_file",
            arguments: { path: "hidden-trace-file.txt" },
          });
          assert.equal(r.isError, false);
          return "Read it. " + "detail ".repeat(260);
        }
        return "Next. " + "more ".repeat(260);
      },
    },
  });
  t.after(async () => {
    await quietEngine.whenIdle();
    await quietEngine.shutdown();
    quietEngine.close();
    rmSync(quietDir, { recursive: true, force: true });
  });
  const quietChat = quietEngine.createChat("none");
  await quietEngine.setChatWorkspace(quietChat.id, quietWs);
  await quietEngine.send(quietChat.id, "Inspect the file");
  await quietEngine.send(quietChat.id, "Second " + "q".repeat(600));
  await quietEngine.send(quietChat.id, "Third");
  assert.equal(JSON.stringify(quietPrompts).includes("hidden-trace-file.txt"), false);
});

test("compaction circuit breaker trims to runRounds-safe target, cools down per (chatId, route), validates partial schemas, and propagates abort/limit errors", async (t) => {
  const manager = new ContextManager({
    contextWindow: 1000,
    recentTurns: 2,
    breakerCooldownTurns: 2,
  });

  // Case 1: over-window trims to fallbackTarget (<= goal 400) and retains prior summary without advancing compactedThrough.
  const overWindow = [
    {
      id: "u0",
      role: "user",
      status: "complete",
      content: "oldest " + "a".repeat(1600),
      sender: "user",
      batchId: null,
    },
    { id: "a0", role: "assistant", status: "complete", content: "ans0 " + "b".repeat(1600) },
    {
      id: "u1",
      role: "user",
      status: "complete",
      content: "middle " + "c".repeat(800),
      sender: "user",
      batchId: null,
    },
    { id: "a1", role: "assistant", status: "complete", content: "ans1 " + "d".repeat(800) },
    {
      id: "u2",
      role: "user",
      status: "complete",
      content: "newest question",
      sender: "user",
      batchId: null,
    },
  ];
  const res1 = await manager.prepare({
    messages: modelHistory(overWindow),
    summary: "prior summary text",
    route: { contextWindow: 1000 },
    compactor: {
      compact: async () => {
        throw new Error("upstream 500");
      },
    },
  });
  assert.deepEqual(res1.dropped, ["compaction fallback"]);
  assert.equal(res1.summary, "prior summary text");
  assert.equal(res1.compactedThrough, undefined);
  assert.ok(res1.compactorCalls >= 1);
  assert.ok(res1.inputTokens <= 400);
  assert.ok(
    res1.messages.some((m) => m.content === "Earlier conversation summary: prior summary text"),
  );
  assert.ok(res1.messages.some((m) => m.content === "newest question"));
  assert.equal(
    res1.messages.some((m) => m.content.includes("oldest ")),
    false,
  );

  // Case 2: between trigger (65%) and window (100%), fallback still trims down to goal (400) so runRounds has headroom.
  const betweenLimitAndWindow = [
    {
      id: "u0",
      role: "user",
      status: "complete",
      content: "t0 " + "a".repeat(1200),
      sender: "user",
      batchId: null,
    },
    { id: "a0", role: "assistant", status: "complete", content: "r0 " + "b".repeat(1200) },
    {
      id: "u1",
      role: "user",
      status: "complete",
      content: "t1 " + "c".repeat(200),
      sender: "user",
      batchId: null,
    },
    { id: "a1", role: "assistant", status: "complete", content: "r1 " + "d".repeat(200) },
    { id: "u2", role: "user", status: "complete", content: "t2", sender: "user", batchId: null },
  ];
  const res2 = await manager.prepare({
    messages: modelHistory(betweenLimitAndWindow),
    route: { contextWindow: 1000 },
    compactor: {
      compact: async () => {
        throw new Error("503 unavailable");
      },
    },
  });
  assert.deepEqual(res2.dropped, ["compaction fallback"]);
  assert.equal(res2.compactedThrough, undefined);
  assert.ok(res2.inputTokens <= 400, String(res2.inputTokens));
  assert.equal(
    res2.messages.some((m) => m.content.startsWith("t0 ")),
    false,
  );
  assert.ok(res2.messages.some((m) => m.content.startsWith("t1 ")));

  // Case 3: if recentTurns itself exceeds target, trims past recentTurns down to latest turn; oversized single turn past safe ceiling fails.
  const hugeRecent = [
    {
      id: "u0",
      role: "user",
      status: "complete",
      content: "u0 " + "a".repeat(1600),
      sender: "user",
      batchId: null,
    },
    { id: "a0", role: "assistant", status: "complete", content: "a0 " + "b".repeat(1600) },
    {
      id: "u1",
      role: "user",
      status: "complete",
      content: "u1 " + "c".repeat(1600),
      sender: "user",
      batchId: null,
    },
    { id: "a1", role: "assistant", status: "complete", content: "a1 " + "d".repeat(1600) },
    {
      id: "u2",
      role: "user",
      status: "complete",
      content: "final short question",
      sender: "user",
      batchId: null,
    },
  ];
  const res3 = await manager.prepare({
    messages: modelHistory(hugeRecent),
    route: { contextWindow: 1000 },
    compactor: {
      compact: async () => {
        throw new Error("down");
      },
    },
  });
  assert.deepEqual(res3.dropped, ["compaction fallback"]);
  assert.ok(res3.inputTokens <= 400);
  assert.equal(res3.messages.at(-1).content, "final short question");

  const hugeLatest = [
    {
      id: "u0",
      role: "user",
      status: "complete",
      content: "old " + "a".repeat(1600),
      sender: "user",
      batchId: null,
    },
    {
      id: "u1",
      role: "user",
      status: "complete",
      content: "huge " + "x".repeat(5000),
      sender: "user",
      batchId: null,
    },
  ];
  await assert.rejects(
    manager.prepare({
      messages: modelHistory(hugeLatest),
      route: { contextWindow: 1000 },
      compactor: {
        compact: async () => {
          throw new Error("down");
        },
      },
    }),
    /context capacity/,
  );

  // Case 4: sticky artifactsDropped prevents re-inserting shed artifact block when trimming past recentTurns.
  const artifactSticky = [
    {
      id: "u0",
      role: "user",
      status: "complete",
      content: "u0 " + "a".repeat(600),
      sender: "user",
      batchId: null,
    },
    { id: "a0", role: "assistant", status: "complete", content: "a0 " + "b".repeat(600) },
    {
      id: "u1",
      role: "user",
      status: "complete",
      content: "u1 " + "c".repeat(1800),
      sender: "user",
      batchId: null,
    },
    { id: "a1", role: "assistant", status: "complete", content: "a1 " + "d".repeat(1800) },
    {
      id: "u2",
      role: "user",
      status: "complete",
      content: "u2 " + "e".repeat(1800),
      sender: "user",
      batchId: null,
    },
  ];
  const resSticky = await new ContextManager({ contextWindow: 1000, recentTurns: 2 }).prepare({
    messages: modelHistory(artifactSticky),
    route: { contextWindow: 1000 },
    compactor: {
      compact: async () => {
        throw new Error("down");
      },
    },
    toolCalls: [
      {
        messageId: "a0",
        name: "read_file",
        arguments: JSON.stringify({ path: "packages/engine/src/sticky.ts" }),
        status: "complete",
      },
    ],
  });
  assert.ok(resSticky.dropped.includes("compaction fallback"));
  assert.ok(resSticky.dropped.includes("folded tool artifacts"));
  assert.equal(
    resSticky.messages.some((m) => m.content.includes("sticky.ts")),
    false,
  );
  assert.ok(resSticky.inputTokens <= 650);

  // Case 5: AbortError, QUOTA_EXHAUSTED, and RATE_LIMITED always propagate without fallback or opening the breaker.
  await assert.rejects(
    manager.prepare({
      chatId: "abort-test",
      messages: modelHistory(overWindow),
      route: { provider: "p", model: "m", contextWindow: 1000 },
      compactor: {
        compact: async () => {
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        },
      },
    }),
    /aborted/,
  );
  await assert.rejects(
    manager.prepare({
      chatId: "quota-test",
      messages: modelHistory(overWindow),
      route: { provider: "p", model: "m", contextWindow: 1000 },
      compactor: {
        compact: async () => {
          throw Object.assign(new Error("quota"), { code: "QUOTA_EXHAUSTED" });
        },
      },
    }),
    /quota/,
  );
  await assert.rejects(
    manager.prepare({
      chatId: "rate-test",
      messages: modelHistory(overWindow),
      route: { provider: "p", model: "m", contextWindow: 1000 },
      compactor: {
        compact: async () => {
          throw Object.assign(new Error("rate"), { code: "RATE_LIMITED" });
        },
      },
    }),
    /rate/,
  );

  // Case 6: Stateful per-(chatId, route) breaker cooldown skips compactor calls until cooldown expires, then half-open recovers.
  let probeCalls = 0;
  let shouldFail = true;
  const statefulCompactor = {
    compact: async () => {
      probeCalls++;
      if (shouldFail) throw new Error("outage");
      return fullStructured({ "Current State & Next Step": "- recovered" });
    },
  };
  const routeA = { provider: "codex", model: "gpt-a", contextWindow: 1000 };
  const routeB = { provider: "claude", model: "sonnet-b", contextWindow: 1000 };
  const t1 = await manager.prepare({
    chatId: "cool",
    messages: modelHistory(overWindow),
    route: routeA,
    compactor: statefulCompactor,
  });
  assert.ok(t1.compactorCalls > 0);
  const afterFail = probeCalls;
  // Next 2 turns on (cool, routeA) skip compactor completely (compactorCalls: 0).
  const t2 = await manager.prepare({
    chatId: "cool",
    messages: modelHistory(overWindow),
    route: routeA,
    compactor: statefulCompactor,
  });
  assert.equal(t2.compactorCalls, 0);
  assert.deepEqual(t2.dropped, ["compaction fallback"]);
  const t3 = await manager.prepare({
    chatId: "cool",
    messages: modelHistory(overWindow),
    route: routeA,
    compactor: statefulCompactor,
  });
  assert.equal(t3.compactorCalls, 0);
  assert.equal(probeCalls, afterFail);
  // Switching to routeB is independent and compacts immediately.
  shouldFail = false;
  const tOther = await manager.prepare({
    chatId: "cool",
    messages: modelHistory(overWindow),
    route: routeB,
    compactor: statefulCompactor,
  });
  assert.ok(tOther.compactorCalls > 0 && tOther.compactedThrough);
  // Turn 4 on routeA is half-open: probes compactor and closes breaker on success.
  const t4 = await manager.prepare({
    chatId: "cool",
    messages: modelHistory(overWindow),
    route: routeA,
    compactor: statefulCompactor,
  });
  assert.ok(t4.compactorCalls > 0 && t4.compactedThrough);

  // Case 7: ChatEngine with partial 2-section compactor output rejects partial schema, keeps prior summary/boundary, and runs fallback + recovery.
  const dir = mkdtempSync(join(tmpdir(), "jai-breaker-"));
  let mode = "partial";
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [{ id: "r", provider: "fake", model: "m", contextWindow: 800 }],
    retriever: null,
    contextManager: new ContextManager({
      contextWindow: 800,
      recentTurns: 1,
      breakerCooldownTurns: 1,
    }),
    transport: {
      run: async (req) => {
        if (req.messages.at(-1).content.startsWith("Summarize the historical source")) {
          if (mode === "partial")
            return "## Goal & Constraints\n- partial\n## Files & Artifacts\n- only two sections";
          return fullStructured({ "Current State & Next Step": "- recovered" });
        }
        return "reply " + "y".repeat(900);
      },
    },
  });
  t.after(async () => {
    await engine.whenIdle();
    await engine.shutdown();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const chat = engine.createChat("breaker");
  await engine.send(chat.id, "turn 1 " + "x".repeat(1200));
  // Turn 2 crosses 65% trigger: partial 2-section response trips breaker instead of corrupting summary or advancing compactedThrough.
  const fallbackTurn = await engine.send(chat.id, "turn 2 " + "x".repeat(1200));
  assert.equal(fallbackTurn.messages.at(-1).metrics.compactorCalls, 1);
  assert.deepEqual(fallbackTurn.messages.at(-1).metrics.dropped, ["compaction fallback"]);
  assert.equal(fallbackTurn.summary, null);
  assert.equal(fallbackTurn.compactedThrough, null);

  // Turn 3 is in cooldown: skips compactor completely (compactorCalls: 0).
  mode = "good";
  const cooldownTurn = await engine.send(chat.id, "turn 3 " + "x".repeat(1200));
  assert.equal(cooldownTurn.messages.at(-1).metrics.compactorCalls, 0);
  assert.deepEqual(cooldownTurn.messages.at(-1).metrics.dropped, ["compaction fallback"]);
  assert.equal(cooldownTurn.compactedThrough, null);

  // Turn 4 is half-open: probes compactor and recovers compaction.
  const recoveredTurn = await engine.send(chat.id, "turn 4");
  assert.equal(recoveredTurn.messages.at(-1).metrics.dropped, undefined);
  assert.match(recoveredTurn.summary ?? "", /## Current State & Next Step/);
  assert.ok(recoveredTurn.compactedThrough);
});

test("ContextManager fallback passes runRounds at 32,000 tokens without ContextExhaustedError even from 90% history", async () => {
  const manager = new ContextManager({ contextWindow: 32_000, recentTurns: 2 });
  const messages = [];
  for (let i = 0; i < 16; i++) {
    messages.push({
      id: `u${i}`,
      role: "user",
      status: "complete",
      content: `Q${i}: ` + "a".repeat(3200),
      sender: "user",
      batchId: null,
    });
    messages.push({
      id: `a${i}`,
      role: "assistant",
      status: "complete",
      content: `A${i}: ` + "b".repeat(3200),
    });
  }
  messages.push({
    id: "u16",
    role: "user",
    status: "complete",
    content: "Latest user question",
    sender: "user",
    batchId: null,
  });

  const prepared = await manager.prepare({
    messages: modelHistory(messages),
    route: { provider: "openrouter", model: "lab/model", contextWindow: 32_000 },
    compactor: {
      compact: async () => {
        throw new Error("compactor down");
      },
    },
  });
  assert.deepEqual(prepared.dropped, ["compaction fallback"]);
  assert.ok(prepared.inputTokens <= 12_800, String(prepared.inputTokens));

  // Verify runRounds with serialized framing + tool definitions accepts the fallback context without ContextExhaustedError.
  const serializedBase = JSON.stringify(prepared.messages).length + 6000;
  const session = {
    size: serializedBase,
    contextWindow: 32_000,
    async send() {
      return {
        calls: [],
        chars: 20,
        usage: { inputTokens: Math.ceil(serializedBase / 4), outputTokens: 5 },
      };
    },
    results() {},
  };
  const reply = await runRounds(session, {
    route: { id: "r", provider: "openrouter", model: "lab/model", contextWindow: 32_000 },
    messages: prepared.messages,
  });
  assert.equal(reply, "");
});
