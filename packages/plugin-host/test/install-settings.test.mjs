import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { InstallSettings } from "../src/install-settings.ts";

test("Core batches installer settings with durable idempotent receipts and a revision CAS", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const settings = new InstallSettings(db);
    const old = settings.snapshot();
    const changes = [
      { key: "choice:context", before: null, after: "lineage:jai@1" },
      { key: "choice:memory", before: null, after: "lineage:learned@4" },
    ];
    const receipt = settings.apply("op-1", old.revision, changes);
    assert.deepEqual(receipt.effects, []);
    assert.deepEqual(new InstallSettings(db).receipt("op-1"), receipt);
    assert.deepEqual(settings.apply("op-1", old.revision, changes), receipt);
    assert.throws(
      () => settings.apply("op-1", old.revision, [changes[0]]),
      /changed after approval/,
    );
    assert.throws(() => settings.apply("old", old.revision, []), /changed since approval/);
    assert.throws(
      () =>
        settings.apply("invalid", receipt.snapshot.revision, [
          { key: "choice:skills", before: null, after: "ok" },
          { key: "unknown", before: null, after: "no" },
        ]),
      /Invalid/,
    );
    assert.deepEqual(settings.snapshot(), receipt.snapshot);
    const reverted = settings.revert("op-1", receipt.snapshot.revision, old);
    assert.equal(reverted.status, "reverted");
    assert.deepEqual(reverted.snapshot.values, old.values);
    assert.deepEqual(settings.revert("op-1", receipt.snapshot.revision, old), reverted);
  } finally {
    db.close();
  }
});
