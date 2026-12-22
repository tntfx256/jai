import { test } from "node:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate, migrations, schemaVersion } from "@jai/engine/schema";
import { backUpDatabase, DatabaseBackupError } from "../src/database-backup.ts";
import { ownProfile } from "../src/profile-ownership.ts";

const old = schemaVersion - 1;
const first = `jai-v${old}.sqlite`;
const second = `jai-v${old}-2.sqlite`;

function sql(file, work) {
  const db = new DatabaseSync(file);
  try {
    return work(db);
  } finally {
    db.close();
  }
}
const addRow = (file, key) =>
  sql(file, (db) => db.prepare("INSERT INTO settings(key,value) VALUES(?,'1')").run(key));
const rows = (file) =>
  sql(file, (db) => db.prepare("SELECT key FROM settings ORDER BY key").all()).map(
    (row) => row.key,
  );
const versionOf = (file) => sql(file, (db) => db.prepare("PRAGMA user_version").get().user_version);

/** A synthetic profile whose database an older JAI wrote, with one row. */
function profile(t, version = old) {
  const root = mkdtempSync(path.join(tmpdir(), "jai-backup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  mkdirSync(data);
  const database = path.join(data, "jai.sqlite");
  sql(database, (db) => {
    db.exec("PRAGMA journal_mode=WAL");
    if (version)
      migrate(
        db,
        migrations.filter((step) => step.version <= version),
      );
  });
  if (version) addRow(database, "kept");
  const backups = path.join(data, "backups");
  return { root, database, backups, list: () => readdirSync(backups).sort() };
}

test("an older database is copied once, privately, and the source is not written to", (t) => {
  const { database, backups, list } = profile(t);
  const before = readFileSync(database);
  const copy = backUpDatabase(database);
  assert.equal(copy, path.join(backups, first));
  assert.equal(versionOf(copy), old);
  assert.deepEqual(rows(copy), ["kept"]);
  assert.equal(statSync(backups).mode & 0o777, 0o700);
  assert.equal(statSync(copy).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(database), before);
  assert.equal(backUpDatabase(database), copy);
  assert.deepEqual(list(), [first]);
});

test("a new, empty, current or newer database is not copied", (t) => {
  for (const version of [0, schemaVersion]) {
    const { database, backups } = profile(t, version);
    assert.equal(backUpDatabase(database), null);
    assert.equal(existsSync(backups), false);
  }
  const newer = profile(t);
  sql(newer.database, (db) => db.exec(`PRAGMA user_version=${schemaVersion + 1}`));
  assert.equal(backUpDatabase(newer.database), null);
  assert.equal(existsSync(newer.backups), false);
  assert.equal(backUpDatabase(path.join(newer.root, "missing.sqlite")), null);
});

test("rows that are only in a leftover write-ahead log are in the copy", (t) => {
  const source = profile(t);
  const target = profile(t);
  const writer = new DatabaseSync(source.database);
  writer.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO settings(key,value) VALUES('late','1')");
  // What a stopped JAI leaves: the database and a log that was never folded into it.
  copyFileSync(source.database, target.database);
  copyFileSync(`${source.database}-wal`, `${target.database}-wal`);
  writer.close();
  assert.ok(statSync(`${target.database}-wal`).size > 0);
  assert.deepEqual(rows(backUpDatabase(target.database)), ["kept", "late"]);
});

test("a migration that fails and is tried again keeps the first copy alone", (t) => {
  const { root, database, list } = profile(t);
  ownProfile(root)();
  const failing = [...migrations.slice(0, -1), { ...migrations.at(-1), up: () => assert.fail() }];
  assert.throws(() =>
    sql(database, (db) => {
      db.exec("PRAGMA journal_mode=WAL");
      migrate(db, failing);
    }),
  );
  ownProfile(root)();
  assert.deepEqual(list(), [first]);
});

test("chats added after a copy get a new one, and the first is left as it was", (t) => {
  const { database, backups, list } = profile(t);
  const copy = backUpDatabase(database);
  const bytes = readFileSync(copy);
  addRow(database, "later");
  const next = backUpDatabase(database);
  assert.equal(next, path.join(backups, second));
  assert.deepEqual(rows(next), ["kept", "later"]);
  assert.deepEqual(readFileSync(copy), bytes);
  assert.deepEqual(list(), [second, first].sort());
  assert.equal(backUpDatabase(database), next);
});

test("an older copy moved back into place is copied again, not taken for a newer copy", (t) => {
  const { database, backups, list } = profile(t);
  const restored = backUpDatabase(database);
  addRow(database, "later");
  backUpDatabase(database);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(database + suffix, { force: true });
  renameSync(restored, database);
  // A move keeps the file's old modification time.
  const past = new Date(Date.now() - 60_000);
  utimesSync(database, past, past);
  const copy = backUpDatabase(database);
  assert.equal(copy, path.join(backups, `jai-v${old}-3.sqlite`));
  assert.deepEqual(rows(copy), ["kept"]);
  assert.deepEqual(list(), [second, `jai-v${old}-3.sqlite`]);
});

test("a damaged copy and a link are left alone and a new copy is made beside them", (t) => {
  for (const spoil of [
    (file) => writeFileSync(file, "not a database"),
    (file) => writeFileSync(file, ""),
    (file, database) => symlinkSync(database, file),
  ]) {
    const { database, backups, list } = profile(t);
    mkdirSync(backups);
    spoil(path.join(backups, first), database);
    const size = statSync(path.join(backups, first)).size;
    assert.equal(backUpDatabase(database), path.join(backups, second));
    assert.equal(statSync(path.join(backups, first)).size, size);
    assert.deepEqual(list(), [second, first].sort());
  }
});

test("a backups folder that is a link is refused, and nothing is written through it", (t) => {
  const { root, database, backups } = profile(t);
  const elsewhere = path.join(root, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, backups);
  assert.throws(() => backUpDatabase(database), DatabaseBackupError);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test("its own leftover temporary files are removed and other files are kept", (t) => {
  const { database, backups, list } = profile(t);
  mkdirSync(backups);
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  for (const name of [`.jai-backup-${id}.tmp`, `.jai-backup-${id}.tmp-journal`, "notes.txt"])
    writeFileSync(path.join(backups, name), "x");
  mkdirSync(path.join(backups, `.jai-backup-${id.replace("0", "1")}.tmp`));
  backUpDatabase(database);
  assert.deepEqual(list(), [`.jai-backup-${id.replace("0", "1")}.tmp`, first, "notes.txt"].sort());
});

test("too little space stops before anything is copied", (t) => {
  const { database, list } = profile(t);
  assert.throws(
    () => backUpDatabase(database, { freeBytes: () => 10 }),
    (error) => error.kind === "space" && error.needed > statSync(database).size,
  );
  assert.deepEqual(list(), []);
});

test("a failure at any step keeps the source byte for byte and leaves no temporary file", (t) => {
  for (const step of [
    "freeBytes",
    "copy",
    "protect",
    "inspect",
    "syncFile",
    "publish",
    "syncFolder",
  ]) {
    const { database, list } = profile(t);
    const before = readFileSync(database);
    assert.throws(
      () =>
        backUpDatabase(database, {
          [step]: () => {
            throw new Error(`${step} failed`);
          },
        }),
      (error) => error instanceof DatabaseBackupError && error.kind === "failed",
      step,
    );
    assert.deepEqual(readFileSync(database), before, step);
    // Once the copy is published, a later failure keeps it.
    assert.deepEqual(list(), step === "syncFolder" ? [first] : [], step);
  }
  const { database, list } = profile(t);
  const full = () => {
    throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
  };
  // A half-written copy, as a disk that fills up leaves it.
  const copy = (_source, target) => {
    writeFileSync(target, "half");
    full();
  };
  assert.throws(() => backUpDatabase(database, { copy }), { kind: "space" });
  assert.deepEqual(list(), []);
});

test("a copy is never published over a file that is there", (t) => {
  const { database, backups } = profile(t);
  assert.throws(
    () =>
      backUpDatabase(database, {
        syncFile: () => writeFileSync(path.join(backups, first), "someone else's"),
      }),
    DatabaseBackupError,
  );
  assert.equal(readFileSync(path.join(backups, first), "utf8"), "someone else's");
});

test("a failed backup stops the start and frees the profile", (t) => {
  const { root, database, backups, list } = profile(t);
  writeFileSync(backups, "a file where the folder should be");
  const before = readFileSync(database);
  assert.throws(() => ownProfile(root), DatabaseBackupError);
  assert.deepEqual(readFileSync(database), before);
  rmSync(backups);
  ownProfile(root)();
  assert.deepEqual(list(), [first]);
});
