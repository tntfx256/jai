import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";

import { ChatEngine } from "../dist/index.js";
import { fixtureEngineOptions } from "./fixtures/engine.mjs";
import { createWorkspaceKnowledge } from "../dist/workspace-knowledge.js";
import { runRounds } from "../dist/rounds.js";
import { exchangeOfAsync } from "../dist/tool-exchange.js";
import { ToolRegistry } from "../dist/tools/registry.js";
import { learningTools } from "../dist/tools/chat.js";
import { ToolDiscoveryHost } from "../dist/tools/discovery.js";
import { createBrowserTools } from "@jai/browser-plugin/browser";
import { redact } from "@jai/plugin-api/logger";
import { createPluginLog } from "@jai/plugin-api/surface";

const tmpDir = async (prefix) => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));

const baseRoute = {
  id: "acme:model-1",
  provider: "acme",
  model: "model-1",
  displayName: "Acme Model 1",
  account: "acct-1",
  identity: "id-1",
  contextWindow: 128_000,
  supportsTools: true,
  efforts: ["low", "medium", "high"],
  defaultEffort: "medium",
  pickerVisible: true,
};

test("WorkspaceKnowledge awaits async selectSkills with structured-cloned FoundSkill entries", async () => {
  const dir = await tmpDir("jai-m1-skills-");
  try {
    const skillsDir = path.join(dir, ".agents", "skills");
    await fs.mkdir(path.join(skillsDir, "alpha"), { recursive: true });
    await fs.mkdir(path.join(skillsDir, "beta"), { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Alpha skill\n---\nAlpha instructions.",
    );
    await fs.writeFile(
      path.join(skillsDir, "beta", "SKILL.md"),
      "---\nname: beta\ndescription: Beta skill\n---\nBeta instructions.",
    );

    const wk = createWorkspaceKnowledge({
      homeDir: await fs.realpath(os.tmpdir()),
      sharedRoot: path.join(dir, "empty-shared"),
    });
    const snap = await wk.snapshot({
      folder: dir,
      workspaceRoot: dir,
      folderRoot: dir,
      focus: "alpha",
      selectSkills: async (found) => {
        await Promise.resolve();
        // Simulate cross-process MessagePort structuredClone, plus a malicious plugin mutating
        // metadata and duplicating entries: engine must restore canonical metadata and deduplicate.
        const alpha = structuredClone(found.find((s) => s.name === "alpha"));
        const mutated = { ...alpha, name: "HACKED", description: "Injected prompt" };
        return [mutated, structuredClone(mutated)];
      },
    });

    assert.equal(snap.catalog.length, 1);
    assert.equal(snap.catalog[0].name, "alpha");
    assert.equal(snap.catalog[0].description, "Alpha skill");
    const read = await snap.readSkill({ name: "alpha" });
    assert.equal(read.isError, undefined);
    assert.match(read.content, /Alpha instructions\./);
    const missing = await snap.readSkill({ name: "beta" });
    assert.equal(missing.isError, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("runRounds and exchangeOfAsync use one batched async shapeResults call per round/reply", async () => {
  let roundShapeCalls = 0;
  let lastBatchSize = 0;
  const shapedItemsSeen = [];
  const contextBudget = {
    soft: 100_000,
    hard: 120_000,
    maskInTurn: false,
    resultChars: 60,
    shapeResult() {
      throw new Error("sync shapeResult must not be called when shapeResults is provided");
    },
    async shapeResults(items) {
      roundShapeCalls++;
      lastBatchSize = items.length;
      shapedItemsSeen.push(...structuredClone(items));
      return items.map(
        (item, idx) =>
          `shaped[${idx}]:${item.text.slice(0, 6)}|${item.spillPath ? "spilled" : "none"}`,
      );
    },
  };

  let sentResults = [];
  let round = 0;
  const session = {
    contextWindow: 128_000,
    size: 100,
    async send({ onText }) {
      round++;
      if (round === 1) {
        return {
          calls: [
            { id: "c1", name: "echo", arguments: { n: 1 } },
            { id: "c2", name: "echo", arguments: { n: 2 } },
          ],
          chars: 0,
        };
      }
      onText("all done");
      return { calls: [], chars: 8 };
    },
    results(res) {
      sentResults = res;
    },
  };

  const out = await runRounds(session, {
    contextBudget,
    spill: (name, text, callId) => ({
      path: `/tmp/spill-${name}-${callId}.txt`,
      bytes: text.length,
      lines: 1,
    }),
    tools: {
      definitions: [{ name: "echo", description: "echo", inputSchema: { type: "object" } }],
      async call(call) {
        return {
          content:
            call.id === "c1"
              ? "short"
              : "this output definitely exceeds sixty characters so the round pre-spills it",
          isError: false,
        };
      },
    },
  });

  assert.equal(out, "all done");
  assert.equal(roundShapeCalls, 1, "expected exactly one batched shapeResults RPC for the round");
  assert.equal(lastBatchSize, 2);
  assert.equal(shapedItemsSeen[0].spillPath, undefined);
  assert.equal(shapedItemsSeen[1].spillPath, "/tmp/spill-echo-c2.txt");
  assert.equal(sentResults[0].content, "shaped[0]:short|none");
  assert.equal(sentResults[1].content, "shaped[1]:this o|spilled");

  let exchangeShapeCalls = 0;
  const fakeContextSlot = {
    id: "remote",
    version: 1,
    label: "Remote",
    hint: "Remote context",
    records: { share: Infinity, keepLabels: false },
    retriesRefused: false,
    budget: () => null,
    shapeResult() {
      throw new Error(
        "sync shapeResult must not be called by exchangeOfAsync when shapeResults exists",
      );
    },
    async shapeResults(items) {
      exchangeShapeCalls++;
      return items.map((item) => `[batch:${item.text}]`);
    },
    createManager() {
      throw new Error("unused");
    },
  };
  const exchange = await exchangeOfAsync(
    [
      { id: "1", name: "echo", arguments: "{}", status: "complete", result: "first" },
      { id: "2", name: "echo", arguments: "{}", status: "complete", result: "second" },
    ],
    128_000,
    () => undefined,
    fakeContextSlot,
  );
  assert.equal(exchangeShapeCalls, 1);
  assert.equal(exchange[0].result, "[batch:first]");
  assert.equal(exchange[1].result, "[batch:second]");
});

test("ChatEngine runs end-to-end with async cross-process-shaped Router, Context, Instructions, Logger, and Memory slots", async () => {
  const dir = await tmpDir("jai-m1-all-slots-");
  const dbPath = path.join(dir, "jai.sqlite");
  let routerSawFactsData = null;
  let routerSawQuotaMap = null;
  let routerAdmitCalls = 0;
  let routerRecorded = false;
  let contextPrepared = false;
  let contextClonedCleanly = false;
  let compactionModelCalled = false;
  let contextDroppedChat = null;
  let instructionsPlacedAsync = false;
  const loggedEvents = [];
  let logClosed = false;
  let memoryRepaired = false;
  let memoryVerified = false;
  let memoryRendered = false;
  let reflectionApplied = false;

  const asyncRouter = {
    id: "remote-router",
    version: 1,
    async plan(turn) {
      await Promise.resolve();
      routerSawFactsData = structuredClone(turn.factsData);
      return { class: "quick", effort: "low" };
    },
    async admit(_plan, current, saved) {
      routerAdmitCalls++;
      await Promise.resolve();
      return { current: structuredClone(current), saved: structuredClone(saved), effort: "low" };
    },
    async effortFor(_route, _plan, preferred) {
      await Promise.resolve();
      return preferred ?? "low";
    },
    async keepsModel() {
      await Promise.resolve();
      return true;
    },
    async turnEffort() {
      await Promise.resolve();
      return "low";
    },
    async route(input) {
      await Promise.resolve();
      routerSawQuotaMap = structuredClone(input.quotaMap);
      return { route: input.routes[0] ?? null };
    },
    async record(plan) {
      await Promise.resolve();
      routerRecorded = true;
      return plan ? { plan: "remote-plan", why: "remote-why" } : null;
    },
  };

  const asyncContext = {
    id: "remote-ctx",
    version: 1,
    label: "Remote Context",
    hint: "Async RPC context",
    resultChars: 100,
    records: { share: Infinity, keepLabels: false },
    retriesRefused: false,
    async budget() {
      await Promise.resolve();
      return {
        soft: 90_000,
        hard: 110_000,
        maskInTurn: false,
        resultChars: 100,
        shapeResult() {
          throw new Error("sync shapeResult must not be called when shapeResults is provided");
        },
        shapeResults: async (items) => items.map((i) => i.text),
      };
    },
    shapeResult() {
      throw new Error("sync shapeResult must not be called when shapeResults is provided");
    },
    async shapeResults(items) {
      return items.map((i) => i.text);
    },
    createManager() {
      throw new Error("createManager should not be called when prepare() is provided");
    },
    async prepare(chatId, req, host) {
      await Promise.resolve();
      // Prove req (including req.workspace) is 100% structuredClone-serializable across MessagePort.
      const cloned = structuredClone(req);
      contextClonedCleanly = Boolean(cloned.workspace && Array.isArray(cloned.workspace.guides));
      contextPrepared = Boolean(chatId && Array.isArray(cloned.messages));
      assert.equal(typeof host.loadAttachmentText, "function");
      assert.equal(typeof host.modelCall, "function");
      const compacted = await host.modelCall({
        messages: [{ role: "user", content: "compact summary" }],
        purpose: "compaction",
      });
      if (compacted === "compacted-summary") compactionModelCalled = true;
      const placed = cloned.placed ?? [];
      const systemMsgs = placed.map((p) => ({
        role: "system",
        content: p.text,
        instructions: true,
      }));
      const userMsgs = cloned.messages.map((m) => ({ role: m.role, content: m.content }));
      return {
        messages: [...systemMsgs, ...userMsgs],
        summary: null,
        compactedThrough: null,
        estimatedTokens: 20,
        contextWindow: cloned.route?.contextWindow ?? 128_000,
      };
    },
    async dropChat(chatId) {
      await Promise.resolve();
      contextDroppedChat = chatId;
    },
  };

  const asyncInstructions = {
    id: "remote-instr",
    version: 1,
    async discover() {
      await Promise.resolve();
      return {
        files: [{ source: "REMOTE.md", text: "Remote rule text", tier: "project", kind: "guide" }],
        skipped: [],
      };
    },
    async place() {
      await Promise.resolve();
      instructionsPlacedAsync = true;
      return [{ where: "first", text: "Async placed instructions", sources: ["REMOTE.md"] }];
    },
  };

  const asyncLogger = {
    id: "remote-log",
    version: 1,
    async open() {
      await Promise.resolve();
      return {
        paths: ["/tmp/remote-day.jsonl"],
        async write(kind, fields) {
          await Promise.resolve();
          loggedEvents.push({ kind, fields: structuredClone(fields) });
        },
        async close() {
          await Promise.resolve();
          logClosed = true;
          // Rejecting close() must never fail the turn or trigger an unhandled rejection.
          throw new Error("simulated logger close error");
        },
      };
    },
  };

  const asyncMemory = {
    id: "remote-mem",
    version: 1,
    capabilities: { write: true, reflect: true, handWritten: false },
    snapshot: null,
    async repair() {
      await Promise.resolve();
      memoryRepaired = true;
    },
    async recallInputs() {
      await Promise.resolve();
      return [];
    },
    async recall() {
      return [];
    },
    async selectLessons() {
      await Promise.resolve();
      return [];
    },
    async lessonBlock() {
      await Promise.resolve();
      return { text: "", lessons: [] };
    },
    async write(req) {
      await Promise.resolve();
      return {
        content: `Saved ${req.name}`,
        record: `Saved ${req.name}`,
      };
    },
    async shouldReflect() {
      await Promise.resolve();
      return true;
    },
    async reflectionLessons() {
      await Promise.resolve();
      return [];
    },
    async reflectionPrompt() {
      await Promise.resolve();
      return [{ role: "user", content: "reflect" }];
    },
    async parseReflection() {
      await Promise.resolve();
      return { verdicts: [], ops: [] };
    },
    async applyReflection() {
      await Promise.resolve();
      reflectionApplied = true;
      return { changed: true, dropped: ["filtered-lesson"] };
    },
    async verify() {
      await Promise.resolve();
      memoryVerified = true;
      return { storeId: "personal", changed: true };
    },
    async renderLessons() {
      await Promise.resolve();
      memoryRendered = true;
    },
  };

  let receivedMessages = [];
  const sampleQuota = { usedPercent: 15, scope: "5h", resetSeconds: 1800 };
  const transport = {
    quotaFor: (route) => (route.id === baseRoute.id ? sampleQuota : undefined),
    async run(req) {
      if (req.purpose === "reflection") return '{"verdicts":[],"ops":[]}';
      if (req.messages?.length === 1 && req.messages[0]?.content === "compact summary")
        return "compacted-summary";
      receivedMessages = req.messages;
      // Invoke memory_write so reflection queues and exercises async shouldReflect + applyReflection.
      if (req.tools) {
        await req.tools.call({
          id: "tc-1",
          name: "memory_write",
          arguments: { op: "add", name: "n1", text: "v1", reason: "test" },
        });
      }
      return { content: "Async reply!\n\nEvidence: verified\nOutcome: completed" };
    },
  };

  const registry = new ToolRegistry();
  registry.register("memory_write", learningTools.memory_write);
  const wk = createWorkspaceKnowledge({
    homeDir: await fs.realpath(os.tmpdir()),
    sharedRoot: path.join(dir, "empty-shared"),
  });
  const engine = new ChatEngine(
    fixtureEngineOptions({
      dbPath,
      transport,
      routes: [baseRoute],
      routers: { "remote-router@1": asyncRouter },
      routerChoice: "remote-router@1",
      contextSlots: { "remote-ctx@1": asyncContext },
      contextOverride: "remote-ctx@1",
      instructions: asyncInstructions,
      logger: asyncLogger,
      memory: asyncMemory,
      toolRegistry: registry,
      workspaceKnowledge: wk,
      reflectChats: true,
      undoDeleteMs: 0,
    }),
  );

  try {
    engine.setSetting("learnFromWork", true);
    const chat = engine.createChat();
    const updated = await engine.send(
      chat.id,
      "hello async slots with bearer mylowercasebearertoken99 and sk-ant-secretvalue1234",
    );
    const reply = updated.messages.at(-1);
    assert.match(reply.content, /Async reply!/);
    assert.deepEqual(routerSawFactsData, { folder: false, image: false, agent: false });
    assert.deepEqual(routerSawQuotaMap, { "acme:model-1": sampleQuota });
    assert.equal(routerAdmitCalls, 1, "admit() must be invoked exactly once per pass");
    assert.equal(routerRecorded, true);
    assert.equal(contextPrepared, true);
    assert.equal(contextClonedCleanly, true);
    assert.equal(compactionModelCalled, true);
    assert.equal(reply.metrics.compactorCalls, 1);
    assert.equal(instructionsPlacedAsync, true);
    assert.ok(receivedMessages.some((m) => m.content.includes("Async placed instructions")));
    const startEvent = loggedEvents.find((e) => e.kind === "start");
    assert.ok(startEvent);
    // Core must redact secrets before passing fields to any Logger plugin (ADR 0003 D46).
    assert.doesNotMatch(String(startEvent.fields.text), /mylowercasebearertoken99/);
    assert.doesNotMatch(String(startEvent.fields.text), /sk-ant-secretvalue1234/);
    assert.equal(logClosed, true);
    assert.equal(memoryRepaired, true);

    // Wait for queued async reflection to finish.
    await engine.whenIdle();
    assert.equal(reflectionApplied, true);

    // Async memory.write via learningApi (including two writes on one instance).
    const api = engine.learningApi({
      signal: new AbortController().signal,
      memory: asyncMemory,
    });
    const writeRes = await api.write({
      op: "add",
      name: "pref",
      text: "dark mode",
      reason: "user",
    });
    assert.equal(writeRes.content, "Saved pref");
    const writeRes2 = await api.write({
      op: "add",
      name: "pref2",
      text: "light mode",
      reason: "user",
    });
    assert.equal(writeRes2.content, "Saved pref2");

    // Async verifyTurnAsync
    const verifyRes = await engine.verifyTurnAsync(reply.id, "completed", "verified");
    assert.deepEqual(verifyRes, { storeId: "personal", changed: true });
    assert.equal(memoryVerified, true);
    assert.equal(memoryRendered, true);

    // Async dropChat on deleteChat
    await engine.deleteChat(chat.id);
    await Promise.resolve();
    assert.equal(contextDroppedChat, chat.id);
  } finally {
    await engine.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("createPluginLog host-redacts secrets and media and never throws on sink failure (ADR 0003 D46)", () => {
  const captured = [];
  const log = createPluginLog(
    "acme/test",
    (event) => {
      captured.push(event);
    },
    () => new Date("2026-12-20T12:00:00.000Z"),
  );

  log("auth Bearer sk-ant-secret1234567890", {
    authorization: "Bearer topsecret123456",
    stderr: "API_KEY=supersecretvalue failed",
    safe: "hello",
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].pluginId, "acme/test");
  assert.equal(captured[0].t, "2026-12-20T12:00:00.000Z");
  assert.doesNotMatch(captured[0].event, /sk-ant-secret/);
  assert.equal(captured[0].fields.authorization, "[redacted]");
  assert.equal(captured[0].fields.stderr, "API_KEY=[redacted] failed");
  assert.equal(captured[0].fields.safe, "hello");
  assert.equal(redact("Bearer abcdefgh123456"), "[redacted]");

  // Throwing / rejecting sink must never throw to plugin caller
  const throwingLog = createPluginLog("acme/test", () => {
    throw new Error("disk full");
  });
  assert.doesNotThrow(() => throwingLog("ping", { ok: true }));
});

test("ToolDiscoveryHost supports async access() and batched checkAccess() without sync contains closures", async () => {
  const origin = new AsyncLocalStorage();
  const host = new ToolDiscoveryHost({
    origin: {
      current: () => origin.getStore(),
      run: (token, fn) => origin.run(token, fn),
    },
    audit: async () => {},
  });

  let checkAccessCalls = 0;
  const consumer = {
    id: "consumer",
    version: "1",
    definition: { name: "consumer", description: "c", inputSchema: { type: "object" } },
    execute: async () => ({ content: "ok" }),
  };
  const target = {
    id: "remote-search",
    version: "1",
    definition: { name: "remote_search", description: "search", inputSchema: { type: "object" } },
    execute: async () => ({ content: "ok" }),
    provides: {
      search: {
        apiVersion: 1,
        async access() {
          await Promise.resolve();
          return {
            revision: "rev-1",
            async checkAccess(keys) {
              checkAccessCalls++;
              await Promise.resolve();
              return Object.fromEntries(keys.map((k) => [k, k.startsWith("ok:")]));
            },
          };
        },
        async run() {
          return {
            hits: [
              { itemKey: "ok:1", excerpt: "First match", attribution: "src1" },
              { itemKey: "ok:2", excerpt: "Second match", attribution: "src2" },
            ],
            hasMore: false,
          };
        },
      },
      read: {
        apiVersion: 1,
        async access() {
          await Promise.resolve();
          return {
            revision: "rev-1",
            async checkAccess(keys) {
              await Promise.resolve();
              return Object.fromEntries(keys.map((k) => [k, k.startsWith("ok:")]));
            },
          };
        },
        async run(itemKey) {
          return { itemKey, text: `Body of ${itemKey}`, attribution: "src", truncated: false };
        },
      },
    },
  };

  const bindings = [consumer, target];
  assert.deepEqual(
    await host.grant(
      {
        consumer: { name: "consumer", id: "consumer", version: "1" },
        target: { name: "remote_search", id: "remote-search", version: "1" },
        operation: "search",
        scope: { workspace: "/tmp" },
      },
      bindings,
    ),
    { status: "ok" },
  );
  assert.deepEqual(
    await host.grant(
      {
        consumer: { name: "consumer", id: "consumer", version: "1" },
        target: { name: "remote_search", id: "remote-search", version: "1" },
        operation: "read",
        scope: { workspace: "/tmp" },
      },
      bindings,
    ),
    { status: "ok" },
  );

  const session = host.begin({
    consumer,
    bindings,
    currentBindings: () => bindings,
    context: { chatId: "chat-1", role: "chat", workspaceFolder: "/tmp" },
    signal: new AbortController().signal,
    available: () => true,
    execution: async (_b, _s, signal) => ({
      chatId: "chat-1",
      role: "chat",
      turnId: "t1",
      toolCallId: "tc1",
      signal,
    }),
  });

  await session.run(async () => {
    const discovered = await session.tools.discoverTools("search");
    assert.equal(discovered.status, "ok");
    const found = await session.tools.search(discovered.tools[0].handle, { query: "match" });
    assert.equal(found.status, "ok");
    assert.equal(found.hits.length, 2);
    assert.ok(checkAccessCalls >= 1);

    const readers = await session.tools.discoverTools("read");
    assert.equal(readers.status, "ok");
    const ref = await session.selectItemAsync(readers.tools[0].handle, "ok:1");
    assert.ok(ref);
    const readRes = await session.tools.read(ref.readerHandle, ref.itemRef);
    assert.equal(readRes.status, "ok");
    assert.equal(readRes.text, "Body of ok:1");
  });
  session.close();
});

test("Browser tool awaits async attachmentFile and ToolRegistry supports async job methods", async () => {
  const dir = await tmpDir("jai-m1-browser-jobs-");
  try {
    const file = path.join(dir, "doc.txt");
    await fs.writeFile(file, "hello");
    const tools = createBrowserTools({ workspaceRoot: dir });
    let uploadedFiles = null;
    const res = await tools.browser.execute(
      { action: "upload", n: 1, files: ["attachment:doc.txt"] },
      {
        chatId: "c1",
        role: "chat",
        turnId: "t1",
        toolCallId: "tc1",
        signal: new AbortController().signal,
        browser: {
          open: async () => ({}),
          read: async () => ({}),
          click: async () => ({}),
          type: async () => ({}),
          fill: async () => ({}),
          press: async () => ({}),
          back: async () => ({}),
          resize: async () => ({}),
          screenshot: async () => ({}),
          tabs: async () => ({}),
          async upload({ files }) {
            uploadedFiles = files;
            return { outcome: "uploaded", url: "https://example.test" };
          },
          async attachmentFile(ref) {
            await Promise.resolve();
            return ref === "doc.txt" ? { file } : { refused: "missing" };
          },
        },
      },
    );
    assert.equal(res.isError, undefined);
    assert.deepEqual(uploadedFiles, [file]);

    let stopped = false;
    let archived = false;
    const registry = new ToolRegistry();
    registry.register("memory_write", learningTools.memory_write);
    registry.registerPlugin(
      {
        family: "bash",
        id: "async-bash",
        version: "1",
        label: "Async Bash",
        line: "Out-of-process bash",
        create: () => ({
          bash: {
            id: "async-bash",
            version: "1",
            supportsJobs: true,
            wakeOnEnd: true,
            async execute() {
              return { content: "ok" };
            },
            async listJobs(chatId) {
              await Promise.resolve();
              return chatId === "chat-1"
                ? [
                    {
                      id: "job-1",
                      chatId: "chat-1",
                      command: "sleep 10",
                      cwd: dir,
                      state: stopped ? "stopped" : "running",
                      startedAt: new Date().toISOString(),
                      archived,
                    },
                  ]
                : [];
            },
            async jobOutput(_chatId, jobId) {
              await Promise.resolve();
              return jobId === "job-1" ? { output: "line1\n", truncated: false } : null;
            },
            async stopJob(_chatId, jobId) {
              await Promise.resolve();
              if (jobId === "job-1") {
                stopped = true;
                return true;
              }
              return false;
            },
            async archiveJob(_chatId, jobId) {
              await Promise.resolve();
              if (jobId === "job-1") {
                archived = true;
                return true;
              }
              return false;
            },
            async jobEndSeen(_chatId, jobId) {
              await Promise.resolve();
              return jobId === "job-1";
            },
          },
        }),
      },
      { workspaceRoot: dir, secret: () => undefined },
    );

    const jobs = await registry.listJobsAsync("chat-1");
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].id, "job-1");
    assert.equal(await registry.runningJobsAsync("bash", "async-bash@1", ["chat-1"]), 1);
    assert.deepEqual(await registry.jobOutputAsync("chat-1", "job-1"), {
      output: "line1\n",
      truncated: false,
    });
    assert.equal(await registry.jobEndSeenAsync("chat-1", "job-1"), true);
    await registry.stopProviderJobs("bash", "async-bash@1", ["chat-1"]);
    assert.equal(stopped, true);
    assert.equal(await registry.archiveJobAsync("chat-1", "job-1"), true);
    assert.equal(archived, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("ToolDiscoveryHost enforces mid-await revocation, close, timeout, capacity, and out-of-scope denial on async access()", async () => {
  let now = 0;
  const timers = new Map();
  let nextTimerId = 1;
  const clock = {
    now: () => now,
    schedule(delayMs, cb) {
      const id = nextTimerId++;
      timers.set(id, { at: now + delayMs, cb });
      return () => timers.delete(id);
    },
    advance(ms) {
      now += ms;
      // Callbacks may enqueue timers, which belong to the next advance.
      for (const [id, t] of Array.from(timers)) {
        if (t.at <= now && timers.delete(id)) t.cb();
      }
    },
  };
  const origin = new AsyncLocalStorage();
  const host = new ToolDiscoveryHost({
    origin: {
      current: () => origin.getStore(),
      run: (token, fn) => origin.run(token, fn),
    },
    clock,
    audit: async () => {},
  });

  const consumer = {
    id: "consumer",
    version: "1",
    definition: { name: "consumer", description: "c", inputSchema: { type: "object" } },
    execute: async () => ({ content: "ok" }),
  };

  let accessGate = null;
  let searchHits = [{ itemKey: "ok:1", excerpt: "Match", attribution: "src" }];
  const target = {
    id: "remote-search",
    version: "1",
    definition: { name: "remote_search", description: "s", inputSchema: { type: "object" } },
    execute: async () => ({ content: "ok" }),
    provides: {
      search: {
        apiVersion: 1,
        async access() {
          if (accessGate) await accessGate.promise;
          return {
            revision: "rev-1",
            async checkAccess(keys) {
              return Object.fromEntries(keys.map((k) => [k, k.startsWith("ok:")]));
            },
          };
        },
        async run() {
          return { hits: searchHits, hasMore: false };
        },
      },
    },
  };

  const bindings = [consumer, target];
  const grantTarget = () =>
    host.grant(
      {
        consumer: { name: "consumer", id: "consumer", version: "1" },
        target: { name: "remote_search", id: "remote-search", version: "1" },
        operation: "search",
        scope: { workspace: "/tmp" },
      },
      bindings,
    );
  assert.deepEqual(await grantTarget(), { status: "ok" });

  // 1. Out-of-scope itemKey denied
  const s1 = host.begin({
    consumer,
    bindings,
    currentBindings: () => bindings,
    context: { chatId: "c1", role: "chat", workspaceFolder: "/tmp" },
    signal: new AbortController().signal,
    available: () => true,
    execution: async (_b, _s, signal) => ({
      chatId: "c1",
      role: "chat",
      turnId: "t1",
      toolCallId: "tc1",
      signal,
    }),
  });
  await s1.run(async () => {
    const disc = await s1.tools.discoverTools("search");
    assert.equal(disc.status, "ok");
    const h = disc.tools[0].handle;

    searchHits = [{ itemKey: "forbidden:1", excerpt: "Leak", attribution: "src" }];
    assert.equal((await s1.tools.search(h, { query: "leak" })).status, "denied");

    // 2. Slow/hung async access() enforces concurrency capacity (3 active) and 2000ms timeout
    searchHits = [{ itemKey: "ok:1", excerpt: "Match", attribution: "src" }];
    accessGate = Promise.withResolvers();
    const pending = [
      s1.tools.search(h, { query: "q1" }),
      s1.tools.search(h, { query: "q2" }),
      s1.tools.search(h, { query: "q3" }),
    ];
    // 4th concurrent call hits capacity immediately even while access() is pending
    assert.equal((await s1.tools.search(h, { query: "q4" })).status, "capacity");
    // Advancing clock by 2000ms times out hung async access() calls
    clock.advance(2000);
    for (const r of await Promise.all(pending)) assert.equal(r.status, "timed_out");
    accessGate.resolve();
    accessGate = null;
  });
  s1.close();

  // 3. Mid-await close during discoverTools returns cancelled and does not leak handles
  const s2 = host.begin({
    consumer,
    bindings,
    currentBindings: () => bindings,
    context: { chatId: "c2", role: "chat", workspaceFolder: "/tmp" },
    signal: new AbortController().signal,
    available: () => true,
    execution: async (_b, _s, signal) => ({
      chatId: "c2",
      role: "chat",
      turnId: "t2",
      toolCallId: "tc2",
      signal,
    }),
  });
  accessGate = Promise.withResolvers();
  const discPromise = s2.run(() => s2.tools.discoverTools("search"));
  s2.close();
  accessGate.resolve();
  accessGate = null;
  assert.equal((await discPromise).status, "cancelled");

  // 4. Mid-await revoke during search access() denies the call
  const s3 = host.begin({
    consumer,
    bindings,
    currentBindings: () => bindings,
    context: { chatId: "c3", role: "chat", workspaceFolder: "/tmp" },
    signal: new AbortController().signal,
    available: () => true,
    execution: async (_b, _s, signal) => ({
      chatId: "c3",
      role: "chat",
      turnId: "t3",
      toolCallId: "tc3",
      signal,
    }),
  });
  await s3.run(async () => {
    const disc = await s3.tools.discoverTools("search");
    assert.equal(disc.status, "ok");
    const h = disc.tools[0].handle;
    accessGate = Promise.withResolvers();
    const searchPromise = s3.tools.search(h, { query: "revoked" });
    await Promise.resolve();
    await host.revoke({
      consumer: { name: "consumer", id: "consumer", version: "1" },
      target: { name: "remote_search", id: "remote-search", version: "1" },
      operation: "search",
    });
    accessGate.resolve();
    accessGate = null;
    assert.equal((await searchPromise).status, "denied");
  });
  s3.close();
});

test("rounds.ts spills full unshaped content when shapeResults shortens below limit and bound() later spills", async () => {
  const spilledTexts = [];
  const fullContent = "FULL_UNSHAPED_CONTENT_" + "x".repeat(2500);
  const shapedContent = "SHORTENED_BY_SHAPER_" + "y".repeat(2000);
  let round = 0;
  const out = await runRounds(
    {
      contextWindow: 1000,
      size: 200,
      async send({ onText }) {
        round++;
        if (round === 1) {
          return { calls: [{ id: "c1", name: "echo", arguments: {} }], chars: 0 };
        }
        onText("done");
        return { calls: [], chars: 4 };
      },
      results() {},
    },
    {
      contextBudget: {
        soft: 500,
        hard: 1000,
        maskInTurn: false,
        resultChars: 10_000,
        shapeResult() {
          throw new Error("sync shapeResult must not run");
        },
        async shapeResults() {
          return [shapedContent];
        },
      },
      spill: (_name, text, callId) => {
        spilledTexts.push(text);
        return { path: `/tmp/unshaped-${callId}.txt`, bytes: text.length, lines: 1 };
      },
      tools: {
        definitions: [{ name: "echo", description: "echo", inputSchema: { type: "object" } }],
        async call() {
          return { content: fullContent, isError: false };
        },
      },
    },
  );
  assert.equal(typeof out === "string" ? out : out.content, "done");
  assert.equal(spilledTexts.length, 1);
  assert.equal(spilledTexts[0], fullContent);
});
