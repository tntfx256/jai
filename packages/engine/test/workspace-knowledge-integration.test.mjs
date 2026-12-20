import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { ContextManager } from "../../plugins/context/src/context.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";

const route = {
  id: "one",
  provider: "test",
  account: "A",
  model: "model",
  efforts: ["high", "low"],
};
const route2 = { ...route, id: "two", account: "B" };
const call = (tools, name, id, args) => tools.call({ name, id, arguments: args });
const hang = (signal) =>
  new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(Error("aborted")), { once: true }),
  );
const until = async (fn) => {
  const end = Date.now() + 3000;
  while (!fn()) {
    if (Date.now() > end) throw Error("timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
};
async function fixture(t, run, routes = [route]) {
  const dir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "jai-knowledge-integration-")),
  );
  const home = path.join(dir, "home"),
    folder = path.join(home, "project"),
    child = path.join(folder, "child");
  await fs.mkdir(child, { recursive: true });
  const put = async (p, text) => {
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, text);
  };
  await put(path.join(home, ".agents/AGENTS.md"), "shared guide");
  await put(path.join(folder, "AGENTS.md"), "original guide");
  await put(path.join(folder, ".agents/memories/widget.md"), "widget memory fact");
  await put(
    path.join(folder, ".agents/skills/demo/SKILL.md"),
    "---\nname: demo\ndescription: sample procedure\n---\nsecret procedure body",
  );
  await put(path.join(child, "AGENTS.md"), "child guide");
  const registry = createMacTools({ workspaceRoot: path.join(dir, "scratch") });
  const knowledge = createWorkspaceKnowledge({ home });
  const engines = [];
  const open = () => {
    const e = new FixtureChatEngine({
      dbPath: path.join(dir, "db"),
      routes,
      toolRegistry: registry,
      workspaceKnowledge: knowledge,
      transport: { run, isQuotaError: (e) => e.code === "QUOTA_EXHAUSTED" },
    });
    engines.push(e);
    return e;
  };
  t.after(async () => {
    for (const e of engines)
      if (!e.closed) {
        e.interruptRuns();
        await e.whenIdle();
        e.close();
      }
    await registry.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  return { dir, home, folder, child, put, open };
}

test("chat sends attributed instructions and memory, executes a skill and bash in the attached folder", async (t) => {
  let request, skill, bash, jobOutput;
  const f = await fixture(t, async ({ messages, tools }) => {
    request = messages;
    skill = await call(tools, "skill_read", "skill", { name: "demo" });
    bash = await call(tools, "bash", "pwd", { command: "pwd" });
    const job = await call(tools, "bash", "job", { action: "start", command: "pwd; sleep 1" });
    const { jobId } = JSON.parse(job.content);
    for (let i = 0; i < 30 && !jobOutput; i++) {
      const tail = await call(tools, "bash", "tail-" + i, { action: "tail", jobId, cursor: 0 });
      jobOutput = JSON.parse(tail.content).output;
      if (!jobOutput) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return "done";
  });
  const engine = f.open(),
    chat = engine.createChat();
  await engine.setChatWorkspace(chat.id, f.folder);
  const turn = await engine.send(chat.id, "widget", route.id);
  assert.ok(
    turn.messages
      .at(-1)
      .metrics.knowledge.some((source) => source.kind === "skill" && source.activated),
  );
  assert.ok(request.some((m) => m.instructions && m.content.includes("original guide")));
  assert.ok(request.some((m) => !m.instructions && m.content.includes("widget memory fact")));
  assert.ok(request.some((m) => !m.instructions && m.content.includes("sample procedure")));
  assert.ok(!request.some((m) => m.instructions && m.content.includes("skill_read")));
  assert.ok(!JSON.stringify(request).includes("secret procedure body"));
  assert.match(skill.content, /secret procedure body/);
  assert.ok(bash.content.includes(f.folder));
  assert.ok(jobOutput?.includes(f.folder));
  assert.doesNotMatch(JSON.stringify(engine.listToolCalls(chat.id)), /secret procedure body/);
});

test("quota retry keeps the turn snapshot and the next turn refreshes it", async (t) => {
  const seen = [];
  let f;
  f = await fixture(
    t,
    async ({ messages }) => {
      seen.push(messages);
      if (seen.length === 1) {
        await f.put(path.join(f.folder, "AGENTS.md"), "updated guide");
        throw Object.assign(new Error("quota"), { code: "QUOTA_EXHAUSTED" });
      }
      return "done";
    },
    [route, route2],
  );
  const engine = f.open(),
    chat = engine.createChat();
  await engine.setChatWorkspace(chat.id, f.folder);
  await engine.send(chat.id, "widget");
  assert.equal(seen.length, 2);
  assert.ok(seen.every((m) => JSON.stringify(m).includes("original guide")));
  await engine.send(chat.id, "again", route2.id);
  assert.ok(JSON.stringify(seen[2]).includes("updated guide"));
});

test("replayed agent start ignores a child folder moved after the committed start", async (t) => {
  let attempts = 0;
  const starts = [];
  const f = await fixture(t, async ({ messages, tools, signal }) => {
    if (messages.some((m) => m.role === "system" && m.content.startsWith("You are an agent:")))
      return "Outcome: blocked";
    if (!messages.some((m) => /\ngo(\n|$)/.test(m.content))) return "ok";
    attempts++;
    starts.push(
      await call(tools, "agent_start", "start", {
        brief: "Inspect",
        acceptance: "Done",
        folder: "child",
      }),
    );
    if (attempts === 1) return hang(signal);
    return "ok";
  });
  const one = f.open(),
    chat = one.createChat();
  await one.setChatWorkspace(chat.id, f.folder);
  one.queueEvent(chat.id, {
    kind: "agent_message",
    sender: "agent",
    sourceId: null,
    payload: { title: "Earlier", agentId: "earlier", content: "go" },
  });
  await until(() => starts.length === 1);
  assert.equal(starts[0].isError, false);
  await fs.rename(f.child, path.join(f.folder, "moved"));
  one.interruptRuns();
  await one.whenIdle();
  one.close();
  const two = f.open();
  two.recover();
  await two.whenIdle();
  assert.equal(starts.length, 2);
  assert.equal(starts[1].isError, false);
  assert.equal(JSON.parse(starts[1].content).agentId, JSON.parse(starts[0].content).agentId);
  assert.equal(
    two.db.prepare("SELECT count(*) AS n FROM events WHERE kind='agent_kickoff'").get().n,
    1,
  );
});

test("a chat in a folder delegates one of its subfolders to an agent", async (t) => {
  const seen = [];
  let start;
  const f = await fixture(t, async ({ messages, tools }) => {
    seen.push({ text: JSON.stringify(messages), names: tools.definitions.map((d) => d.name) });
    if (messages.findLast((m) => m.role === "user")?.content === "delegate")
      start = await call(tools, "agent_start", "agent", {
        brief: "agent work",
        acceptance: "Done",
        folder: "child",
      });
    return "Outcome: completed\nEvidence: done";
  });
  const engine = f.open();
  const snapshots = [];
  const snapshot = engine.workspaceKnowledge.snapshot;
  engine.workspaceKnowledge.snapshot = (request) => {
    snapshots.push(request);
    return snapshot(request);
  };
  const [folder] = (await engine.createFolder("Work", null, f.folder)).folders;
  const chat = engine.createChat("Chat", { folderId: folder.id });
  await engine.send(chat.id, "delegate", route.id);
  await engine.whenIdle();
  assert.equal(start.isError, false, JSON.stringify(start));
  const chatTurn = seen.find((x) => x.text.includes("delegate"));
  const agentTurn = seen.find((x) => x.text.includes("Brief:\\nagent work"));
  assert.ok(chatTurn.text.includes("original guide"));
  // The chat folder's subfolders' guides are read up front under either scope (docs/harness-loaders-plan.md, Scope).
  assert.ok(chatTurn.text.includes("child guide"));
  assert.ok(chatTurn.names.includes("bash"));
  assert.ok(agentTurn.text.includes("original guide"));
  assert.ok(agentTurn.text.includes("child guide"));
  assert.ok(agentTurn.names.includes("bash"));
  const request = snapshots.find((x) => x.folder === f.child);
  assert.equal(request.focus, "delegate\nagent work");
  assert.equal(request.workspaceRoot, f.folder);
});

test("compaction preserves attributed workspace instructions and omits activation directions without tools", async () => {
  const manager = new ContextManager({ contextWindow: 1200, recentTurns: 1 });
  const messages = Array.from({ length: 8 }, (_, i) => ({
    id: String(i),
    role: i % 2 ? "assistant" : "user",
    status: "complete",
    content: "a".repeat(600),
  }));
  let calls = 0;
  const context = await manager.prepare({
    messages,
    route: {},
    workspace: {
      guides: [{ source: "AGENTS.md", text: "Retain this workspace instruction" }],
      catalog: [{ name: "demo", description: "tool-less catalogue" }],
      canReadSkills: false,
    },
    compactor: {
      async compact() {
        calls++;
        return "short summary";
      },
    },
  });
  assert.ok(calls > 0);
  assert.ok(
    context.messages.some(
      (x) => x.instructions && x.content.includes("Retain this workspace instruction"),
    ),
  );
  assert.ok(!JSON.stringify(context.messages).includes("tool-less catalogue"));
});

test("tool-less turns report skills as skipped in Route Details", async (t) => {
  const noTools = { ...route, supportsTools: false };
  const f = await fixture(
    t,
    async ({ messages, tools }) => {
      assert.equal(tools, undefined);
      assert.ok(!messages.some((message) => message.content.includes("Workspace skill catalogue")));
      return "done";
    },
    [noTools],
  );
  const engine = f.open(),
    chat = engine.createChat();
  await engine.setChatWorkspace(chat.id, f.folder);
  const turn = await engine.send(chat.id, "widget", noTools.id);
  const metrics = turn.messages.at(-1).metrics;
  assert.equal(metrics.knowledgeOmitted["Selected model has no tools"], 1);
  assert.ok(!metrics.knowledge.some((source) => source.kind === "skill"));
});

test("compact diagnostics count unselected sources and retain failed skill results", async (t) => {
  let failure;
  const f = await fixture(t, async ({ tools }) => {
    failure = await call(tools, "skill_read", "bad-skill", { name: "missing" });
    return "done";
  });
  await f.put(path.join(f.folder, ".agents/memories/unrelated.md"), "unrelated information");
  const engine = f.open(),
    chat = engine.createChat();
  await engine.setChatWorkspace(chat.id, f.folder);
  const turn = await engine.send(chat.id, "widget", route.id);
  const metrics = turn.messages.at(-1).metrics;
  assert.equal(metrics.knowledgeOmitted["Not selected by recall"], 1);
  assert.equal(metrics.knowledgeOmitted["Catalogue only"], 1);
  assert.ok(
    !metrics.knowledge.some(
      (source) => source.source.endsWith("unrelated.md") || source.kind === "skill",
    ),
  );
  assert.equal(failure.isError, true);
  const saved = engine.listToolCalls(chat.id).find((row) => row.name === "skill_read");
  assert.equal(saved.result, failure.content);
});

test("a folder's new place applies to the future turns of its chats", async (t) => {
  const seen = [];
  const f = await fixture(t, async ({ messages }) => {
    seen.push(JSON.stringify(messages));
    return "done";
  });
  const engine = f.open();
  const [folder] = (await engine.createFolder("Work", null, f.folder)).folders;
  const chat = engine.createChat("Chat", { folderId: folder.id });
  // Local scope reads only the chat's folder and its subfolders, so the move shows in which guides are sent.
  engine.setSetting("instructionsScope", "local");
  await engine.send(chat.id, "first", route.id);
  await engine.setFolderWorkspace(folder.id, f.child);
  await engine.send(chat.id, "second", route.id);
  assert.ok(seen[0].includes("original guide") && seen[0].includes("child guide"));
  assert.ok(!seen[1].includes("original guide") && seen[1].includes("child guide"));
});

test("memories are listed for the model, which reads one with memory_read; the tool history keeps no memory text", async (t) => {
  let request, definitions, read;
  const f = await fixture(t, async ({ messages, tools }) => {
    request = messages;
    definitions = tools.definitions.map((d) => d.name);
    read = await call(tools, "memory_read", "memory", { name: "release" });
    return "done";
  });
  await f.put(
    path.join(f.folder, ".agents/memories/release.md"),
    "---\ndescription: How releases are cut.\n---\nprivate release steps",
  );
  const engine = f.open(),
    chat = engine.createChat();
  await engine.setChatWorkspace(chat.id, f.folder);
  const turn = await engine.send(chat.id, "hello there", route.id);
  assert.ok(definitions.includes("memory_read"));
  const catalogue = request.find((m) => m.content.startsWith("Workspace memory catalogue"));
  assert.ok(catalogue && !catalogue.instructions);
  assert.match(catalogue.content, /- release: How releases are cut\./);
  assert.ok(!JSON.stringify(request).includes("private release steps"));
  assert.match(read.content, /private release steps/);
  assert.doesNotMatch(JSON.stringify(engine.listToolCalls(chat.id)), /private release steps/);
  assert.ok(
    turn.messages
      .at(-1)
      .metrics.knowledge.some((source) => source.kind === "memory" && source.activated),
  );
});

test("a workspace without memories does not offer memory_read or memory_search", async (t) => {
  let definitions;
  const f = await fixture(t, async ({ tools }) => {
    definitions = tools.definitions.map((d) => d.name);
    return "done";
  });
  await fs.rm(path.join(f.folder, ".agents/memories"), { recursive: true });
  const engine = f.open(),
    chat = engine.createChat();
  await engine.setChatWorkspace(chat.id, f.folder);
  await engine.send(chat.id, "widget", route.id);
  assert.ok(
    !definitions.includes("memory_read") &&
      !definitions.includes("memory_search") &&
      definitions.includes("skill_read"),
  );
});

test("memory_search finds memories omitted from a truncated catalogue without leaking results into tool history", async (t) => {
  let definitions, search, read, request;
  const f = await fixture(t, async ({ messages, tools }) => {
    request = messages;
    definitions = tools.definitions.map((d) => d.name);
    search = await call(tools, "memory_search", "search", { query: "vault rotation" });
    read = await call(tools, "memory_read", "read", { name: "zebra-vault" });
    return "done";
  });
  for (let i = 0; i < 40; i++)
    await f.put(
      path.join(f.folder, `.agents/memories/note-${String(i).padStart(2, "0")}.md`),
      `---\ndescription: ${"Long padding description. ".repeat(8)}\n---\npadding ${i}`,
    );
  await f.put(
    path.join(f.folder, ".agents/memories/zebra-vault.md"),
    "---\ndescription: Vault rotation guide.\n---\nsecret-vault-token-step",
  );
  const engine = f.open(),
    chat = engine.createChat();
  await engine.setChatWorkspace(chat.id, f.folder);
  const turn = await engine.send(chat.id, "hello", route.id);
  assert.ok(definitions.includes("memory_search") && definitions.includes("memory_read"));
  const catalogue = request.find((m) => m.content.startsWith("Workspace memory catalogue"));
  assert.match(catalogue.content, /\(\d+ more memories not listed; use memory_search\)/);
  assert.match(search.content, /zebra-vault/);
  assert.match(read.content, /secret-vault-token-step/);
  const calls = engine.listToolCalls(chat.id);
  assert.equal(calls.find((c) => c.name === "memory_search").result, "Workspace memory search");
  assert.doesNotMatch(JSON.stringify(calls), /secret-vault-token-step|Vault rotation guide/);
  assert.ok(
    turn.messages
      .at(-1)
      .metrics.knowledge.some(
        (source) => source.source.endsWith("zebra-vault.md") && source.activated,
      ),
  );
});
