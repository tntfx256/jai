import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { PERSONAL_STORE } from "../../plugins/memory/src/learned-store.ts";

// What memory_write stores and renders: the engine's own API, below the tool.
const route = { id: "one", provider: "test", model: "model", account: "account" };
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-memory-store-")));
  const engines = [];
  const open = (options = {}) => {
    const e = new FixtureChatEngine({
      dbPath: join(dir, "chats.sqlite"),
      retriever: null,
      ...options,
      transport: { routes: async () => [route], run: async () => "ok" },
    });
    engines.push(e);
    return e;
  };
  t.after(() => {
    for (const e of engines) if (!e.closed) e.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const file = (name) => join(dir, "knowledge", PERSONAL_STORE, "memories", `${name}.md`);
  return { open, file };
}
/** memory_write as a chat calls it. */
const writer = (engine, turnId = null) => {
  const api = engine.learningApi({
    chatId: engine.createChat("Writer").id,
    turnId,
    signal: new AbortController().signal,
  });
  return (request) => api.write({ reason: "The user said so.", ...request });
};
const memories = (engine) => engine.learned.list(PERSONAL_STORE, { kind: "memory" });

test("memory_write saves a memory in the store, once, with its turn and its file", (t) => {
  const f = fixture(t),
    engine = f.open();
  const write = writer(engine, "turn-1");
  assert.match(write({ op: "add", text: " Launch is on Monday. " }).content, /^Saved memory /);
  assert.match(
    write({ op: "add", text: "Launch is on Monday." }).content,
    /^Already saved as memory /,
  );
  const [memory, ...others] = memories(engine);
  assert.deepEqual(others, []);
  assert.deepEqual(
    [memory.text, memory.author, memory.reach],
    ["Launch is on Monday.", "model", "recall"],
  );
  assert.equal(engine.learned.revisions(memory.id)[0].sourceTurnId, "turn-1");
  assert.equal(readFileSync(f.file(memory.name), "utf8"), "Launch is on Monday.\n");
});

test("memories are compared as stored: line endings unified and trimmed", (t) => {
  const f = fixture(t),
    engine = f.open();
  const write = writer(engine);
  assert.match(write({ op: "add", text: "Line 1\r\nLine 2" }).content, /^Saved memory/);
  for (const text of ["Line 1\r\nLine 2", " Line 1\nLine 2 "])
    assert.match(write({ op: "add", text }).content, /^Already saved/);
  assert.deepEqual(
    memories(engine).map((m) => m.text),
    ["Line 1\nLine 2"],
  );
  const [{ id }] = memories(engine);
  write({ op: "update", name: id, text: "c\r\nd" });
  assert.equal(memories(engine)[0].text, "c\nd");
});

test("a memory that is off and has the same text is found, and stays off", (t) => {
  const f = fixture(t),
    engine = f.open();
  const { id } = engine.learned.create({
    storeId: PERSONAL_STORE,
    kind: "memory",
    text: "Background fact.",
    author: "user",
    reach: "off",
  });
  assert.match(writer(engine)({ op: "add", text: "Background fact." }).content, /^Already saved/);
  assert.deepEqual(
    memories(engine).map((m) => [m.id, m.reach]),
    [[id, "off"]],
  );
});

test("a corrected memory keeps its revisions, and a deleted one stays deleted, after a restart", (t) => {
  const f = fixture(t);
  let engine = f.open();
  let write = writer(engine);
  write({ op: "add", name: "api", text: "The API listens on 8080." });
  write({ op: "add", name: "gone", text: "Delete me." });
  write({ op: "update", name: "api", text: "The API listens on 8081." });
  write({ op: "delete", name: "gone" });
  engine.close();
  engine = f.open();
  assert.deepEqual(
    memories(engine).map((m) => m.text),
    ["The API listens on 8081."],
  );
  const [{ id }] = memories(engine);
  assert.deepEqual(
    engine.learned.revisions(id).map((r) => [r.author, r.text]),
    [
      ["model", "The API listens on 8080."],
      ["model", "The API listens on 8081."],
    ],
  );
  write = writer(engine);
  assert.equal(write({ op: "update", name: "gone", text: "Back." }).isError, true);
  assert.ok(!existsSync(f.file("gone")));
});

test("automatic lesson numbers are never reused after a lesson is retired", (t) => {
  const f = fixture(t),
    store = f.open().learned;
  const first = store.create({ storeId: "p1", kind: "lesson", text: "First.", author: "model" });
  store.retire(first.id, "wrong");
  assert.equal(
    store.create({ storeId: "p1", kind: "lesson", text: "Second.", author: "model" }).name,
    "pb-0002",
  );
});

test("generated names keep whole characters, so memories differing in a final astral character both save", (t) => {
  const f = fixture(t),
    engine = f.open();
  for (const last of ["\u{10400}", "\u{10401}"])
    engine.learned.create({
      storeId: PERSONAL_STORE,
      kind: "memory",
      text: "a".repeat(59) + last,
      author: "model",
    });
  const names = memories(engine).map((m) => m.name);
  assert.equal(names.length, 2);
  assert.notEqual(names[0], names[1]);
  for (const name of names) assert.ok(name.isWellFormed(), name);
});

test("a memory_write whose file cannot be written still saves and reports a file-sync warning", (t) => {
  const f = fixture(t);
  let fail = false;
  const engine = f.open({
    learnedFaults: {
      beforeRename: () => {
        if (fail) throw new Error("disk full");
      },
    },
  });
  const write = writer(engine);
  write({ op: "add", text: "Old text." });
  const [memory] = memories(engine);
  fail = true;
  const edited = write({ op: "update", name: memory.id, text: "New text." });
  assert.match(edited.content, /^Updated memory .*disk full/s);
  assert.equal(engine.learned.get(memory.id).text, "New text.");
  assert.equal(readFileSync(f.file(memory.name), "utf8"), "Old text.\n");
  assert.match(
    write({ op: "add", text: "Remembered." }).content,
    /^Saved memory .*file.*disk full/s,
  );
  // Once the file can be written, the next repair brings it up to date and the warning goes away.
  fail = false;
  engine.learned.repair(PERSONAL_STORE);
  // A generated name follows the corrected text: the file moves to the new name and the old one goes.
  assert.equal(engine.learned.get(memory.id).name, "new-text");
  assert.equal(readFileSync(f.file("new-text"), "utf8"), "New text.\n");
  assert.ok(!existsSync(f.file(memory.name)));
  assert.doesNotMatch(
    write({ op: "update", name: memory.id, text: "Newest text." }).content,
    /disk full/,
  );
});
