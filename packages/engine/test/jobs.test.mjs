import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";

const route = { id: "one", provider: "test", account: "a", model: "model" };
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw Error("timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const long = `printf '\\033[31mred\\033[0m\\n'; printf '10%%\\r55%%\\r'; printf '90%%\\033(B\\n'; sleep 30 # ${"x".repeat(80)}`;

test("the app can list, read, stop and archive a chat's jobs, and only under that chat", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-jobs-"));
  const tools = createMacTools({ workspaceRoot: dir });
  const started = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    toolRegistry: tools,
    transport: {
      async run({ tools: turn }) {
        for (const [id, args] of [
          ["s", { action: "start", command: long }],
          ["f", { action: "start", command: "exit 3" }],
          ["l", { action: "list" }],
        ])
          started.push((await turn.call({ name: "bash", id, arguments: args })).content);
        return "started";
      },
    },
  });
  t.after(async () => {
    await engine.whenIdle();
    await engine.close();
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const changes = [];
  engine.on("jobs", (chatId) => changes.push(chatId));
  const chat = engine.createChat();
  const other = engine.createChat();
  await engine.send(chat.id, "go", route.id);
  const jobId = JSON.parse(started[0]).jobId;
  const job = () => engine.listJobs(chat.id).find((item) => item.id === jobId);

  assert.equal(job().command, long, "the app has the whole command");
  assert.ok(
    JSON.parse(started[2]).jobs.every((item) => item.command.length <= 48),
    "the model's list stays short",
  );
  assert.equal(job().state, "running");
  assert.equal(job().ownerChatId, chat.id);
  await until(() => job().lastLine === "90%");
  assert.deepEqual(engine.jobOutput(chat.id, jobId), { output: "red\n90%\n", truncated: false });
  await until(() => engine.listJobs(chat.id).some((item) => item.state === "failed"));
  assert.equal(engine.listJobs(chat.id).find((item) => item.state === "failed").exitCode, 3);

  assert.deepEqual(engine.listJobs(other.id), []);
  assert.equal(engine.jobOutput(other.id, jobId), null);
  assert.equal(await engine.stopJob(other.id, jobId), false);
  assert.equal(job().state, "running", "another chat cannot stop it");
  assert.equal(engine.archiveJob(chat.id, jobId), false, "a running job is not archived");

  assert.equal(await engine.stopJob(chat.id, jobId), true);
  assert.equal(job().state, "stopped");
  assert.ok(job().endedAt);
  assert.equal(engine.archiveJob(chat.id, jobId), true);
  assert.equal(job().archived, true);
  assert.ok(changes.length >= 4 && changes.every((id) => id === chat.id));

  const calls = engine.toolActivity(chat.id);
  assert.deepEqual(
    calls.map((call) => Boolean(call.jobId)),
    [true, true, false],
    "only a call that started a job carries one",
  );
  assert.equal(calls[0].jobId, jobId);
  assert.equal(calls[0].jobCommand, long.slice(0, 200));
});
