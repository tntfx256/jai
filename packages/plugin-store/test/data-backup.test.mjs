import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OwnedDataBackup } from "../src/data-backup.ts";

test("per-lineage migration backup verifies exact data, refuses later edits and restores idempotently", async () => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-migration-test-")));
  const backups = new OwnedDataBackup(profile);
  const lineage = randomUUID();
  const other = randomUUID();
  try {
    await backups.initialize();
    const path = join(profile, "plugins-data", lineage);
    const otherPath = join(profile, "plugins-data", other);
    await mkdir(path, { mode: 0o700 });
    await mkdir(otherPath, { mode: 0o700 });
    await writeFile(join(path, "data.json"), "old", { mode: 0o600 });
    await writeFile(join(otherPath, "data.json"), "other", { mode: 0o600 });
    const backup = await backups.capture(randomUUID(), lineage);
    await writeFile(join(path, "data.json"), "migrated", { mode: 0o600 });
    const migrated = await backups.inspect(lineage);
    await writeFile(join(path, "data.json"), "later", { mode: 0o600 });
    await assert.rejects(backups.restore(backup, migrated), /changed since migration/);
    assert.equal(await readFile(join(path, "data.json"), "utf8"), "later");
    await writeFile(join(path, "data.json"), "migrated", { mode: 0o600 });
    await backups.restore(backup, migrated);
    await backups.restore(backup, migrated);
    assert.equal(await readFile(join(path, "data.json"), "utf8"), "old");
    assert.equal(await readFile(join(otherPath, "data.json"), "utf8"), "other");
    await backups.discard(backup);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

test("migration backup refuses linked data without touching outside file", async () => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-migration-link-")));
  const backups = new OwnedDataBackup(profile);
  const lineage = randomUUID();
  try {
    await backups.initialize();
    const path = join(profile, "plugins-data", lineage);
    await mkdir(path, { mode: 0o700 });
    const outside = join(profile, "outside.txt");
    await writeFile(outside, "keep", { mode: 0o600 });
    await symlink(outside, join(path, "linked"));
    await assert.rejects(backups.capture(randomUUID(), lineage), /unsafe path/);
    assert.equal(await readFile(outside, "utf8"), "keep");
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});
