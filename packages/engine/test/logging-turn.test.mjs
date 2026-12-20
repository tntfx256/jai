// The logging slot in a turn (docs/logging-slot-plan.md, step 2): the turn's events in order for a reply that fails over to a second
// account and runs a tool, the adapter's wire events stamped with the attempt, settings and the launch switch, and none@1 writing nothing.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { dayOf } from "../../plugins/logger/src/logging.ts";
import { routers } from "../../plugins/router/src/routers.ts";
/** The router plugin's slots with their pick replaced: the plan, admission and efforts stay the real ones. */
const pickWith = (route) =>
  Object.fromEntries(Object.entries(routers).map(([tag, slot]) => [tag, { ...slot, route }]));

const SONNET = "claude-sonnet-5-5";
const route = (identity) => ({
  id: `claude:${identity}:${SONNET}`,
  provider: "claude",
  model: SONNET,
  displayName: "Sonnet 5.5",
  account: `${identity}@example.test`,
  identity,
  efforts: ["medium"],
  defaultEffort: "medium",
});
const [a, b] = [route("a"), route("b")];
const order = ({ routes }) => ({
  route: [a.id, b.id].map((id) => routes.find((r) => r.id === id)).find(Boolean) ?? routes[0],
  reason: "Test order",
});

function harness(t, { run, logger = "file@1", ...options } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-log-turn-"));
  const logsRoot = join(dir, "logs");
  const tools = createMacTools({ workspaceRoot: dir, alternatives: {}, selection: {} });
  writeFileSync(join(dir, "notes.txt"), "the notes");
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [a, b],
    retriever: {},
    routers: pickWith(order),
    toolRegistry: tools,
    logger,
    logsRoot,
    ...options,
    transport: { isQuotaError: (e) => e?.code === "QUOTA_EXHAUSTED", run },
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    if (!engine.closed) engine.close();
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, dir, logsRoot, chat: engine.createChat() };
}

const read = (file) =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

test("a reply that fails over and runs a tool: its events in order, in the chat's day file", async (t) => {
  const x = harness(t, {
    run: async (request) => {
      if (request.route.identity === "a")
        throw Object.assign(new Error("quota a"), { code: "QUOTA_EXHAUSTED", beforeAnyWork: true });
      request.trace?.({
        dir: "out",
        kind: "request",
        round: 0,
        body: { model: SONNET, key: "sk-ant-oat01-SECRETSECRETSECRET" },
      });
      request.trace?.({ dir: "in", kind: "block", round: 0, text: "Reading." });
      const result = await request.tools.call({
        id: "c1",
        name: "bash",
        arguments: { command: "echo the notes" },
      });
      assert.match(result.content, /the notes/);
      request.onRound?.({
        n: 0,
        inputTokens: 10,
        outputTokens: 2,
        toolCalls: 1,
        ms: 1,
        requestChars: 100,
        retries: 0,
      });
      request.trace?.({ dir: "out", kind: "request", round: 1, body: { model: SONNET } });
      request.onRound?.({
        n: 1,
        inputTokens: 20,
        outputTokens: 3,
        toolCalls: 0,
        ms: 1,
        requestChars: 120,
        retries: 0,
      });
      return "done";
    },
  });
  const result = await x.engine.send(x.chat.id, "read my notes", `claude:${SONNET}`);
  const reply = result.messages.at(-1);
  assert.equal(reply.content, "done");
  const file = join(x.logsRoot, x.chat.id, `${dayOf(new Date())}.jsonl`);
  const lines = read(file);
  assert.deepEqual(
    lines.map((l) => l.kind),
    [
      "file",
      "start",
      "route",
      "attempt_failed",
      "route",
      "wire",
      "wire",
      "tool_call",
      "tool_result",
      "round",
      "wire",
      "round",
      "end",
    ],
  );
  const [, start, first, failed, second, out0] = lines;
  assert.equal(start.reply, reply.id);
  assert.equal(start.text, "read my notes");
  assert.equal(start.logger, "file@1");
  assert.deepEqual([first.attempt, first.route, first.account], [1, a.id, "a@example.test"]);
  assert.deepEqual([failed.code, failed.beforeAnyWork], ["QUOTA_EXHAUSTED", true]);
  assert.deepEqual([second.attempt, second.route], [2, b.id]);
  assert.deepEqual(
    [out0.attempt, out0.purpose, out0.what, out0.dir, out0.round],
    [2, "reply", "request", "out", 0],
  );
  assert.equal(out0.body.key, "[redacted]");
  const call = lines.find((l) => l.kind === "tool_call");
  const done = lines.find((l) => l.kind === "tool_result");
  assert.deepEqual(
    [call.name, call.arguments.command, done.status],
    ["bash", "echo the notes", "complete"],
  );
  assert.match(done.content, /the notes/);
  assert.equal(lines.at(-1).status, "complete");
  assert.ok(lines.at(-1).metrics);
  // The reply records the logger and its day file.
  assert.equal(reply.metrics.logger, "file@1");
  assert.deepEqual(reply.metrics.logFiles, [file]);
});

test("a failed reply ends its log with the error", async (t) => {
  const x = harness(t, {
    run: async () => {
      throw new Error("broken");
    },
  });
  await assert.rejects(x.engine.send(x.chat.id, "hi", `claude:${SONNET}`));
  const lines = read(join(x.logsRoot, x.chat.id, `${dayOf(new Date())}.jsonl`));
  assert.deepEqual(
    [lines.at(-1).kind, lines.at(-1).status, lines.at(-1).message],
    ["end", "failed", "broken"],
  );
});

test("a failed reply's log keeps what the provider said beyond the message the user sees", async (t) => {
  const x = harness(t, {
    run: async () => {
      throw Object.assign(new Error("Claude Code could not complete this turn."), {
        detail: "API Error: 529 Overloaded",
        subtype: "error_during_execution",
        stderr: "retrying after 529",
        lastEvent: { type: "message_start", secondsBefore: 241 },
        unrelated: "not logged",
      });
    },
  });
  await assert.rejects(x.engine.send(x.chat.id, "hi", `claude:${SONNET}`));
  const lines = read(join(x.logsRoot, x.chat.id, `${dayOf(new Date())}.jsonl`));
  for (const kind of ["attempt_failed", "end"]) {
    const line = lines.findLast((l) => l.kind === kind);
    assert.deepEqual(
      [line.message, line.detail, line.subtype, line.stderr, line.lastEvent, line.unrelated],
      [
        "Claude Code could not complete this turn.",
        "API Error: 529 Overloaded",
        "error_during_execution",
        "retrying after 529",
        { type: "message_start", secondsBefore: 241 },
        undefined,
      ],
      kind,
    );
  }
});

test("none@1 writes nothing and gives the adapters no trace", async (t) => {
  let traced = "unset";
  const x = harness(t, {
    logger: "none@1",
    run: async (request) => {
      traced = request.trace;
      return "ok";
    },
  });
  const result = await x.engine.send(x.chat.id, "hi", `claude:${SONNET}`);
  assert.equal(traced, undefined);
  assert.equal(existsSync(x.logsRoot), false);
  assert.equal(result.messages.at(-1).metrics.logger, undefined);
  assert.equal(result.messages.at(-1).metrics.logFiles, undefined);
});

test("Settings: the saved logger applies from the next turn; caps take only presets; the launch switch fixes the logger only", async (t) => {
  const x = harness(t, { logger: "none@1", run: async () => "ok" });
  assert.deepEqual(
    { ...x.engine.loggerStatus(), logger: undefined },
    {
      logger: undefined,
      value: "none@1",
      defaultTag: "none@1",
      caps: { keepDays: 14, fileMB: 64, totalMB: 1024 },
    },
  );
  x.engine.setSetting("logger", "file@1");
  await x.engine.send(x.chat.id, "hi", `claude:${SONNET}`);
  assert.equal(readdirSync(join(x.logsRoot, x.chat.id)).length, 1);
  assert.throws(() => x.engine.setSetting("logger", "wire@1"), /Unknown logger/);
  assert.throws(() => x.engine.setSetting("logKeepDays", 15), /Invalid setting/);
  x.engine.setSetting("logKeepDays", 3);
  x.engine.setSetting("logFileMB", 256);
  x.engine.setSetting("logTotalMB", 5120);
  assert.deepEqual(x.engine.logCaps(), { keepDays: 3, fileMB: 256, totalMB: 5120 });
  // A saved logger this version doesn't have reads as the default and is reported.
  x.engine.db
    .prepare("UPDATE settings SET value=? WHERE key='logger'")
    .run(JSON.stringify("file@2"));
  const fallback = x.engine.loggerStatus({ usage: true });
  assert.deepEqual([fallback.value, fallback.unknownSaved], ["none@1", "file@2"]);
  assert.equal(fallback.saved.days, 1);
  assert.equal(x.engine.chatLogFolder(x.chat.id), join(x.logsRoot, x.chat.id));

  const fixed = harness(t, {
    logger: "none@1",
    loggerOverride: "console@1",
    run: async () => "ok",
  });
  assert.equal(fixed.engine.loggerStatus().override, "console@1");
  assert.equal(fixed.engine.loggerStatus().value, "console@1");
  assert.throws(() => fixed.engine.setSetting("logger", "file@1"), /fixed for this launch/);
  fixed.engine.setSetting("logKeepDays", 7);
  assert.throws(
    () =>
      new FixtureChatEngine({
        dbPath: ":memory:",
        transport: { run: async () => "" },
        logger: "wire@1",
      }),
    /Unknown logger wire@1/,
  );
});

test(
  "a logs folder that can't be written never fails the turn, and the status says why",
  { skip: process.getuid?.() === 0 },
  async (t) => {
    const x = harness(t, {
      run: async (request) => (request.trace?.({ dir: "out", kind: "request", body: {} }), "ok"),
    });
    const { mkdirSync } = await import("node:fs");
    mkdirSync(x.logsRoot);
    chmodSync(x.logsRoot, 0o500);
    try {
      const result = await x.engine.send(x.chat.id, "hi", `claude:${SONNET}`);
      assert.equal(result.messages.at(-1).content, "ok");
      assert.match(x.engine.loggerStatus().writeError, /allowed/);
    } finally {
      chmodSync(x.logsRoot, 0o700);
    }
  },
);

test("a chat's logs go when the chat is removed for good", async (t) => {
  const x = harness(t, { run: async () => "ok", undoDeleteMs: 0 });
  await x.engine.send(x.chat.id, "hi", `claude:${SONNET}`);
  assert.ok(existsSync(join(x.logsRoot, x.chat.id)));
  await x.engine.deleteChat(x.chat.id);
  assert.equal(existsSync(join(x.logsRoot, x.chat.id)), false);
});

test("a new chat's first day file is titled as the chat will be, from its first message", async (t) => {
  const x = harness(t, { run: async () => "ok" });
  await x.engine.send(x.chat.id, "  my   debugging question ", `claude:${SONNET}`);
  const [head] = read(join(x.logsRoot, x.chat.id, `${dayOf(new Date())}.jsonl`));
  assert.equal(head.title, "my debugging question");
  assert.equal(x.engine.getChat(x.chat.id).title, "my debugging question");
});
