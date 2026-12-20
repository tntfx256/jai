import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";

// Folders: where a folder's chats work, and a removed folder put back.

const route = { id: "test:fixture", provider: "test", model: "fixture" };
const said = (messages) => messages.findLast((m) => m.role === "user").content;

function setup(t, run = async () => "ok") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-folders-")));
  const places = {};
  for (const name of ["nubex", "release", "own"]) {
    places[name] = join(dir, "places", name);
    mkdirSync(places[name], { recursive: true });
  }
  places.inside = join(places.nubex, "inside");
  mkdirSync(places.inside);
  const toolRegistry = createMacTools({ workspaceRoot: join(dir, "private") });
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    retriever: null,
    toolRegistry,
    workspaceKnowledge: createWorkspaceKnowledge({ home: dir }),
    transport: { run },
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    await toolRegistry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const folder = async (name, parent = null, place = null) =>
    (await engine.createFolder(name, parent, place)).folders.find((g) => g.name === name).id;
  return { engine, dir, places, folder };
}
const pwd = async (tools, id = "pwd") =>
  (await tools.call({ id, name: "bash", arguments: { command: "pwd" } })).content
    .trim()
    .split("\n")
    .find((line) => line.startsWith("/"));

test("a folder is made with its place to work in one step, and one that cannot be used leaves no folder behind", async (t) => {
  const { engine, places, folder } = setup(t);
  const nubex = await folder("Nubex", null, places.nubex);
  const made = engine.getLayout().folders.find((g) => g.id === nubex);
  assert.equal(made.workspacePath, places.nubex);
  assert.deepEqual(Object.keys(made).sort(), ["id", "name", "parentId", "workspacePath"]);
  await assert.rejects(engine.createFolder("Gone", null, join(places.nubex, "missing")));
  assert.equal(engine.getLayout().folders.length, 1);
  await assert.rejects(
    engine.createFolder("nubex", null, null),
    /A folder named “nubex” already exists/,
  );
  await assert.rejects(engine.setFolderWorkspace(nubex, join(places.nubex, "missing")));
  assert.equal(engine.getLayout().folders[0].workspacePath, places.nubex);
  await engine.setFolderWorkspace(nubex, null);
  assert.equal(engine.getLayout().folders[0].workspacePath, null);
  await assert.rejects(engine.setFolderWorkspace("nobody", places.own), /Folder not found/);
});

test("a chat works in its own folder wherever it is, else in the nearest folder's above it, else in none", async (t) => {
  const { engine, places, folder } = setup(t);
  const nubex = await folder("Nubex", null, places.nubex);
  const release = await folder("Release", nubex);
  const chat = engine.createChat();
  const at = async () => {
    const { folder: where, own, from, missing } = await engine.chatWorkspace(chat.id);
    return [where, own, from?.name ?? null, missing];
  };
  assert.deepEqual(await at(), [null, false, null, false]);
  engine.moveChat(chat.id, release);
  assert.deepEqual(await at(), [places.nubex, false, "Nubex", false], "two folders up");
  assert.deepEqual(await engine.folderWorksIn(nubex), {
    folder: places.nubex,
    own: true,
    from: null,
    missing: false,
  });
  assert.deepEqual(await engine.folderWorksIn(release), {
    folder: places.nubex,
    own: false,
    from: { id: nubex, name: "Nubex" },
    missing: false,
  });
  await engine.setFolderWorkspace(release, places.release);
  assert.deepEqual(await at(), [places.release, false, "Release", false], "the nearest");
  await engine.setChatWorkspace(chat.id, places.own);
  assert.deepEqual(await at(), [places.own, true, null, false], "its own, outside both");
  engine.moveChat(chat.id, "");
  assert.deepEqual(await at(), [places.own, true, null, false]);
  engine.moveChat(chat.id, release);
  await engine.setChatWorkspace(chat.id, null);
  assert.deepEqual(await at(), [places.release, false, "Release", false], "cleared");
  await engine.setFolderWorkspace(release, null);
  engine.moveFolder(release, undefined, null);
  assert.deepEqual(await at(), [null, false, null, false], "moved out of Nubex");
  // What its context is read from: the folder above when its own is inside it, else its own.
  engine.moveChat(chat.id, nubex);
  await engine.setChatWorkspace(chat.id, places.inside);
  assert.equal(engine.workspaceBinding(chat.id).workspaceRoot, places.nubex);
  await engine.setChatWorkspace(chat.id, places.own);
  assert.equal(engine.workspaceBinding(chat.id).workspaceRoot, places.own);
});

test("Bash runs where the chat works, and with no folder in the chat's own private one", async (t) => {
  const seen = [];
  const { engine, dir, places, folder } = setup(t, async ({ tools }) => {
    seen.push(await pwd(tools));
    return "ok";
  });
  const nubex = await folder("Nubex", null, places.nubex);
  const chat = engine.createChat();
  await engine.send(chat.id, "one");
  engine.moveChat(chat.id, nubex);
  await engine.send(chat.id, "two");
  await engine.setChatWorkspace(chat.id, places.own);
  await engine.send(chat.id, "three");
  assert.deepEqual(seen, [join(dir, "private", chat.id), places.nubex, places.own]);
});

test("a chat at work finishes its reply where it began, and the next one is where it was moved", async (t) => {
  const seen = [];
  let moved;
  const { engine, places, folder } = setup(t, async ({ tools }) => {
    seen.push(await pwd(tools, "a" + seen.length));
    moved?.();
    moved = undefined;
    seen.push(await pwd(tools, "b" + seen.length));
    return "ok";
  });
  const nubex = await folder("Nubex", null, places.nubex);
  const other = await folder("Other", null, places.own);
  const chat = engine.createChat();
  engine.moveChat(chat.id, nubex);
  moved = () => engine.moveChat(chat.id, other);
  await engine.send(chat.id, "one");
  await engine.send(chat.id, "two");
  assert.deepEqual(seen, [places.nubex, places.nubex, places.own, places.own]);
});

test("an agent works where its chat did when it started, and stays there when the chat is moved", async (t) => {
  const where = [];
  let agentId;
  const { engine, places, folder } = setup(t, async ({ messages, tools }) => {
    if (!tools.definitions.some((d) => d.name === "agent_start")) {
      where.push(await pwd(tools, "p" + where.length));
      return "Done.\nEvidence: ok\nOutcome: completed";
    }
    if (said(messages) === "go")
      agentId = JSON.parse(
        (
          await tools.call({
            id: "s",
            name: "agent_start",
            arguments: { brief: "Look", acceptance: "Done." },
          })
        ).content,
      ).agentId;
    if (said(messages) === "again")
      await tools.call({
        id: "m",
        name: "agent_message",
        arguments: { to: agentId, text: "Once more." },
      });
    return "ok";
  });
  const nubex = await folder("Nubex", null, places.nubex);
  const other = await folder("Other", null, places.own);
  const chat = engine.createChat();
  engine.moveChat(chat.id, nubex);
  await engine.send(chat.id, "go");
  await engine.whenIdle();
  engine.moveChat(chat.id, other);
  await engine.send(chat.id, "again");
  await engine.whenIdle();
  assert.deepEqual(where, [places.nubex, places.nubex]);
});

test("a place that is gone is said, and nothing runs there, or anywhere else, until another is chosen", async (t) => {
  const seen = [];
  let before = () => {};
  const { engine, places, folder } = setup(t, async ({ tools }) => {
    before();
    seen.push(
      await tools.call({ id: "c" + seen.length, name: "bash", arguments: { command: "pwd" } }),
    );
    return "ok";
  });
  const nubex = await folder("Nubex", null, places.release);
  const chat = engine.createChat();
  engine.moveChat(chat.id, nubex);
  assert.equal((await engine.chatWorkspace(chat.id)).missing, false);
  rmSync(places.release, { recursive: true });
  assert.equal((await engine.chatWorkspace(chat.id)).missing, true);
  assert.equal((await engine.folderWorksIn(nubex)).missing, true);
  writeFileSync(places.release, "a file now");
  assert.equal((await engine.chatWorkspace(chat.id)).missing, true);
  await assert.rejects(engine.send(chat.id, "go"), /Workspace folder is unavailable/);
  assert.equal(seen.length, 0, "no model was asked");
  await engine.setFolderWorkspace(nubex, places.nubex);
  assert.equal((await engine.chatWorkspace(chat.id)).missing, false);
  // Gone in the middle of a reply: the command is refused.
  before = () => rmSync(places.nubex, { recursive: true });
  await engine.send(chat.id, "go");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].isError, true);
  // Replaced by a link to another place: not the folder that was chosen.
  symlinkSync(places.own, places.nubex);
  assert.equal((await engine.chatWorkspace(chat.id)).missing, true);
});

test("a removed folder leaves its chats and folders one level up, and Undo puts it back as it was", async (t) => {
  const { engine, places, folder } = setup(t);
  const outer = await folder("Outer");
  const first = await folder("First", outer);
  const nubex = await folder("Nubex", outer, places.nubex);
  const last = await folder("Last", outer);
  const inner = await folder("Inner", nubex);
  const [a, b, c] = [1, 2, 3].map(() => engine.createChat().id);
  engine.moveChat(a, nubex);
  engine.moveChat(b, nubex);
  engine.moveChat(c, outer);
  const before = engine.getLayout();
  engine.removeFolder(nubex);
  const gone = engine.getLayout();
  assert.deepEqual(gone.items[outer], [c, a, b]);
  assert.equal(gone.folders.find((g) => g.id === inner).parentId, outer);
  assert.deepEqual(engine.restoreFolder(nubex), engine.getLayout());
  const after = engine.getLayout();
  assert.deepEqual(after.items, before.items);
  const under = (layout, parent) =>
    layout.folders.filter((g) => g.parentId === parent).map((g) => g.id);
  assert.deepEqual(under(after, outer), [first, nubex, last]);
  assert.deepEqual(under(after, nubex), [inner]);
  assert.equal(after.folders.find((g) => g.id === nubex).workspacePath, places.nubex);
  assert.throws(() => engine.restoreFolder(nubex), /can’t be put back/, "once");
});

test("Undo of a removed folder takes back only what is still where the removal put it, and says when it cannot", async (t) => {
  const { engine, folder } = setup(t);
  const nubex = await folder("Nubex");
  const other = await folder("Other");
  const [a, b, c] = [1, 2, 3].map(() => engine.createChat().id);
  for (const id of [a, b, c]) engine.moveChat(id, nubex);
  engine.removeFolder(nubex);
  engine.moveChat(a, other);
  await engine.deleteChat(b);
  engine.restoreFolder(nubex);
  assert.deepEqual(engine.getLayout().items[nubex], [c]);
  assert.deepEqual(engine.getLayout().items[other], [a]);
  engine.removeFolder(nubex);
  await folder("Nubex");
  assert.throws(() => engine.restoreFolder(nubex), /A folder named “Nubex” already exists/);
  assert.equal(engine.getLayout().folders.filter((g) => g.name === "Nubex").length, 1);
});

test("each removed folder can be put back while its Undo lasts, and two made at once under one name are one folder", async (t) => {
  const { engine, folder } = setup(t);
  const outer = await folder("Outer");
  const inner = await folder("Inner", outer);
  const chat = engine.createChat().id;
  engine.moveChat(chat, inner);
  const before = engine.getLayout();
  engine.removeFolder(inner);
  engine.removeFolder(outer);
  assert.deepEqual(engine.getLayout().folders, []);
  assert.throws(() => engine.restoreFolder(inner), /Folder not found/, "its own place first");
  engine.restoreFolder(outer);
  engine.restoreFolder(inner);
  assert.deepEqual(engine.getLayout(), before);
  const made = await Promise.allSettled([folder("Twice"), folder("twice")]);
  assert.deepEqual(made.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
});
