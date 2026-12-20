import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  renameSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { LearnedStore, PERSONAL_STORE } from "../../plugins/memory/src/learned-store.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";

const transport = { run: async () => "ok" };
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-learned-")));
  const engines = [];
  const open = (options = {}) => {
    const e = new FixtureChatEngine({
      dbPath: join(dir, "chats.sqlite"),
      transport,
      retriever: null,
      ...options,
    });
    engines.push(e);
    return e;
  };
  t.after(() => {
    for (const e of engines) if (!e.closed) e.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, root: join(dir, "knowledge"), open };
}
const read = (file) => readFileSync(file, "utf8");

test("the schema has the four learned tables", (t) => {
  const engine = fixture(t).open();
  const tables = engine.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('learned_items','learned_revisions','learned_uses','reflections') ORDER BY name",
    )
    .all()
    .map((r) => r.name);
  assert.deepEqual(tables, ["learned_items", "learned_revisions", "learned_uses", "reflections"]);
});

test("items keep every revision and render their current text beside the database", (t) => {
  const f = fixture(t),
    engine = f.open(),
    store = engine.learned;
  assert.equal(store.root, f.root);
  const { id } = store.create({
    storeId: "p1",
    kind: "memory",
    name: "api-port",
    text: "The API listens on 8080.",
    author: "model",
    sourceTurnId: "turn-1",
  });
  const file = join(f.root, "p1", "memories", "api-port.md");
  assert.equal(read(file), "The API listens on 8080.\n");
  assert.deepEqual(
    store.revise(id, { text: "The API listens on 8081.", author: "model", sourceTurnId: "turn-2" }),
    { id, rev: 2, changed: true, name: "api-port" },
  );
  assert.equal(
    store.revise(id, { text: "The API listens on 8081.\n", author: "model" }).changed,
    false,
  );
  assert.equal(read(file), "The API listens on 8081.\n");
  assert.deepEqual(
    store.revisions(id).map((r) => [r.rev, r.author, r.sourceTurnId]),
    [
      [1, "model", "turn-1"],
      [2, "model", "turn-2"],
    ],
  );
  store.setReach(id, "off");
  assert.equal(store.list("p1")[0].reach, "off");
  assert.throws(() => store.setReach(id, "pinned"), /Unknown reach/);
  assert.throws(
    () =>
      store.create({ storeId: "p1", kind: "memory", name: "API-port", text: "x", author: "model" }),
    /already exists/,
  );
  assert.throws(
    () =>
      store.create({
        storeId: "p1",
        kind: "memory",
        name: "../escape",
        text: "x",
        author: "model",
      }),
    /Invalid learned item name/,
  );
  assert.throws(
    () => store.create({ storeId: "../p", kind: "memory", name: "x", text: "x", author: "model" }),
    /Invalid learned store ID/,
  );

  const a = store.create({
    storeId: "p1",
    kind: "lesson",
    text: "Run the engine tests before claiming done.",
    author: "model",
  });
  const b = store.create({
    storeId: "p1",
    kind: "lesson",
    text: "Check the migration number.",
    author: "model",
  });
  assert.deepEqual([a.name, b.name], ["pb-0001", "pb-0002"]);
  store.revise(a.id, {
    text: "Run `pnpm --filter @jai/engine test` before claiming done.",
    author: "model",
  });
  const playbook = join(f.root, "p1", "playbook.md");
  assert.match(
    read(playbook),
    /<!-- lesson pb-0001 rev 2 -->\nRun `pnpm --filter @jai\/engine test` before claiming done.\n\n<!-- lesson pb-0002 rev 1 -->\nCheck the migration number.\n$/,
  );

  store.retire(id, "superseded");
  assert.ok(!existsSync(file));
  assert.equal(store.list("p1", { kind: "memory" }).length, 0);
  assert.equal(
    store.list("p1", { kind: "memory", includeRetired: true })[0].retiredReason,
    "superseded",
  );
  assert.equal(store.revisions(id).length, 2);
  assert.throws(() => store.revise(id, { text: "again", author: "model" }), /retired/);
  store.retire(a.id, "wrong");
  store.retire(b.id, "wrong");
  assert.ok(!existsSync(playbook));
});

test("two turns writing in overlapping turns both land as separate revisions", (t) => {
  const f = fixture(t),
    engine = f.open();
  // A second connection to the same file stands in for a second writer that commits while the first turn is still open.
  const other = new DatabaseSync(join(f.dir, "chats.sqlite"));
  other.exec("PRAGMA busy_timeout=5000");
  t.after(() => other.close());
  const one = engine.learned,
    two = new LearnedStore(other, { root: f.root });
  const { id } = one.create({
    storeId: "p1",
    kind: "memory",
    name: "ports",
    text: "web: 3000",
    author: "model",
    sourceTurnId: "a0",
  });
  // Both turns read revision 1 before either writes.
  assert.equal(one.get(id).rev, 1);
  assert.equal(two.get(id).rev, 1);
  const first = one.revise(id, {
    text: "web: 3000\napi: 8080",
    author: "model",
    sourceTurnId: "turn-a",
  });
  const second = two.revise(id, {
    text: "web: 3000\nworker: 9090",
    author: "model",
    sourceTurnId: "turn-b",
  });
  assert.deepEqual([first.rev, second.rev], [2, 3]);
  assert.deepEqual(
    one.revisions(id).map((r) => [r.rev, r.sourceTurnId]),
    [
      [1, "a0"],
      [2, "turn-a"],
      [3, "turn-b"],
    ],
  );
  assert.equal(read(join(f.root, "p1", "memories", "ports.md")), "web: 3000\nworker: 9090\n");
  // The first writer's file is not stale: its own render saw the later commit and nothing needs repair.
  assert.deepEqual(one.repair("p1"), { rendered: [], removed: [], conflicts: [], errors: [] });
});

test("a failure between the commit and the rename leaves the old file, and the next start renders the new revision", (t) => {
  const f = fixture(t);
  let fail = false;
  const engine = f.open({
    learnedFaults: {
      beforeRename: () => {
        if (fail) throw new Error("crash before rename");
      },
    },
  });
  const memory = engine.learned.create({
    storeId: "p1",
    kind: "memory",
    name: "deploy",
    text: "Deploy on Fridays.",
    author: "model",
  });
  const lesson = engine.learned.create({
    storeId: "p1",
    kind: "lesson",
    text: "Read the plan first.",
    author: "model",
  });
  fail = true;
  // The write committed, so it is not reported as failed; the render error is returned beside it.
  assert.deepEqual(
    engine.learned.revise(memory.id, { text: "Never deploy on Fridays.", author: "model" }),
    { id: memory.id, rev: 2, changed: true, name: "deploy", renderError: "crash before rename" },
  );
  assert.equal(
    engine.learned.revise(lesson.id, { text: "Read the whole plan first.", author: "model" })
      .renderError,
    "crash before rename",
  );
  const file = join(f.root, "p1", "memories", "deploy.md"),
    playbook = join(f.root, "p1", "playbook.md");
  assert.equal(read(file), "Deploy on Fridays.\n");
  assert.match(read(playbook), /rev 1 -->\nRead the plan first\./);
  assert.equal(engine.learned.get(memory.id).rev, 2);
  engine.close();
  const next = f.open();
  assert.equal(read(file), "Never deploy on Fridays.\n");
  assert.match(read(playbook), /rev 2 -->\nRead the whole plan first\./);
  // The stale files were JAI's own, so nothing was kept as a conflict.
  assert.ok(!existsSync(join(f.root, "p1", "conflicts")));
  assert.deepEqual(
    next.learned.revisions(memory.id).map((r) => r.author),
    ["model", "model"],
  );
  assert.deepEqual(
    next.learned.revisions(lesson.id).map((r) => r.author),
    ["model", "model"],
  );
});

test("a process killed between the commit and the rename is repaired on the next start", (t) => {
  const f = fixture(t);
  const engineUrl = pathToFileURL(join(import.meta.dirname, "fixtures", "engine.mjs")).href;
  const script = join(f.dir, "kill.mjs");
  writeFileSync(
    script,
    `import { FixtureChatEngine } from ${JSON.stringify(engineUrl)};
let kill = false;
const engine = new FixtureChatEngine({ dbPath: ${JSON.stringify(join(f.dir, "chats.sqlite"))}, transport: { run: async () => 'ok' }, retriever: null,
  learnedFaults: { beforeRename: () => { if (kill) process.kill(process.pid, 'SIGKILL'); } } });
const { id } = engine.learned.create({ storeId: 'p1', kind: 'memory', name: 'deploy', text: 'Deploy on Fridays.', author: 'model' });
kill = true;
engine.learned.revise(id, { text: 'Never deploy on Fridays.', author: 'model' });
console.log('not killed');
`,
  );
  const child = spawnSync(process.execPath, [script], { encoding: "utf8", env: process.env });
  assert.equal(child.signal, "SIGKILL", child.stderr || child.stdout);
  const memories = join(f.root, "p1", "memories"),
    file = join(memories, "deploy.md");
  assert.equal(read(file), "Deploy on Fridays.\n");
  assert.ok(
    readdirSync(memories).some((name) => name.includes(".tmp-")),
    "the killed write left its temporary file",
  );
  const engine = f.open();
  assert.equal(read(file), "Never deploy on Fridays.\n");
  assert.deepEqual(readdirSync(memories), ["deploy.md"]);
  const [item] = engine.learned.list("p1");
  assert.deepEqual(
    engine.learned.revisions(item.id).map((r) => [r.rev, r.author]),
    [
      [1, "model"],
      [2, "model"],
    ],
  );
});

test("rendered files are read-only, and a file changed outside JAI is restored with the change kept aside", (t) => {
  const f = fixture(t),
    engine = f.open(),
    store = engine.learned;
  const memory = store.create({
    storeId: PERSONAL_STORE,
    kind: "memory",
    name: "style",
    text: "Answer briefly.",
    author: "model",
  });
  store.create({
    storeId: PERSONAL_STORE,
    kind: "lesson",
    text: "Quote the error.",
    author: "model",
  });
  const dir = join(f.root, PERSONAL_STORE),
    file = join(dir, "memories", "style.md"),
    playbook = join(dir, "playbook.md");
  for (const path of [file, playbook]) assert.equal(statSync(path).mode & 0o777, 0o444, path);
  // A forced save, a playbook edit and a file written by hand.
  chmodSync(file, 0o644);
  writeFileSync(file, "Answer at length.\n");
  chmodSync(playbook, 0o644);
  writeFileSync(playbook, read(playbook).replace("Quote the error.", "Quote nothing."));
  writeFileSync(join(dir, "memories", "editor.md"), "Uses Zed.\n");
  engine.close();
  const next = f.open(),
    again = next.learned;
  assert.equal(read(file), "Answer briefly.\n");
  assert.match(read(playbook), /Quote the error\./);
  assert.ok(!existsSync(join(dir, "memories", "editor.md")));
  for (const path of [file, playbook]) assert.equal(statSync(path).mode & 0o777, 0o444, path);
  const kept = readdirSync(join(dir, "conflicts"))
    .map((name) => read(join(dir, "conflicts", name)))
    .sort();
  assert.equal(kept.length, 3);
  assert.ok(
    kept.includes("Answer at length.\n") &&
      kept.includes("Uses Zed.\n") &&
      kept.some((text) => text.includes("Quote nothing.")),
  );
  // Nothing is imported: no revisions and no new memory.
  assert.equal(again.revisions(memory.id).length, 1);
  assert.deepEqual(
    again.list(PERSONAL_STORE, { kind: "memory" }).map((m) => m.name),
    ["style"],
  );
  // A change made while JAI runs is kept the same way before a write replaces the file, and the write reports it.
  chmodSync(file, 0o644);
  writeFileSync(file, "Answer in one line.");
  const revised = again.revise(memory.id, { text: "Answer in one or two lines.", author: "model" });
  assert.equal(revised.conflicts.length, 1);
  assert.equal(read(revised.conflicts[0]), "Answer in one line.");
  assert.equal(read(file), "Answer in one or two lines.\n");
  assert.deepEqual(again.repair(PERSONAL_STORE), {
    rendered: [],
    removed: [],
    conflicts: [],
    errors: [],
  });
});

test("writes and turns leave the checkout a chat works in untouched", async (t) => {
  const f = fixture(t);
  const home = join(f.dir, "home"),
    checkout = join(home, "checkout");
  mkdirSync(checkout, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: checkout });
  writeFileSync(join(checkout, "README.md"), "hello\n");
  execFileSync("git", ["add", "."], { cwd: checkout });
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init"],
    { cwd: checkout },
  );
  const route = { id: "r", provider: "test", model: "m", contextWindow: 100_000 };
  const engine = f.open({
    routes: [route],
    workspaceKnowledge: createWorkspaceKnowledge({ home }),
  });
  const [folder] = (await engine.createFolder("Launch", null, checkout)).folders;
  const chat = engine.createChat("Chat", { folderId: folder.id });
  const storeId = PERSONAL_STORE;
  const { id } = engine.learned.create({
    storeId,
    kind: "memory",
    name: "ports",
    text: "web: 3000",
    author: "model",
  });
  engine.learned.create({ storeId, kind: "lesson", text: "Run the tests.", author: "model" });
  engine.learned.revise(id, { text: "web: 3001", author: "model" });
  // A change outside JAI is restored by the repair before a turn's snapshot, and kept in the knowledge folder.
  const file = join(f.root, storeId, "memories", "ports.md");
  chmodSync(file, 0o644);
  writeFileSync(file, "web: 3002\n");
  await engine.send(chat.id, "hello", route.id);
  assert.equal(read(file), "web: 3001\n");
  assert.equal(engine.learned.get(id).rev, 2);
  assert.equal(readdirSync(join(f.root, storeId, "conflicts")).length, 1);
  engine.learned.retire(id, "done");
  assert.equal(
    execFileSync("git", ["status", "--porcelain", "--ignored"], {
      cwd: checkout,
      encoding: "utf8",
    }),
    "",
  );
  assert.deepEqual(readdirSync(checkout).sort(), [".git", "README.md"]);
  assert.ok(existsSync(join(f.root, storeId, "playbook.md")));
});

test("a knowledge root that cannot be listed is reported by repair and does not stop the engine from opening", (t) => {
  const f = fixture(t);
  writeFileSync(f.root, "not a folder");
  const engine = f.open();
  const report = engine.learned.repair();
  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0], /not a folder/);
  // Stores in SQLite are still repaired when the folder listing fails; here rendering fails on the same path and is reported.
  const { renderError } = engine.learned.create({
    storeId: "p1",
    kind: "memory",
    name: "x",
    text: "y",
    author: "model",
  });
  assert.match(renderError, /not a folder/);
});

test("revise and retire still commit when their file cannot be rendered, and report the render error", (t) => {
  const f = fixture(t);
  writeFileSync(f.root, "not a folder");
  const store = f.open().learned;
  const { id, renderError } = store.create({
    storeId: "p1",
    kind: "memory",
    name: "x",
    text: "one",
    author: "model",
  });
  assert.ok(renderError);
  const revised = store.revise(id, { text: "two", author: "model" });
  assert.equal(revised.rev, 2);
  assert.match(revised.renderError, /not a folder/);
  assert.match(store.retire(id, "done").renderError, /not a folder/);
  assert.ok(store.get(id).retiredAt);
});

test("a write after a failed render commits even while rendering keeps failing", (t) => {
  const f = fixture(t);
  let fail = false;
  const store = f.open({
    learnedFaults: {
      beforeRename: () => {
        if (fail) throw new Error("disk full");
      },
    },
  }).learned;
  const { id } = store.create({
    storeId: "p1",
    kind: "memory",
    name: "x",
    text: "one",
    author: "model",
  });
  fail = true;
  assert.equal(store.revise(id, { text: "two", author: "model" }).renderError, "disk full");
  // The file still holds revision 1, a stale text and not a hand edit.
  assert.deepEqual(store.revise(id, { text: "three", author: "model" }), {
    id,
    rev: 3,
    changed: true,
    name: "x",
    renderError: "disk full",
  });
  assert.deepEqual(
    store.revisions(id).map((r) => r.author),
    ["model", "model", "model"],
  );
});

test("a lesson is created while the playbook is stale and cannot be written", (t) => {
  const f = fixture(t);
  let fail = false;
  const store = f.open({
    learnedFaults: {
      beforeRename: () => {
        if (fail) throw new Error("disk full");
      },
    },
  }).learned;
  const a = store.create({ storeId: "p1", kind: "lesson", text: "First lesson.", author: "model" });
  fail = true;
  store.revise(a.id, { text: "First lesson, revised.", author: "model" });
  fail = false;
  const dir = join(f.root, "p1");
  chmodSync(dir, 0o555);
  t.after(() => {
    try {
      chmodSync(dir, 0o755);
    } catch {}
  });
  const b = store.create({
    storeId: "p1",
    kind: "lesson",
    text: "Second lesson.",
    author: "model",
  });
  assert.equal(b.rev, 1);
  assert.match(b.renderError, /EACCES|EPERM/);
  assert.deepEqual(
    store.list("p1", { kind: "lesson" }).map((l) => [l.name, l.rev]),
    [
      ["pb-0001", 2],
      ["pb-0002", 1],
    ],
  );
  chmodSync(dir, 0o755);
  assert.deepEqual(store.repair("p1").errors, []);
  assert.match(
    read(join(dir, "playbook.md")),
    /rev 2 -->\nFirst lesson, revised\.\n\n<!-- lesson pb-0002 rev 1 -->\nSecond lesson\./,
  );
});

test("a case-only rename with an edit is restored once, with the edit kept aside", (t) => {
  const f = fixture(t),
    store = f.open().learned;
  const { id } = store.create({
    storeId: "p1",
    kind: "memory",
    name: "roadmap",
    text: "Ship in March.",
    author: "model",
  });
  const dir = join(f.root, "p1", "memories");
  renameSync(join(dir, "roadmap.md"), join(dir, "Roadmap.md"));
  chmodSync(join(dir, "Roadmap.md"), 0o644);
  writeFileSync(join(dir, "Roadmap.md"), "Ship in April.\n");
  const report = store.repair("p1");
  assert.equal(report.conflicts.length, 1);
  assert.equal(read(report.conflicts[0]), "Ship in April.\n");
  assert.deepEqual(
    readdirSync(dir).map((n) => n.toLowerCase()),
    ["roadmap.md"],
  );
  assert.equal(read(join(dir, readdirSync(dir)[0])), "Ship in March.\n");
  assert.equal(store.revisions(id).length, 1);
  assert.deepEqual(store.repair("p1").errors, []);
});
