import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";
import { PERSONAL_STORE } from "../../plugins/memory/src/learned-store.ts";
import { runAgent, scriptFor } from "./memory-fixture.mjs";

// The memory system's whole observable behaviour in one scripted session, compared with a recorded snapshot: what each
// request carried (recalled memory, lessons), what memory_write returned, the reflection request, and the
// learned rows afterwards. A memory implementation that claims to be the default must reproduce it exactly.
// Regenerate with UPDATE_MEMORY_GOLDEN=1 only when a change to memory behaviour is intended.
const golden = new URL("./fixtures/memory-golden.json", import.meta.url);
const route = {
  id: "one",
  provider: "test",
  account: "A",
  model: "model",
  efforts: ["high", "low"],
};
const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });

/** Replaces IDs, times and the temporary folder with stable tokens, in order of first appearance. */
function normalize(value, dir) {
  const seen = new Map();
  const token = (kind, raw) => {
    const key = `${kind}:${raw}`;
    if (!seen.has(key))
      seen.set(
        key,
        `<${kind}${[...seen.keys()].filter((k) => k.startsWith(kind + ":")).length + 1}>`,
      );
    return seen.get(key);
  };
  const text = JSON.stringify(value)
    .split(dir)
    .join("<dir>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (raw) =>
      token("id", raw),
    )
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<time>");
  return JSON.parse(text);
}

test("the memory system reproduces its recorded behaviour", async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-memory-golden-")));
  const home = path.join(dir, "home");
  await fs.mkdir(path.join(home, ".agents", "memories"), { recursive: true });
  await fs.writeFile(
    path.join(home, ".agents", "memories", "style.md"),
    "Answer in plain sentences, not bullet fragments.\n",
  );
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  const scripts = new Map(),
    requests = [],
    results = [];
  const reflection = JSON.stringify({
    verdicts: [{ id: "pb-0001", rev: 1, verdict: "helpful", evidence: "#1 ran the link check" }],
    ops: [
      {
        op: "add",
        text: "Purge the docs CDN cache after deploying the docs site.",
        scope: "lasting",
        evidence: "#1",
      },
    ],
  });
  const engine = new FixtureChatEngine({
    dbPath: path.join(dir, "chats.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry: registry,
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
    transport: {
      run: async (input) => {
        requests.push({
          purpose: input.purpose ?? "reply",
          route: { model: input.route.model, effort: input.route.effort },
          messages: input.messages,
          lessons: input.lessons,
        });
        if (input.purpose === "reflection") return reflection;
        return (await scriptFor(scripts, input.messages)?.(input.tools)) ?? "ok";
      },
    },
  });
  t.after(async () => {
    await engine.shutdown();
    await engine.whenIdle();
    engine.close();
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  engine.setSetting("learnFromWork", true);
  engine.setSetting("useLessons", true);
  const storeId = PERSONAL_STORE;
  engine.learned.create({
    storeId,
    kind: "memory",
    text: "The staging docs host is docs-staging, reached through the deploy bastion.",
    author: "model",
    reach: "recall",
  });
  engine.learned.create({
    storeId,
    kind: "lesson",
    text: "Run the docs link check before deploying the docs site.",
    author: "model",
  });

  // A chat: memory_write adds, updates and deletes; recall shows the staging memory.
  const chat = engine.createChat("Chat");
  scripts.set("Where is the staging docs host for the deploy?", async (tools) => {
    results.push(
      await call(tools, "memory_write", "w1", {
        op: "add",
        text: "The docs build needs Node 26.",
        reason: "The user said so.",
      }),
    );
    results.push(
      await call(tools, "memory_write", "w2", {
        op: "add",
        text: "The docs build needs Node 26 or later.",
        reason: "The user said so.",
      }),
    );
    const name = engine.learned
      .list(storeId, { kind: "memory" })
      .find((m) => m.text.startsWith("The docs build")).name;
    results.push(
      await call(tools, "memory_write", "w3", {
        op: "update",
        name,
        text: "The docs build needs Node 26 or later.",
        reason: "Corrected.",
      }),
    );
    results.push(
      await call(tools, "memory_write", "w4", { op: "delete", name, reason: "No longer true." }),
    );
    return "It is docs-staging.";
  });
  await engine.send(chat.id, "Where is the staging docs host for the deploy?", route.id);

  // An agent: the lesson is served, the turn reflects, the reflection is applied.
  scripts.set("Deploy the docs site now.", async (tools) => {
    results.push(await call(tools, "bash", "b1", { command: "echo link check passed" }));
    return "Ran the link check, then deployed.\nEvidence: link check passed\nOutcome: completed";
  });
  const agent = await runAgent(engine, "Deploy the docs site now.", {
    brief: "Deploy the docs site.",
    acceptance: "The site is live.",
  });
  await engine.whenIdle();

  const rows = Object.fromEntries(
    ["learned_items", "learned_revisions", "learned_uses", "learned_proposals"].map((name) => [
      name,
      engine.db
        .prepare(`SELECT * FROM ${name} ORDER BY rowid`)
        .all()
        .map((r) => ({ ...r })),
    ]),
  );
  rows.reflections = engine.db
    .prepare(
      "SELECT turn_id, state, attempts, outcome, outcome_source, shown FROM reflections ORDER BY rowid",
    )
    .all()
    .map((r) => ({ ...r }));
  const lessonMetrics = engine.getChat(agent.chat.id).messages.at(-1).metrics?.lessons;
  const actual = normalize(
    {
      requests,
      results: results.map((r) => ({ content: r.content, isError: Boolean(r.isError) })),
      rows,
      lessonMetrics,
    },
    dir,
  );
  if (process.env.UPDATE_MEMORY_GOLDEN) {
    await fs.mkdir(new URL("./fixtures/", import.meta.url), { recursive: true });
    await fs.writeFile(golden, JSON.stringify(actual, null, 1) + "\n");
  }
  assert.deepEqual(actual, JSON.parse(await fs.readFile(golden, "utf8")));
});
