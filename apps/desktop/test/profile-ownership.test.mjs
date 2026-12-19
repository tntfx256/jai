import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ownProfile } from "../src/profile-ownership.ts";

test("refuses an incompatible profile without creating product files", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "jai-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "data"));
  const db = new DatabaseSync(path.join(dir, "data", "jai.sqlite"));
  db.exec("PRAGMA user_version=999999");
  db.close();
  const database = path.join(dir, "data", "jai.sqlite");
  const before = readFileSync(database);
  const files = readdirSync(path.join(dir, "data"));
  assert.throws(() => ownProfile(dir));
  assert.deepEqual(readdirSync(dir), ["data"]);
  assert.deepEqual(readdirSync(path.join(dir, "data")), files);
  assert.deepEqual(readFileSync(database), before);
});

test("locks a profile until its owner closes", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "jai-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const release = ownProfile(dir);
  assert.throws(() => ownProfile(dir), /Close the app/);
  release();
  ownProfile(dir)();
});
