import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";

const transport = { routes: async () => [], run: async () => "ok" };
const make = () => {
  const dir = mkdtempSync(join(tmpdir(), "jai-folder-layout-"));
  return { dir, dbPath: join(dir, "test.sqlite") };
};
const names = (layout) => layout.folders.map((g) => g.name);
const byName = (layout, name) => layout.folders.find((g) => g.name === name).id;

test("creates, renames and reorders folders with unique names", async () => {
  const { dir, dbPath } = make();
  const engine = new FixtureChatEngine({ dbPath, transport });
  const changes = [];
  engine.on("change", (event) => {
    if (event.type === "folders") changes.push(event);
  });
  let layout = await engine.createFolder(" Work  notes ");
  layout = await engine.createFolder("Home");
  assert.deepEqual(names(layout), ["Work notes", "Home"]);
  await assert.rejects(engine.createFolder("home"), /already exists/);
  await assert.rejects(engine.createFolder("  "), /1 to 80/);
  layout = engine.renameFolder(byName(layout, "Home"), "Personal");
  assert.deepEqual(names(layout), ["Work notes", "Personal"]);
  assert.throws(
    () => engine.renameFolder(byName(layout, "Personal"), "WORK NOTES"),
    /already exists/,
  );
  layout = engine.renameFolder(byName(layout, "Personal"), "personal"); // a case change of its own name is allowed
  layout = engine.moveFolder(byName(layout, "personal"), byName(layout, "Work notes"));
  assert.deepEqual(names(layout), ["personal", "Work notes"]);
  layout = engine.moveFolder(byName(layout, "personal"));
  assert.deepEqual(names(layout), ["Work notes", "personal"]);
  assert.ok(changes.length >= 6 && changes.every((c) => c.layout));
  engine.close();
  rmSync(dir, { recursive: true, force: true });
});

test("moves and reorders chats, and removing a folder keeps its chats in order", async () => {
  const { dir, dbPath } = make();
  let engine = new FixtureChatEngine({ dbPath, transport });
  const [a, b, c] = ["A", "B", "C"].map((t) => engine.createChat(t).id);
  let layout = engine.getLayout();
  assert.deepEqual(layout.items[""], [a, b, c]);
  layout = await engine.createFolder("Work");
  const work = byName(layout, "Work");
  engine.moveChat(c, work);
  layout = engine.moveChat(a, work, c);
  assert.deepEqual(layout.items[work], [a, c]);
  assert.deepEqual(layout.items[""], [b]);
  layout = engine.moveChat(c, work, a);
  assert.deepEqual(layout.items[work], [c, a]);
  assert.throws(() => engine.moveChat(b, "missing"), /Folder not found/);
  assert.throws(() => engine.moveChat(b, work, b), /Chat not found/);
  const d = engine.createChat("D").id;
  assert.deepEqual(engine.getLayout().items[""], [b, d]);
  engine.close();
  engine = new FixtureChatEngine({ dbPath, transport });
  assert.deepEqual(engine.getLayout().items[work], [c, a]);
  layout = engine.removeFolder(work);
  assert.deepEqual(layout.folders, []);
  assert.deepEqual(layout.items[""], [b, d, c, a]);
  engine.close();
  rmSync(dir, { recursive: true, force: true });
});

test("folder names clash regardless of case, including accented letters", async () => {
  const { dir, dbPath } = make();
  const engine = new FixtureChatEngine({ dbPath, transport });
  const layout = await engine.createFolder("Équipe");
  await assert.rejects(engine.createFolder("équipe"), /already exists/);
  await assert.rejects(engine.createFolder("E\u0301QUIPE"), /already exists/);
  await engine.createFolder("Home");
  assert.throws(
    () => engine.renameFolder(byName(engine.getLayout(), "Home"), "ÉQUIPE"),
    /already exists/,
  );
  assert.equal(names(layout)[0], "Équipe");
  engine.close();
  rmSync(dir, { recursive: true, force: true });
});

test("hidden agent chats stay out of the layout and cannot be moved", () => {
  const { dir, dbPath } = make();
  const engine = new FixtureChatEngine({ dbPath, transport });
  const parent = engine.createChat("Parent").id;
  const now = new Date().toISOString();
  engine.db
    .prepare(
      "INSERT INTO chats(id,title,role,parent_chat_id,work_state,position,created_at,updated_at,last_used_at) VALUES('hidden','Hidden','agent',?,'ready',0,?,?,?)",
    )
    .run(parent, now, now, now);
  assert.deepEqual(engine.getLayout().items[""], [parent]);
  assert.deepEqual(
    engine.listChats().map((c) => c.id),
    [parent],
  );
  assert.throws(() => engine.moveChat("hidden", "", undefined), /Chat not found/);
  assert.equal(
    engine.db.prepare("SELECT folder_id FROM chats WHERE id='hidden'").get().folder_id,
    null,
  );
  engine.close();
  rmSync(dir, { recursive: true, force: true });
});

test("nested folders reparent safely and removal promotes direct children and chats", async () => {
  const { dir, dbPath } = make();
  let engine = new FixtureChatEngine({ dbPath, transport });
  let layout = await engine.createFolder("Parent");
  const parent = byName(layout, "Parent");
  layout = await engine.createFolder("Child", parent);
  const child = byName(layout, "Child");
  layout = await engine.createFolder("Grandchild", child);
  const grandchild = byName(layout, "Grandchild");
  assert.throws(
    () => engine.moveFolder(parent, undefined, grandchild),
    /itself or its descendants/,
  );
  await assert.rejects(engine.createFolder("Invalid", "nobody"), /Folder not found/);
  const chat = engine.createChat("In child", { folderId: child }).id;
  engine.close();
  engine = new FixtureChatEngine({ dbPath, transport });
  assert.equal(engine.getLayout().folders.find((g) => g.id === child).parentId, parent);
  layout = engine.removeFolder(child);
  assert.equal(layout.folders.find((g) => g.id === grandchild).parentId, parent);
  assert.ok(layout.items[parent].includes(chat));
  layout = engine.moveFolder(grandchild, undefined, null);
  assert.equal(layout.folders.find((g) => g.id === grandchild).parentId, null);
  engine.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a folder is not made in one that was removed, or under a name taken, while its place was checked", async (t) => {
  const { dir, dbPath } = make();
  const gate = Promise.withResolvers();
  const engine = new FixtureChatEngine({
    dbPath,
    transport,
    workspaceKnowledge: {
      resolveFolder: async (folder) => {
        await gate.promise;
        return folder;
      },
    },
  });
  t.after(() => {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const parent = byName(await engine.createFolder("Work"), "Work");
  const inside = engine.createFolder("Launch", parent, "/ok/launch");
  const first = engine.createFolder("Travel", null, "/ok/first"),
    second = engine.createFolder("travel", null, "/ok/second");
  engine.removeFolder(parent);
  gate.resolve();
  const results = await Promise.allSettled([inside, first, second]);
  assert.deepEqual(
    results.map((r) => r.status),
    ["rejected", "fulfilled", "rejected"],
  );
  assert.match(results[0].reason.message, /Folder not found/);
  assert.match(results[2].reason.message, /already exists/);
  assert.deepEqual(
    engine.getLayout().folders.map((f) => [f.name, f.workspacePath]),
    [["Travel", "/ok/first"]],
  );
});
