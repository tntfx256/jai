import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { PERSONAL_STORE } from "../../plugins/memory/src/learned-store.ts";

// Deletion, folder ownership, link boundary and numbering: each reproduces a way repair could change data it does not own.
const transport = { run: async () => "ok" };
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-learned-safety-")));
  const engines = [];
  const open = (options = {}, db = "chats.sqlite") => {
    const e = new FixtureChatEngine({
      dbPath: join(dir, db),
      transport,
      retriever: null,
      ...options,
    });
    engines.push(e);
    return e;
  };
  t.after(() => {
    for (const e of engines) if (!e.closed) e.close();
    try {
      chmodSync(join(dir, "knowledge"), 0o755);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, root: join(dir, "knowledge"), open };
}
const read = (file) => readFileSync(file, "utf8");
test("repair removes no folder by a name prefix alone", (t) => {
  const f = fixture(t),
    engine = f.open();
  engine.learned.create({ storeId: "p1", kind: "memory", name: "x", text: "y", author: "model" });
  const unrelated = join(f.root, ".deleted-p1-abc");
  mkdirSync(unrelated);
  writeFileSync(join(unrelated, "keep.md"), "not ours to remove");
  engine.close();
  f.open();
  assert.equal(read(join(unrelated, "keep.md")), "not ours to remove");
});

test("a second database beside the first neither imports nor removes the first one's files", (t) => {
  const f = fixture(t),
    first = f.open();
  first.learned.create({
    storeId: PERSONAL_STORE,
    kind: "memory",
    name: "note",
    text: "First database note.",
    author: "model",
  });
  first.learned.create({
    storeId: PERSONAL_STORE,
    kind: "lesson",
    text: "First database lesson.",
    author: "model",
  });
  const second = f.open({}, "other.sqlite");
  assert.equal(second.learned.list(PERSONAL_STORE).length, 0);
  assert.equal(read(join(f.root, PERSONAL_STORE, "memories", "note.md")), "First database note.\n");
  assert.ok(existsSync(join(f.root, PERSONAL_STORE, "playbook.md")));
  assert.match(second.learned.repair().errors.join("\n"), /another database/);
  const { renderError } = second.learned.create({
    storeId: PERSONAL_STORE,
    kind: "memory",
    name: "mine",
    text: "Second.",
    author: "model",
  });
  assert.match(renderError, /another database/);
  assert.ok(!existsSync(join(f.root, PERSONAL_STORE, "memories", "mine.md")));
});

test("repair never reads, replaces or removes through a link that leaves the knowledge folder", (t) => {
  const f = fixture(t),
    engine = f.open();
  engine.learned.create({
    storeId: "p1",
    kind: "memory",
    name: "x",
    text: "inside",
    author: "model",
  });
  const outside = join(f.dir, "outside");
  mkdirSync(join(outside, "memories"), { recursive: true });
  writeFileSync(join(outside, "memories", "victim.md"), "outside file\n");
  writeFileSync(join(outside, "playbook.md"), "outside playbook\n");
  // A store folder that is a link, and a memories folder that is a link.
  symlinkSync(outside, join(f.root, "p2"));
  rmSync(join(f.root, "p1", "memories"), { recursive: true });
  symlinkSync(join(outside, "memories"), join(f.root, "p1", "memories"));
  const report = engine.learned.repair();
  assert.ok(report.errors.length >= 2, JSON.stringify(report));
  assert.equal(engine.learned.list("p2").length, 0);
  assert.equal(engine.learned.list("p1").length, 1);
  assert.deepEqual(readdirSync(join(outside, "memories")), ["victim.md"]);
  assert.equal(read(join(outside, "memories", "victim.md")), "outside file\n");
  assert.equal(read(join(outside, "playbook.md")), "outside playbook\n");
  assert.ok(
    engine.learned.revise(engine.learned.list("p1")[0].id, { text: "changed", author: "model" })
      .renderError,
  );
  assert.deepEqual(readdirSync(join(outside, "memories")), ["victim.md"]);
});

test("a hand-named lesson does not block automatic numbering", (t) => {
  const store = fixture(t).open().learned;
  store.create({ storeId: "p1", kind: "lesson", name: "PB-0002", text: "Named.", author: "model" });
  const names = [1, 2].map(
    (n) =>
      store.create({ storeId: "p1", kind: "lesson", text: `Unnamed ${n}.`, author: "model" }).name,
  );
  assert.deepEqual(names, ["pb-0001", "pb-0003"]);
});
