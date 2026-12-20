import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { ToolRegistry } from "../src/tools/registry.ts";
import { createMacTools, loadToolProfile } from "../../core/src/mac-tools.ts";
import { createBashTool } from "@jai/bash-plugin/bash";
import { TurnTools } from "../src/tools/run.ts";
import { TURN_TOOL_CALLS } from "../src/tools/limits.ts";
import { runRounds } from "../src/rounds.ts";

const route = { id: "one", provider: "test", account: "a", model: "model" };
const plugin = (version, execute = async () => ({ content: `result-${version}` })) => ({
  id: "test",
  version,
  execute,
});
function fixture(t, options) {
  const dir = mkdtempSync(join(tmpdir(), "jai-tool-"));
  const dbPath = join(dir, "chats.sqlite");
  let engine = new FixtureChatEngine({ dbPath, routes: [route], ...options });
  t.after(() => {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    engine,
    dir,
    reopen() {
      engine.close();
      engine = new FixtureChatEngine({ dbPath, routes: [route], ...options });
      return engine;
    },
  };
}
const call = (tools, id, command = "pwd") =>
  tools.call({ id, name: "bash", arguments: { command } });

test("trusted launch profile selects a replacement and validates choices", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "profile.mjs");
  writeFileSync(
    file,
    "export default { selection: { bash: 'alt@2' }, alternatives: { bash: [{ id: 'alt', version: '2', execute: async () => ({ content: 'ok' }) }] } }",
  );
  assert.equal(
    createMacTools({ workspaceRoot: dir, ...(await loadToolProfile(file)) }).snapshot()[0].id,
    "alt",
  );
  await assert.rejects(loadToolProfile("https://example.com/p.mjs"), /absolute local/);
});

test("selection snapshots, deduplication, conflicting IDs, validation and audit", async (t) => {
  let executions = 0;
  const registry = new ToolRegistry()
    .register(
      "bash",
      plugin("1", async () => {
        executions++;
        return { content: "result-marker" };
      }),
    )
    .register("bash", plugin("2"));
  const gate = Promise.withResolvers();
  const f = fixture(t, {
    toolRegistry: registry,
    routes: async () => {
      await gate.promise;
      return [route];
    },
    transport: {
      async run({ tools }) {
        const first = await call(tools, "id", "command-marker");
        assert.deepEqual(await call(tools, "id", "command-marker"), first);
        assert.match((await call(tools, "id", "other")).content, /Conflicting/);
        assert.equal(
          (
            await tools.call({
              id: "invalid",
              name: "bash",
              arguments: { command: "ok", extra: 1 },
            })
          ).isError,
          true,
        );
        return first.content;
      },
    },
  });
  const chat = f.engine.createChat();
  const running = f.engine.send(chat.id, "hello");
  registry.select({ bash: "test@2" });
  gate.resolve();
  await running;
  assert.equal(executions, 1);
  const [audit] = f.engine.listToolCalls(chat.id);
  assert.equal(audit.version, "1");
  assert.match(audit.arguments, /command-marker/);
  assert.match(audit.result, /result-marker/);
  assert.equal(f.reopen().listToolCalls(chat.id)[0].status, "complete");
});

test("unsupported routes never expose a tool bridge", async (t) => {
  let called = 0;
  const registry = new ToolRegistry().register(
    "bash",
    plugin("1", async () => {
      called++;
      return { content: "bad" };
    }),
  );
  const f = fixture(t, {
    toolRegistry: registry,
    routes: [{ ...route, supportsTools: false }],
    transport: {
      async run({ tools }) {
        assert.equal(tools, undefined);
        return "text";
      },
    },
  });
  const chat = f.engine.createChat();
  await f.engine.send(chat.id, "hello");
  assert.equal(called, 0);
  assert.equal(f.engine.listToolCalls(chat.id).length, 0);
});

test("call budget is bounded and quota errors after dispatch do not retry", async (t) => {
  const registry = new ToolRegistry().register("bash", plugin("1"));
  let runs = 0;
  const f = fixture(t, {
    toolRegistry: registry,
    routes: [route, { ...route, id: "two", account: "b" }],
    transport: {
      isQuotaError: () => true,
      async run({ tools }) {
        runs++;
        for (let i = 0; i < TURN_TOOL_CALLS; i++)
          assert.equal((await call(tools, String(i))).isError, false);
        assert.equal(tools.exhausted, false);
        const refused = await call(tools, "over");
        assert.equal(refused.isError, true);
        assert.match(refused.content, new RegExp(`${TURN_TOOL_CALLS} tool calls`));
        assert.equal(tools.exhausted, true);
        throw Error("quota");
      },
    },
  });
  const chat = f.engine.createChat();
  await assert.rejects(f.engine.send(chat.id, "run"), /quota/);
  assert.equal(runs, 1);
  assert.equal(f.engine.listToolCalls(chat.id).length, TURN_TOOL_CALLS);
});

test("a turn allows more than 12 calls, up to 100; call 101 is refused with an error result and the model still answers", async (t) => {
  assert.equal(TURN_TOOL_CALLS, 100);
  const registry = new ToolRegistry().register("bash", plugin("1"));
  const results = [];
  const f = fixture(t, {
    toolRegistry: registry,
    transport: {
      async run({ tools }) {
        // A fake bridge: it calls tools until one is refused, then answers.
        for (let i = 1; i <= 101; i++) {
          const result = await call(tools, `c${i}`);
          results.push(result);
          if (tools.exhausted) break;
        }
        assert.equal(tools.exhausted, true);
        return "final answer";
      },
    },
  });
  const chat = f.engine.createChat();
  const reply = await f.engine.send(chat.id, "run");
  assert.equal(results.length, 101);
  assert.equal(
    results.slice(0, 100).every((r) => !r.isError),
    true,
  );
  assert.equal(results[100].isError, true);
  assert.equal(f.engine.listToolCalls(chat.id).length, 100);
  assert.match(JSON.stringify(reply), /final answer/);
});

test("raw tool inputs and results do not enter later model context", async (t) => {
  const registry = new ToolRegistry().register(
    "bash",
    plugin("1", async () => ({ content: "secret-result-marker" })),
  );
  let calls = 0;
  const f = fixture(t, {
    toolRegistry: registry,
    transport: {
      async run({ tools, messages }) {
        if (!calls++) {
          await call(tools, "id", "secret-command-marker");
          return "visible answer";
        }
        const text = JSON.stringify(messages);
        assert.match(text, /visible answer/);
        assert.doesNotMatch(text, /secret-command-marker|secret-result-marker/);
        return "done";
      },
    },
  });
  const chat = f.engine.createChat();
  await f.engine.send(chat.id, "first");
  await f.engine.send(chat.id, "second");
});

test("retrieval and compaction exclude tool records while preserving visible parent text", async (t) => {
  const registry = new ToolRegistry().register(
    "bash",
    plugin("1", async () => ({ content: "private-result-marker" })),
  );
  const prompts = [],
    compacted = [];
  let turn = 0;
  const f = fixture(t, {
    toolRegistry: registry,
    contextManager: new (await import("../../plugins/context/src/context.ts")).ContextManager({
      contextWindow: 600,
      recentTurns: 1,
    }),
    compactor: {
      async compact(input) {
        compacted.push(JSON.stringify(input));
        return "summary of visible facts";
      },
    },
    transport: {
      async run({ tools, messages }) {
        prompts.push(JSON.stringify(messages));
        if (turn++ === 0) {
          await call(tools, "id", "private-command-marker");
          return "visible-parent-marker " + "detail ".repeat(200);
        }
        return "visible response " + "detail ".repeat(200);
      },
    },
  });
  const chat = f.engine.createChat();
  await f.engine.send(chat.id, "first visible topic");
  await f.engine.send(chat.id, "second visible topic");
  await f.engine.send(chat.id, "visible topic again");
  assert.ok(compacted.length > 0);
  assert.match(compacted.join(" "), /visible-parent-marker/);
  assert.doesNotMatch(
    [...prompts, ...compacted].join(" "),
    /private-command-marker|private-result-marker/,
  );
  assert.match(f.engine.listToolCalls(chat.id)[0].arguments, /private-command-marker/);
});

test("versions change only subsequent sends and retries before dispatch preserve selection", async (t) => {
  const registry = new ToolRegistry().register("bash", plugin("1")).register("bash", plugin("2"));
  const trace = [];
  const f = fixture(t, {
    toolRegistry: registry,
    routes: [route, { ...route, id: "two", account: "b" }],
    transport: {
      isQuotaError: () => true,
      async run({ route: selected, tools }) {
        trace.push(selected.id);
        if (trace.length === 1) {
          registry.select({ bash: "test@2" });
          throw Error("quota");
        }
        return (await call(tools, `call-${trace.length}`)).content;
      },
    },
  });
  const chat = f.engine.createChat();
  assert.equal((await f.engine.send(chat.id, "first")).messages.at(-1).content, "result-1");
  assert.equal((await f.engine.send(chat.id, "second")).messages.at(-1).content, "result-2");
  assert.deepEqual(trace, ["one", "two", "one"]);
  assert.deepEqual(
    f.engine.listToolCalls(chat.id).map((c) => c.version),
    ["1", "2"],
  );
});

test("restart marks unfinished tool calls interrupted", async (t) => {
  const f = fixture(t, { transport: { run: async () => "answer" } });
  const chat = f.engine.createChat();
  await f.engine.send(chat.id, "hello");
  const messageId = f.engine.getChat(chat.id).messages.at(-1).id;
  f.engine.db
    .prepare(`INSERT INTO tool_calls(id,message_id,invocation_id,call_id,name,implementation,version,arguments,status,started_at)
    VALUES('pending',?,'invocation','call','bash','test','1','{}','running','2026-01-01')`)
    .run(messageId);
  assert.equal(f.reopen().listToolCalls(chat.id)[0].status, "interrupted");
});

test(
  "Bash flood preserves both streams and exit status in engine history",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "jai-flood-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const registry = new ToolRegistry().register("bash", createBashTool({ workspaceRoot: root }));
    const responses = [];
    const f = fixture(t, {
      toolRegistry: registry,
      transport: {
        async run({ tools }) {
          responses.push(
            await call(
              tools,
              "out",
              "yes '😀' | head -c 100000; printf 'stderr-marker' >&2; exit 7",
            ),
          );
          responses.push(
            await call(
              tools,
              "err",
              "yes '😀' | head -c 100000 >&2; printf 'stdout-marker'; exit 8",
            ),
          );
          return "done";
        },
      },
    });
    const chat = f.engine.createChat();
    await f.engine.send(chat.id, "run");
    const history = f.engine.listToolCalls(chat.id);
    for (const [i, marker, status] of [
      [0, "stderr-marker", 7],
      [1, "stdout-marker", 8],
    ]) {
      const result = responses[i];
      assert.equal(result.isError, true);
      assert.ok(result.content.length <= 16_000);
      assert.match(result.content, new RegExp(marker));
      assert.match(result.content, new RegExp(`\\[exit ${status}\\]$`));
      assert.match(result.content, /output truncated/);
      assert.doesNotMatch(
        result.content,
        /\uFFFD|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u,
      );
      assert.equal(history[i].status, "error");
      assert.equal(history[i].result, result.content);
    }
  },
);

test("managed contract is opt-in and validates flat action arguments deterministically", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-contract-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registry = createMacTools({
    workspaceRoot: dir,
    alternatives: { bash: [plugin("3"), { ...plugin("4"), supportsJobs: true }] },
  });
  const [managed] = registry.snapshot();
  assert.equal(`${managed.id}@${managed.version}`, "mac-managed-bash@1");
  assert.deepEqual(managed.parse({ command: "pwd" }), { command: "pwd" });
  assert.deepEqual(managed.parse({ command: "serve", action: "start" }), {
    action: "start",
    command: "serve",
  });
  assert.deepEqual(managed.parse({ cursor: 0, jobId: "job-1", action: "tail" }), {
    action: "tail",
    jobId: "job-1",
    cursor: 0,
  });
  for (const invalid of [
    {},
    { action: "start" },
    { action: "list", command: "pwd" },
    { action: "status", jobId: "../bad" },
    { action: ["status"], jobId: "job-1" },
    { action: "stop", jobId: "a", cursor: 0 },
    { action: "tail", jobId: "a", cursor: -1 },
    { action: "tail", jobId: "a", cursor: 1.5 },
    { action: "start", command: "x", preview: true },
    { command: "x", action: undefined },
  ]) {
    assert.throws(() => managed.parse(invalid));
  }
  assert.equal(managed.definition.inputSchema.properties.cursor.type, "integer");
  assert.equal(Object.hasOwn(managed.definition.inputSchema.properties, "preview"), false);
  assert.match(managed.definition.description, /filesystem and network/);
  assert.match(managed.definition.description, /bind its own port/);
  for (const key of ["mac-bash@1", "test@3"]) {
    const [legacy] = registry.snapshot({ bash: key });
    assert.deepEqual(Object.keys(legacy.definition.inputSchema.properties), ["command"]);
    assert.throws(() => legacy.parse({ action: "list" }));
  }
  assert.deepEqual(registry.snapshot({ bash: "test@4" })[0].parse({ action: "list" }), {
    action: "list",
  });
});

test("shutdown initiates all implementations once while an engine run is active", async (t) => {
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let stops = 0;
  const registry = new ToolRegistry()
    .register("bash", {
      ...plugin("1"),
      shutdown() {
        stops++;
        return gate.promise;
      },
    })
    .register("bash", {
      ...plugin("2"),
      shutdown() {
        stops++;
      },
    });
  const f = fixture(t, {
    toolRegistry: registry,
    transport: {
      async run({ signal }) {
        entered.resolve();
        await new Promise((resolve, reject) =>
          signal.addEventListener("abort", () => reject(Error("aborted")), { once: true }),
        );
      },
    },
  });
  const chat = f.engine.createChat();
  const run = f.engine.send(chat.id, "run");
  await entered.promise;
  const shutdown = f.engine.shutdown();
  assert.equal(stops, 2);
  assert.equal(f.engine.shutdown(), shutdown);
  assert.equal(registry.shutdown(), shutdown);
  assert.throws(() => f.engine.close(), /active/);
  await assert.rejects(run, /aborted/);
  await assert.rejects(f.engine.send(chat.id, "again"), /shutting down/);
  gate.resolve();
  await shutdown;
});

test("shutdown waits for every implementation even when one fails", async () => {
  const gate = Promise.withResolvers();
  const registry = new ToolRegistry()
    .register("bash", {
      ...plugin("1"),
      shutdown() {
        throw Error("shutdown failure");
      },
    })
    .register("bash", {
      ...plugin("2"),
      shutdown() {
        return gate.promise;
      },
    });
  let settled = false;
  const shutdown = registry.shutdown().finally(() => {
    settled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  gate.resolve();
  await assert.rejects(shutdown, /Tool shutdown failed/);
  assert.equal(settled, true);
});

test("existing custom mac-bash@2 profile remains selectable and executable", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-existing-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registry = createMacTools({
    workspaceRoot: dir,
    alternatives: {
      bash: [
        {
          id: "mac-bash",
          version: "2",
          execute: async (args) => ({ content: `custom: ${args.command}` }),
        },
      ],
    },
    selection: { bash: "mac-bash@2" },
  });
  const [binding] = registry.snapshot();
  assert.equal(`${binding.id}@${binding.version}`, "mac-bash@2");
  assert.deepEqual(Object.keys(binding.definition.inputSchema.properties), ["command"]);
  assert.throws(() => binding.parse({ action: "list" }));
  assert.deepEqual(await binding.execute(binding.parse({ command: "pwd" })), {
    content: "custom: pwd",
  });
});

test("role policy filters advertisement and is checked again at dispatch", async () => {
  const contract = (name, roles) => ({
    name,
    description: name,
    roles,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    parse: () => ({}),
  });
  for (const role of ["admin", "coordinator", "thread"])
    assert.throws(() => new ToolRegistry([contract("bad", [role])]), /Invalid roles/);
  assert.throws(() => new ToolRegistry([contract("bad", [])]), /Invalid roles/);
  const ran = [];
  const registry = new ToolRegistry([
    contract("everyone", undefined),
    contract("chat_only", ["chat"]),
    contract("agent_only", ["agent"]),
  ]);
  for (const name of ["everyone", "chat_only", "agent_only"])
    registry.register(name, {
      id: name,
      version: "1",
      execute: async (_input, execution) => {
        ran.push([name, execution.role]);
        return { content: name };
      },
    });
  const history = { start: { run() {} }, finish: { run() {} } };
  for (const [role, visible] of [
    ["chat", ["everyone", "chat_only"]],
    ["agent", ["everyone", "agent_only"]],
  ]) {
    const turn = new TurnTools({
      bindings: registry.snapshot(),
      history,
      chatId: "chat",
      messageId: "message",
      signal: new AbortController().signal,
      role,
    });
    await turn.withTools(route, async (bridge) => {
      assert.deepEqual(
        bridge.definitions.map((d) => d.name),
        visible,
      );
      for (const name of ["everyone", "chat_only", "agent_only"]) {
        const result = await bridge.call({ id: `${role}-${name}`, name, arguments: {} });
        assert.equal(result.isError, !visible.includes(name), `${role} calling ${name}`);
      }
    });
  }
  assert.deepEqual(ran, [
    ["everyone", "chat"],
    ["chat_only", "chat"],
    ["everyone", "agent"],
    ["agent_only", "agent"],
  ]);
});

test("a per-role description variant replaces the description and named parameter descriptions where definitions are advertised, and nothing else", async () => {
  const schema = {
    type: "object",
    properties: {
      to: { type: "string", description: "base to" },
      text: { type: "string", description: "base text" },
    },
    required: ["to"],
    additionalProperties: false,
  };
  const contract = {
    name: "say",
    description: "base",
    roles: ["chat", "agent"],
    inputSchema: schema,
    parse: (input) => input,
    variants: {
      agent: { description: "for agents", params: { to: "agent to" } },
    },
  };
  assert.throws(
    () => new ToolRegistry([{ ...contract, variants: { admin: { description: "x" } } }]),
    /Invalid description variants/,
  );
  const registry = new ToolRegistry([contract]).register("say", {
    id: "s",
    version: "1",
    execute: async () => ({ content: "said" }),
  });
  const history = { start: { run() {} }, finish: { run() {} } };
  const seen = {};
  for (const role of ["chat", "agent"]) {
    const turn = new TurnTools({
      bindings: registry.snapshot(),
      history,
      chatId: "c",
      messageId: "m",
      signal: new AbortController().signal,
      role,
    });
    await turn.withTools(route, async (bridge) => {
      seen[role] = bridge.definitions[0];
      assert.equal(
        (await bridge.call({ id: "x", name: "say", arguments: { to: "p" } })).content,
        "said",
      );
    });
  }
  assert.deepEqual([seen.chat.description, seen.agent.description], ["base", "for agents"]);
  assert.deepEqual(
    [seen.chat, seen.agent].map((d) => d.inputSchema.properties.to.description),
    ["base to", "agent to"],
  );
  assert.deepEqual(
    [
      seen.agent.inputSchema.properties.text.description,
      seen.agent.inputSchema.required,
      seen.agent.name,
    ],
    ["base text", ["to"], "say"],
  );
  assert.ok(Object.isFrozen(seen.agent));
  assert.equal(registry.snapshot()[0].definition.description, "base");

  // A contract's words of the moment (atTurn) are asked each time the tools are listed, over the role's own wording.
  let zone = "Europe/Istanbul";
  const [now] = new ToolRegistry([
    { ...contract, atTurn: () => ({ params: { text: `in ${zone}` } }) },
  ])
    .register("say", { id: "s", version: "1", execute: async () => ({ content: "said" }) })
    .snapshot();
  const words = (role) => now.definitionFor(role).inputSchema.properties;
  assert.deepEqual(
    [words("agent").to.description, words("agent").text.description],
    ["agent to", "in Europe/Istanbul"],
  );
  zone = "Pacific/Honolulu";
  assert.equal(words("chat").text.description, "in Pacific/Honolulu");
  assert.ok(Object.isFrozen(now.definitionFor("chat")));
  assert.equal(now.definition.inputSchema.properties.text.description, "base text");
});

test("the removed slot names are not mapped: a stale tool selection fails with the unknown implementation error", () => {
  const dir = mkdtempSync(join(tmpdir(), "jai-stale-selection-"));
  try {
    const registry = createMacTools({ workspaceRoot: dir });
    for (const slot of [
      "task_start",
      "task_list",
      "task_cancel",
      "thread_start",
      "thread_message",
      "thread_resolve",
      "thread_report",
      "memory_remember",
      "memory_propose",
      "history_search",
    ]) {
      assert.throws(
        () => registry.snapshot({ [slot]: "jai-agents@1" }),
        new RegExp(`Unknown ${slot} implementation`),
      );
    }
    assert.deepEqual(
      registry.snapshot({ agent_start: "jai-agents@1" }).map((b) => b.definition.name),
      [
        "bash",
        "web_search",
        "web_fetch",
        "agent_start",
        "agent_message",
        "ask_user",
        "notify_user",
        "work_in",
        "memory_write",
        "schedule_list",
        "schedule_runs",
        "schedule_create",
        "schedule_change",
        "schedule_delete",
        "email_search",
        "email_read",
        "calendar_read",
        "todo_read",
        "calendar_create",
        "calendar_change",
        "calendar_delete",
        "calendar_answer",
        "todo_create",
        "todo_change",
        "todo_delete",
        "email_draft",
        "email_mark",
        "email_move",
        "email_trash",
        "skill_read",
        "skill_search",
        "skill_write",
        "memory_read",
        "memory_search",
        "chat_search",
        "chat_read",
        "attachment_read",
        "view_image",
        "browser",
        "browser_screenshot",
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read-only slots are marked parallel by their contract, and parallel calls are admitted and recorded in call order", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jai-parallel-"));
  try {
    const mac = createMacTools({ workspaceRoot: dir });
    assert.deepEqual(
      mac
        .snapshot()
        .filter((b) => b.definition.parallel)
        .map((b) => b.definition.name),
      [
        "web_search",
        "web_fetch",
        "schedule_list",
        "schedule_runs",
        "email_search",
        "email_read",
        "calendar_read",
        "todo_read",
        "skill_read",
        "skill_search",
        "memory_read",
        "memory_search",
        "chat_search",
        "chat_read",
        "attachment_read",
        "view_image",
      ],
    );
    await mac.shutdown();
    const contract = {
      name: "lookup",
      description: "Look up.",
      parallel: true,
      inputSchema: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: false,
      },
      parse: (input) => ({ key: String(input.key) }),
    };
    const registry = new ToolRegistry([contract]).register("lookup", {
      id: "slow",
      version: "1",
      execute: async ({ key }) => {
        await new Promise((resolve) => setTimeout(resolve, key === "a" ? 30 : 1));
        return { content: key };
      },
    });
    const engine = new FixtureChatEngine({
      dbPath: join(dir, "chats.sqlite"),
      transport: { run: async () => "ok" },
      routes: [{ id: "r", provider: "p", model: "m" }],
      retriever: null,
    });
    const chat = engine.createChat("parallel");
    const done = await engine.send(chat.id, "go");
    const turn = new TurnTools({
      bindings: registry.snapshot(),
      history: engine.toolHistory,
      chatId: chat.id,
      messageId: done.messages.at(-1).id,
      signal: new AbortController().signal,
      maxCalls: 2,
    });
    const results = await turn.withTools({ id: "r", provider: "p", model: "m" }, (tools) =>
      runRounds(
        {
          size: 10,
          contextWindow: 100_000,
          n: 0,
          async send({ onText }) {
            if (this.n++) {
              onText("done");
              return { calls: [], chars: 0 };
            }
            return {
              calls: ["a", "b", "c"].map((key) => ({
                id: key,
                name: "lookup",
                arguments: { key },
              })),
              chars: 10,
            };
          },
          results(list) {
            this.list = list;
          },
        },
        { tools },
      ).then(function () {
        return engine.listToolCalls(chat.id);
      }),
    );
    // The cap of two admits the first two calls in call order, although the second finishes first; the third is refused.
    assert.deepEqual(
      results.map((r) => [JSON.parse(r.arguments).key, r.status]),
      [
        ["a", "complete"],
        ["b", "complete"],
      ],
    );
    assert.equal(turn.exhausted, true);
    await engine.whenIdle();
    engine.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bash refuses commands that print or export Keychain secrets, says why, and allows an identity check", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-keychain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registry = createMacTools({
    workspaceRoot: dir,
    alternatives: {
      bash: [
        plugin("3"),
        { ...plugin("4"), supportsJobs: true },
        { ...plugin("5"), supportsJobs: true, keepsRunning: true },
      ],
    },
  });
  const refused = [
    "security dump-keychain | grep notary",
    "security dump-keychain -d login.keychain",
    "security find-generic-password -s AC_PASSWORD -w",
    "/usr/bin/security find-internet-password -a me -gw",
    "security export -k login.keychain -t certs -o x.p12",
    "cd /tmp && security find-generic-password -l notary -g",
    'security "dump-keychain"',
    "'security' 'dump-keychain'",
    "security d\\ump-keychain",
    'security find-generic-password -s x "-w"',
  ];
  const allowed = [
    "security find-identity -v -p codesigning",
    "security find-generic-password -s notary",
    "ls ~/.private_keys",
  ];
  for (const key of ["mac-managed-bash@1", "mac-bash@1", "test@5"]) {
    const [bash] = registry.snapshot({ bash: key });
    assert.match(bash.definition.description, /Keychain secrets .* are refused/, key);
    for (const command of refused)
      assert.throws(
        () => bash.parse({ command }),
        /Refused: this command reads secrets from the macOS Keychain/,
        `${key}: ${command}`,
      );
    for (const command of allowed)
      assert.deepEqual(bash.parse({ command }), { command }, `${key}: ${command}`);
  }
  const [managed] = registry.snapshot({ bash: "mac-managed-bash@1" });
  assert.throws(
    () => managed.parse({ action: "start", command: "security dump-keychain" }),
    /Refused/,
  );
});

test("automatic rate limit after tool dispatch never replays", async (t) => {
  const registry = new ToolRegistry().register("bash", plugin("1"));
  let runs = 0;
  const f = fixture(t, {
    toolRegistry: registry,
    routes: [route, { ...route, id: "two", account: "b" }],
    transport: {
      async run({ tools }) {
        runs++;
        await call(tools, "once");
        throw Object.assign(new Error("throttled"), { code: "RATE_LIMITED" });
      },
    },
  });
  const chat = f.engine.createChat();
  await assert.rejects(f.engine.send(chat.id, "run"), /throttled/);
  assert.equal(runs, 1);
  assert.equal(f.engine.listToolCalls(chat.id).length, 1);
});

test("tool activity reports stored start and finish without private data and stays in its chat and message", async (t) => {
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const registry = new ToolRegistry().register(
    "bash",
    plugin("1", async () => {
      entered.resolve();
      await release.promise;
      return { content: "private-result-marker" };
    }),
  );
  const f = fixture(t, {
    toolRegistry: registry,
    transport: {
      async run({ tools }) {
        await call(tools, "id", "private-command-marker");
        return "done";
      },
    },
  });
  const chat = f.engine.createChat(),
    other = f.engine.createChat();
  const changes = [];
  f.engine.on("change", (event) => {
    if (event.type === "tool-activity") changes.push(event);
  });
  const running = f.engine.send(chat.id, "hello");
  await entered.promise;
  const [started] = f.engine.toolActivity(chat.id);
  assert.equal(started.status, "running");
  assert.equal(started.name, "bash");
  assert.equal(started.finishedAt, null);
  assert.equal(f.engine.getChat(chat.id).messages.at(-1).id, started.messageId);
  assert.deepEqual(f.engine.toolActivity(other.id), []);
  release.resolve();
  await running;
  const [finished] = f.engine.toolActivity(chat.id);
  assert.equal(finished.id, started.id);
  assert.equal(finished.messageId, started.messageId);
  assert.equal(finished.status, "complete");
  assert.ok(finished.finishedAt);
  assert.doesNotMatch(
    JSON.stringify(finished),
    /private-command-marker|private-result-marker|arguments|result/,
  );
  assert.deepEqual(changes, [
    { type: "tool-activity", chatId: chat.id },
    { type: "tool-activity", chatId: chat.id },
  ]);
  f.engine.db.prepare("UPDATE chats SET role='agent' WHERE id=?").run(chat.id);
  assert.deepEqual(f.engine.toolActivity(chat.id), [finished], "an agent's work can be read");
});

test("tool detail gives one call its input and result, only to its own chat, and caps long text", async (t) => {
  const registry = new ToolRegistry().register(
    "bash",
    plugin("1", async () => ({ content: "r".repeat(25000) })),
  );
  const f = fixture(t, {
    toolRegistry: registry,
    transport: {
      async run({ tools }) {
        await call(tools, "id", "echo input-marker");
        return "done";
      },
    },
  });
  const chat = f.engine.createChat(),
    other = f.engine.createChat();
  await f.engine.send(chat.id, "hello");
  const [entry] = f.engine.toolActivity(chat.id);
  f.engine.db
    .prepare("UPDATE tool_calls SET arguments=? WHERE id=?")
    .run(JSON.stringify({ command: "echo input-marker " + "x".repeat(30000) }), entry.id);
  const detail = f.engine.toolDetail(chat.id, entry.id);
  assert.match(detail.input, /input-marker/);
  assert.ok(detail.result.length > 1000, "the recorded result is returned");
  assert.equal(detail.input.length, 20000, "long text is cut for display");
  assert.equal(detail.truncated, true);
  assert.equal(f.engine.toolDetail(other.id, entry.id), null, "another chat cannot read it");
  assert.equal(f.engine.toolDetail(chat.id, "missing"), null);
  assert.equal(f.engine.toolDetail(7, entry.id), null);
  f.engine.db.prepare("UPDATE chats SET role='agent' WHERE id=?").run(chat.id);
  assert.deepEqual(
    f.engine.toolDetail(chat.id, entry.id),
    detail,
    "an agent's work can be read, by its own id alone",
  );
  assert.equal(f.engine.toolDetail(other.id, entry.id), null);
});

test("memory_search contract validates query length, emptiness and unknown fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "jai-memsearch-"));
  try {
    const mac = createMacTools({ workspaceRoot: dir });
    const search = mac.snapshot().find((b) => b.definition.name === "memory_search");
    assert.ok(search);
    assert.equal(search.definition.parallel, true);
    assert.deepEqual(search.parse({ query: "vault keys" }), { query: "vault keys" });
    assert.throws(() => search.parse({ query: "   " }), /Invalid query/);
    assert.throws(() => search.parse({ query: "x".repeat(513) }), /Invalid query/);
    assert.throws(() => search.parse({ query: "ok", extra: "1" }), /Unknown argument/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chat_search searches earlier chats: its roles, capability and parallel flag are fixed, its errors name it, and history_search is not a slot", () => {
  const dir = mkdtempSync(join(tmpdir(), "jai-chatsearch-"));
  try {
    const mac = createMacTools({ workspaceRoot: dir });
    const bindings = mac.snapshot();
    const search = bindings.find((b) => b.definition.name === "chat_search");
    assert.ok(search);
    assert.deepEqual([...search.roles], ["chat"]);
    assert.equal(search.capability, "history");
    assert.equal(search.definition.parallel, true);
    assert.equal(
      bindings.some((b) => b.definition.name === "history_search"),
      false,
    );
    assert.deepEqual(search.parse({ query: " vault keys ", limit: 3 }), {
      query: "vault keys",
      limit: 3,
    });
    assert.throws(() => search.parse({ query: "   " }), /Invalid query for chat_search\./);
    assert.throws(() => search.parse({ query: "ok", limit: 11 }), /Invalid limit for chat_search/);
    assert.throws(() => search.parse({ query: "ok", extra: "1" }), /Unknown argument/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const host = { workspaceRoot: "/tmp", secret: (id) => "value of " + id };
const fake = (tool, version = "1") => ({
  id: tool,
  version,
  execute: async () => ({ content: tool }),
});
const provider = (over = {}) => ({
  family: "web",
  id: "example",
  version: "1",
  label: "Example",
  line: "Searches",
  create: () => ({ web_search: fake("example-search"), web_fetch: fake("example-fetch") }),
  ...over,
});
const secret = (id) => ({ id, kind: "secret", label: "Key" });

test("a provider must supply exactly its family's tools", () => {
  const registry = new ToolRegistry();
  assert.throws(
    () => registry.registerPlugin(provider({ create: () => ({ web_search: fake("a") }) }), host),
    /must supply exactly: web_search, web_fetch/,
  );
  assert.throws(
    () =>
      registry.registerPlugin(
        provider({
          create: () => ({ web_search: fake("a"), web_fetch: fake("b"), bash: fake("c") }),
        }),
        host,
      ),
    /must supply exactly/,
  );
  assert.throws(() => registry.registerPlugin(provider({ family: "maps" }), host), /family/);
  assert.deepEqual(registry.snapshot(), []);
  registry.registerPlugin(provider(), host);
  assert.throws(() => registry.registerPlugin(provider(), host), /Duplicate web provider/);
});

test("a provider's secrets are its own, and it reads only those it declared", () => {
  for (const id of ["tavily", "exampleother", "../example", "other-key"])
    assert.throws(
      () => new ToolRegistry().registerPlugin(provider({ settings: [secret(id)] }), host),
      /Invalid secret setting/,
      id,
    );
  // Two provider ids can both reach a secret id by the prefix rule: the second is refused.
  const registry = new ToolRegistry().registerPlugin(
    provider({ settings: [secret("example-key")] }),
    host,
  );
  assert.throws(
    () =>
      registry.registerPlugin(
        provider({
          family: "images",
          id: "example-key",
          settings: [secret("example-key")],
          create: () => ({ view_image: fake("v") }),
        }),
        host,
      ),
    /Invalid secret setting/,
  );
  let read;
  new ToolRegistry().registerPlugin(
    provider({
      settings: [secret("example")],
      create: ({ secret }) => {
        read = secret;
        return { web_search: fake("a"), web_fetch: fake("b") };
      },
    }),
    host,
  );
  assert.equal(read("example"), "value of example");
  assert.throws(() => read("tavily"), /declared no secret/);
});

test("families() lists each family's choices, default first, and what a launch profile fixed", () => {
  const names = (registry) =>
    registry.families().map((f) => [f.family, f.providers.map((p) => p.key), f.fixed]);
  assert.deepEqual(names(createMacTools({ workspaceRoot: "/tmp", plugins: [provider()] })), [
    ["web", ["tavily@1", "example@1"], undefined],
    ["bash", ["mac-bash@2"], undefined],
    ["files", [], undefined],
    ["images", ["mac-images@1"], undefined],
    ["browser", ["jai-browser@1"], undefined],
  ]);
  const fixed = createMacTools({
    workspaceRoot: "/tmp",
    fileTools: true,
    selection: {
      bash: "mac-bash@1",
      edit_file: "mac-files@2",
      skill_read: "jai-workspace-skill@1",
    },
  });
  assert.deepEqual(names(fixed), [
    ["web", ["tavily@1"], undefined],
    ["bash", ["mac-bash@2"], ["mac-bash@1"]],
    ["files", ["mac-files@1"], ["mac-files@2"]],
    ["images", ["mac-images@1"], undefined],
    ["browser", ["jai-browser@1"], undefined],
  ]);
  assert.deepEqual(fixed.families()[0].providers[0].settings, [
    { id: "tavily", kind: "secret", label: "Tavily key" },
  ]);
});

test("a tool provider reads its secret at each call, and getTavilyKey still names it", async () => {
  for (const options of [
    { getTavilyKey: () => null },
    { getSecret: (id) => (id === "tavily" ? null : "other") },
  ]) {
    const [search] = createMacTools({ workspaceRoot: "/tmp", ...options })
      .snapshot()
      .filter((b) => b.definition.name === "web_search");
    await assert.rejects(
      search.execute({ query: "a" }, {}),
      /Configure a Tavily key in Settings → Plugins\./,
    );
  }
});
