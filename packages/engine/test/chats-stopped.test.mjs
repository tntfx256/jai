import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { FixtureChatEngine } from "./fixtures/engine.mjs";

// `onChatsStopped(ids, reason)` is how a host (the desktop's browser manager) learns that chats stopped, so it can release what it holds
// for them. Each path the engine stops chats by reports its own reason, with the chat and the agents below it.

const route = { id: "test:fixture", provider: "test", model: "fixture" };
const idle = { routes: async () => [route], run: async () => "ok" };

function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-chats-stopped-"));
  const calls = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    transport: idle,
    onChatsStopped: (ids, reason) => {
      calls.push({ ids: [...ids].sort(), reason });
    },
    ...options,
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, calls, dir };
}

const insertAgent = (engine, id, parent, workState = "ready") =>
  engine.db
    .prepare(
      "INSERT INTO chats(id,title,role,parent_chat_id,work_state,outcome,created_at,updated_at,last_used_at) VALUES(?,?,'agent',?,?,'completed','x','x','x')",
    )
    .run(id, id, parent, workState);

test("stopping an agent reports it, and not its chat or the other agents of it, as stopped", async (t) => {
  const { engine, calls } = setup(t);
  const chat = engine.createChat("Plain");
  insertAgent(engine, "agent", chat.id);
  insertAgent(engine, "other", chat.id);
  await engine.stopAgent("agent");
  assert.deepEqual(calls, [{ ids: ["agent"], reason: "stopped" }]);
});

test("stopping an agent that cannot be stopped reports nothing", async (t) => {
  const { engine, calls } = setup(t);
  const chat = engine.createChat("Plain");
  await assert.rejects(engine.stopAgent(chat.id), /Agent not found/);
  await assert.rejects(engine.stopAgent("nobody"), /Agent not found/);
  assert.deepEqual(calls, []);
});

test("a delete with Undo reports scheduled, and Undo reports nothing more", async (t) => {
  const { engine, calls } = setup(t, { undoDeleteMs: 60_000 });
  const chat = engine.createChat("Plain");
  insertAgent(engine, "hidden", chat.id);
  await engine.scheduleChatDelete(chat.id);
  assert.deepEqual(calls, [{ ids: ["hidden", chat.id].sort(), reason: "scheduled" }]);
  engine.undoChatDelete(chat.id);
  await delay(30);
  assert.equal(calls.length, 1, "Undo brings the chat back; nothing is released again");
  // Not removed either: the chat is still there.
  assert.ok(engine.db.prepare("SELECT 1 FROM chats WHERE id=?").get(chat.id));
});

test("a delete with Undo that runs out of time reports removed, after scheduled", async (t) => {
  const { engine, calls } = setup(t, { undoDeleteMs: 20 });
  const chat = engine.createChat("Plain");
  insertAgent(engine, "hidden", chat.id);
  await engine.scheduleChatDelete(chat.id);
  const ids = ["hidden", chat.id].sort();
  for (let i = 0; i < 100 && calls.length < 2; i++) await delay(10);
  assert.deepEqual(calls, [
    { ids, reason: "scheduled" },
    { ids, reason: "removed" },
  ]);
  assert.equal(engine.db.prepare("SELECT 1 FROM chats WHERE id=?").get(chat.id), undefined);
});

test("deleting a chat for good reports it and its hidden agents as removed", async (t) => {
  const { engine, calls } = setup(t);
  const chat = engine.createChat("Plain");
  insertAgent(engine, "hidden", chat.id);
  insertAgent(engine, "deeper", "hidden");
  await engine.deleteChat(chat.id);
  assert.deepEqual(calls, [{ ids: ["deeper", "hidden", chat.id].sort(), reason: "removed" }]);
});

test("shutdown carries out a delete still in its undo window and reports it as removed", async (t) => {
  const { engine, calls } = setup(t, { undoDeleteMs: 60_000 });
  const chat = engine.createChat("Plain");
  await engine.scheduleChatDelete(chat.id);
  await engine.shutdown();
  assert.deepEqual(
    calls.map((call) => call.reason),
    ["scheduled", "removed"],
  );
});

test("removing a folder reports nothing: its chats go on", async (t) => {
  const { engine, calls } = setup(t);
  const [folder] = (await engine.createFolder("Folder")).folders;
  const inFolder = engine.createChat("Inside", { folderId: folder.id });
  insertAgent(engine, "agent", inFolder.id);
  engine.removeFolder(folder.id);
  assert.deepEqual(calls, []);
});

test("the engine does not wait for the host, and a host that fails does not stop a delete", async (t) => {
  const failures = [];
  t.mock.method(console, "error", (error) => failures.push(String(error?.message ?? error)));
  for (const failing of [
    () => {
      throw new Error("host threw");
    },
    () => Promise.reject(new Error("host rejected")),
    () => new Promise(() => {}),
  ]) {
    const { engine } = setup(t, { onChatsStopped: failing });
    const chat = engine.createChat("Plain");
    await Promise.race([
      engine.deleteChat(chat.id),
      delay(2_000).then(() => assert.fail("the delete waited for the host")),
    ]);
    assert.equal(engine.db.prepare("SELECT 1 FROM chats WHERE id=?").get(chat.id), undefined);
  }
  assert.deepEqual(failures, ["host threw", "host rejected"]);
});

test("without a host callback nothing changes", async (t) => {
  const { engine } = setup(t, { onChatsStopped: undefined });
  const chat = engine.createChat("Plain");
  await engine.deleteChat(chat.id);
  assert.equal(engine.db.prepare("SELECT 1 FROM chats WHERE id=?").get(chat.id), undefined);
});
