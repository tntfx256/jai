import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { chmod, mkdtemp, realpath, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { prepareRollback, prepareSuccessfulTurn } from "../src/planner.ts";
import { migrationFixture } from "./migration-fixture.mjs";
const child = fileURLToPath(new URL("./migration-child.mjs", import.meta.url));
const temp = async () => realpath(await mkdtemp(join(tmpdir(), "jai-migration-lifecycle-")));
const peek = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return { ...db.prepare("SELECT * FROM memories").get() };
  } finally {
    db.close();
  }
};
function die(root, phase, operation = "update") {
  const result = spawnSync(process.execPath, [child, root, phase, operation], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.signal, "SIGKILL", `${phase}: ${result.stderr}`);
}

test("migration runs actual plugin process on isolated SQLite, rollback checks later edits and successful turn prunes backup", async () => {
  const root = await temp(),
    f = await migrationFixture(root);
  try {
    const before = await f.install(),
      file = f.dataFile();
    await f.update();
    assert.deepEqual(peek(file), { text: "before", origin: "migrated" });
    const after = await readFile(file);
    assert.notDeepEqual(after, before);
    assert.equal(f.ledger.read().rollback.migrations.length, 1);
    await f.lifecycle.validateRollbackMigrations(prepareRollback(await f.context()));
    const edited = new DatabaseSync(file);
    edited.exec("UPDATE memories SET origin='user edit'");
    edited.close();
    const editedBytes = await readFile(file),
      settings = await f.host.settings(),
      revision = f.ledger.read().revision;
    await assert.rejects(
      f.lifecycle.validateRollbackMigrations(prepareRollback(await f.context())),
      /data changed since migration/,
    );
    await assert.rejects(f.rollback(), /data changed since migration/);
    assert.deepEqual(await readFile(file), editedBytes);
    assert.deepEqual(await f.host.settings(), settings);
    assert.equal(f.ledger.read().revision, revision);
    assert.equal(f.ledger.journal(), null);
    await writeFile(file, after);
    await chmod(file, 0o600);
    await f.lifecycle.validateRollbackMigrations(prepareRollback(await f.context()));
    await f.rollback();
    assert(
      f.ledger
        .activity()
        .some(
          (entry) => entry.action === "Rolled back version" && entry.detail.includes("Operation:"),
        ),
    );
    assert.deepEqual(await readFile(file), before);
    assert.deepEqual(await readdir(join(root, "plugin-backups")), []);
    await f.update();
    const lineage = f.lineage();
    await f.execute(
      prepareSuccessfulTurn(await f.context(), lineage.lineage, lineage.current.sha256),
    );
    assert.equal(f.ledger.read().rollback, undefined);
    assert.deepEqual(await readdir(join(root, "plugin-backups")), []);
    assert.equal(peek(file).origin, "migrated");
  } finally {
    await f.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test("unsupported migration fails closed without changing the live bytes", async () => {
  const root = await temp(),
    f = await migrationFixture(root, { unsupportedHost: true });
  try {
    const before = await f.install();
    await assert.rejects(f.update(), /reversible host implementation/);
    assert.deepEqual(await readFile(f.dataFile()), before);
    assert.equal(f.ledger.journal(), null);
  } finally {
    f.close();
  }
  const again = await migrationFixture(root, { existing: true });
  try {
    const before = await readFile(again.dataFile());
    await assert.rejects(again.update(true));
    assert.deepEqual(await readFile(again.dataFile()), before);
    assert.equal(again.ledger.journal(), null);
    assert.deepEqual(await readdir(join(root, "plugin-backups")), []);
  } finally {
    await again.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test("actual installer process death before and after migration promotion reconciles receipts on restart", async () => {
  for (const phase of [
    "migration-capture-intent",
    "migration-captured",
    "migration-work-complete",
    "migration-receipt",
    "migration-promotion-displaced",
    "migration-promoted",
    "host-settings",
    "committed",
  ]) {
    const root = await temp(),
      first = await migrationFixture(root);
    const before = await first.install();
    first.close();
    die(root, phase);
    const recovered = await migrationFixture(root, { existing: true });
    try {
      await recovered.lifecycle.recover();
      await recovered.lifecycle.recover();
      assert.equal(recovered.ledger.journal(), null, phase);
      if (phase === "committed") {
        assert.equal(peek(recovered.dataFile()).origin, "migrated");
        assert.equal(recovered.ledger.read().rollback.migrations.length, 1);
        await recovered.rollback();
      }
      assert.deepEqual(await readFile(recovered.dataFile()), before, phase);
      assert.deepEqual(await readdir(join(root, "plugin-backups")), [], phase);
    } finally {
      await recovered.cleanup();
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("crash after restoring migration but before rollback commit reverses only exact restoration", async () => {
  for (const phase of ["migration-restore-displaced", "migration-restored"]) {
    const root = await temp(),
      f = await migrationFixture(root);
    const before = await f.install();
    await f.update();
    const after = await readFile(f.dataFile());
    f.close();
    die(root, phase, "rollback");
    const recovered = await migrationFixture(root, { existing: true });
    try {
      await recovered.lifecycle.recover();
      await recovered.lifecycle.recover();
      assert.deepEqual(await readFile(recovered.dataFile()), after);
      assert.equal(recovered.ledger.read().rollback.migrations.length, 1);
      await recovered.rollback();
      assert.deepEqual(await readFile(recovered.dataFile()), before);
    } finally {
      await recovered.cleanup();
      await rm(root, { recursive: true, force: true });
    }
  }
});
