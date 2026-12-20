import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";

const route = { id: "one", provider: "test", model: "model", account: "account" };
const folderNamed = async (engine, name) =>
  (await engine.createFolder(name)).folders.find((f) => f.name === name).id;
// Folders under /ok resolve to themselves; anything else is refused, as a missing or unreadable folder would be.
const workspaceKnowledge = {
  resolveFolder: async (folder) => {
    if (!folder.startsWith("/ok")) throw new Error("Folder not found");
    return folder;
  },
};
function open(t, { run = async () => "ok", undoDeleteMs = 60_000, folders = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "jai-chat-delete-undo-"));
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "test.sqlite"),
    transport: { routes: async () => [route], run },
    workspaceKnowledge: folders ? workspaceKnowledge : undefined,
    undoDeleteMs,
  });
  t.after(() => {
    if (!engine.closed) engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return engine;
}

const insertAgent = (engine, id, parent, workState = "ready", outcome = null) =>
  engine.db
    .prepare(
      "INSERT INTO chats(id,title,role,parent_chat_id,work_state,outcome,created_at,updated_at) VALUES(?,?,'agent',?,?,?,'x','x')",
    )
    .run(id, id, parent, workState, outcome);

test("a deleted chat is hidden and locked until Undo brings it back where it was", async (t) => {
  const engine = open(t);
  const work = await folderNamed(engine, "Work");
  const first = engine.createChat("First", { folderId: work }),
    second = engine.createChat("Second", { folderId: work });
  const before = engine.getLayout().items[work];
  const { undoUntil } = await engine.scheduleChatDelete(first.id);
  assert.ok(Date.parse(undoUntil) > Date.now());
  assert.ok(!engine.listChats().some((c) => c.id === first.id));
  assert.ok(!engine.getLayout().items[work].includes(first.id));
  assert.throws(() => engine.renameChat(first.id, "Renamed"), /being deleted/);
  assert.throws(() => engine.saveDraft(first.id, "text"), /being deleted/);
  assert.throws(() => engine.moveChat(first.id, ""), /being deleted/);
  await assert.rejects(engine.send(first.id, "hello"), /being deleted/);
  await assert.rejects(engine.scheduleChatDelete(first.id), /being deleted/);
  assert.equal(engine.undoChatDelete(first.id).id, first.id);
  assert.deepEqual(engine.getLayout().items[work], before);
  assert.equal(engine.renameChat(first.id, "Renamed").title, "Renamed");
  assert.throws(() => engine.undoChatDelete(second.id), /no longer be restored/);
});

test("a deleted chat is removed when the undo window ends, and Undo then fails", async (t) => {
  const engine = open(t, { undoDeleteMs: 20 });
  const chat = engine.createChat("Gone");
  await engine.scheduleChatDelete(chat.id);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.throws(() => engine.getChat(chat.id), /not found/i);
  assert.throws(() => engine.undoChatDelete(chat.id), /no longer be restored/);
});

test("two deleted chats wait out their windows independently", async (t) => {
  const engine = open(t);
  const a = engine.createChat("A"),
    b = engine.createChat("B");
  await engine.scheduleChatDelete(a.id);
  await engine.scheduleChatDelete(b.id);
  engine.undoChatDelete(a.id);
  assert.ok(engine.listChats().some((c) => c.id === a.id));
  assert.ok(!engine.listChats().some((c) => c.id === b.id));
  await engine.finishChatDelete(b.id);
  assert.throws(() => engine.getChat(b.id), /not found/i);
  assert.equal(engine.getChat(a.id).id, a.id);
});

test("shutting down carries out deletes still in their undo window", async (t) => {
  const engine = open(t);
  const chat = engine.createChat("Gone");
  await engine.scheduleChatDelete(chat.id);
  await engine.shutdown();
  assert.equal(engine.db.prepare("SELECT count(*) AS n FROM chats WHERE id=?").get(chat.id).n, 0);
});

test("closing the engine without shutting down keeps a chat still in its undo window", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-chat-delete-undo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "test.sqlite"),
    transport = { routes: async () => [route], run: async () => "ok" };
  const engine = new FixtureChatEngine({ dbPath, transport, undoDeleteMs: 60_000 });
  const chat = engine.createChat("Kept");
  await engine.scheduleChatDelete(chat.id);
  await engine.close();
  const reopened = new FixtureChatEngine({ dbPath, transport });
  t.after(() => reopened.close());
  assert.equal(reopened.getChat(chat.id).title, "Kept");
});

test("deleting a running chat stops it at once, and Undo brings it back stopped", async (t) => {
  let started;
  const running = new Promise((resolve) => {
    started = resolve;
  });
  let aborted = false;
  const engine = open(t, {
    folders: false,
    run: async ({ signal }) => {
      started();
      return new Promise((_, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("aborted"));
          },
          { once: true },
        ),
      );
    },
  });
  const chat = engine.createChat("Busy");
  const send = engine.send(chat.id, "Work");
  await running;
  await engine.scheduleChatDelete(chat.id);
  await send.catch(() => {});
  assert.equal(aborted, true);
  assert.equal(engine.runs.has(chat.id), false);
  assert.equal(engine.undoChatDelete(chat.id).id, chat.id);
  assert.equal(engine.runs.has(chat.id), false);
});

test("a chat deleted inside a folder that is then removed comes back one level up", async (t) => {
  const engine = open(t);
  const folder = await folderNamed(engine, "Launch");
  const chat = engine.createChat("Inside", { folderId: folder });
  await engine.scheduleChatDelete(chat.id);
  engine.removeFolder(folder);
  engine.undoChatDelete(chat.id);
  assert.ok(engine.getLayout().items[""].includes(chat.id));
});

test("an agent cannot be deleted by itself: it goes with its chat", async (t) => {
  const engine = open(t);
  const chat = engine.createChat("Plain");
  insertAgent(engine, "agent", chat.id);
  await assert.rejects(engine.scheduleChatDelete("agent"), /read-only/);
  await assert.rejects(engine.deleteChat("agent"), /read-only/);
});

test("a deleted chat's working agent is not working after Undo: it comes back stopped, and it is in the chat's list", async (t) => {
  const engine = open(t);
  const chat = engine.createChat("Plain");
  insertAgent(engine, "busy", chat.id, "working");
  insertAgent(engine, "done", chat.id, "ready", "completed");
  await engine.scheduleChatDelete(chat.id);
  engine.undoChatDelete(chat.id);
  assert.deepEqual(
    engine.listAgents(chat.id).map((a) => [a.id, a.workState, a.outcome]),
    [
      ["busy", "ready", "stopped"],
      ["done", "ready", "completed"],
    ],
  );
});

test("an agent's report that waited for a deleted chat is cancelled, so Undo starts no turn for it", async (t) => {
  let runs = 0;
  const engine = open(t, {
    run: async () => {
      runs++;
      return "ok";
    },
  });
  const chat = engine.createChat("Plain");
  insertAgent(engine, "agent", chat.id, "ready", "completed");
  engine.insertEvent(chat.id, {
    kind: "agent_reply",
    sender: "agent",
    sourceId: "agent",
    payload: { content: "Done" },
  });
  await engine.scheduleChatDelete(chat.id);
  // A report that comes while the chat is being deleted is stored cancelled too.
  engine.queueEvent(chat.id, {
    kind: "agent_reply",
    sender: "agent",
    sourceId: "agent",
    payload: { content: "Late" },
  });
  engine.undoChatDelete(chat.id);
  await engine.whenIdle();
  assert.equal(runs, 0);
  assert.equal(
    engine.db.prepare("SELECT count(*) AS n FROM events WHERE cancelled_at IS NULL").get().n,
    0,
  );
});

test("what the user queued for a deleted chat survives Undo", async (t) => {
  const engine = open(t);
  const chat = engine.createChat("Queued");
  engine.db
    .prepare(
      "INSERT INTO events(id,chat_id,kind,sender,payload,created_at) VALUES('e1',?,'message','user','{}',?)",
    )
    .run(chat.id, new Date().toISOString());
  await engine.scheduleChatDelete(chat.id);
  engine.undoChatDelete(chat.id);
  assert.equal(
    engine.db.prepare("SELECT cancelled_at AS c FROM events WHERE id='e1'").get().c,
    null,
  );
});

test("deleting a chat stops its background jobs at once, and they stay stopped after Undo", async (t) => {
  const { createMacTools } = await import("../../core/src/mac-tools.ts");
  const { existsSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "jai-chat-delete-undo-jobs-"));
  const registry = createMacTools({ workspaceRoot: dir });
  let jobId;
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "chats.sqlite"),
    routes: [route],
    toolRegistry: registry,
    undoDeleteMs: 60_000,
    transport: {
      async run({ tools }) {
        const job = await tools.call({
          id: "job",
          name: "bash",
          arguments: { action: "start", command: "sleep 0.4; touch after-delete" },
        });
        jobId = JSON.parse(job.content).jobId;
        return "started";
      },
    },
  });
  t.after(async () => {
    await engine.shutdown();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat("Jobs");
  await engine.send(chat.id, "Start a job");
  assert.ok(jobId);
  await engine.scheduleChatDelete(chat.id);
  await new Promise((resolve) => setTimeout(resolve, 700));
  const marker = () => {
    const found = [];
    for (const sub of ["", chat.id])
      if (existsSync(join(dir, sub, "after-delete"))) found.push(sub);
    return found;
  };
  assert.deepEqual(marker(), []);
  engine.undoChatDelete(chat.id);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(marker(), []);
});

test("shutdown waits for a removal the undo timer already started", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-chat-delete-undo-"));
  let release, entered;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const toolRegistry = {
    snapshot: () => ({ tools: [], call: async () => ({}) }),
    stopOwners: async () => {},
    stopChats: async () => {
      entered();
      await gate;
    },
    shutdown: async () => {},
  };
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "test.sqlite"),
    transport: { routes: async () => [route], run: async () => "ok" },
    toolRegistry,
    undoDeleteMs: 10,
  });
  t.after(() => {
    if (!engine.closed) engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat("Slow");
  await engine.scheduleChatDelete(chat.id);
  await started;
  let done = false;
  const shutdown = engine.shutdown().then(() => {
    done = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(done, false);
  release();
  await shutdown;
  assert.equal(engine.db.prepare("SELECT count(*) AS n FROM chats WHERE id=?").get(chat.id).n, 0);
});

test("a deleted chat keeps its place when its neighbours are reordered", async (t) => {
  const engine = open(t);
  const work = await folderNamed(engine, "Work");
  const [a, b, c, d] = ["A", "B", "C", "D"].map(
    (title) => engine.createChat(title, { folderId: work }).id,
  );
  engine.moveChat(a, work);
  engine.moveChat(b, work);
  engine.moveChat(c, work);
  engine.moveChat(d, work);
  assert.deepEqual(engine.getLayout().items[work], [a, b, c, d]);
  await engine.scheduleChatDelete(c);
  engine.moveChat(a, work, b);
  engine.undoChatDelete(c);
  assert.deepEqual(engine.getLayout().items[work], [a, b, c, d]);
});

test("removing a folder keeps a pending chat's place among the chats it moves next to", async (t) => {
  const engine = open(t);
  const [a, b, c] = ["A", "B", "C"].map((title) => engine.createChat(title).id);
  engine.moveChat(a, "");
  engine.moveChat(b, "");
  engine.moveChat(c, "");
  const sub = await folderNamed(engine, "Sub");
  const x = engine.createChat("X", { folderId: sub }).id;
  await engine.scheduleChatDelete(b);
  engine.removeFolder(sub);
  engine.undoChatDelete(b);
  assert.deepEqual(engine.getLayout().items[""], [a, b, c, x]);
});
