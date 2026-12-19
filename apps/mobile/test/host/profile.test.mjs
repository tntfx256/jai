import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "../../src/node/sqlite.ts";
import { makeHost, memorySecrets } from "./helpers.mjs";

test("phone preflight refuses a newer profile before touching secrets and releases its lock", async () => {
  const path = `/newer-${Math.random()}.sqlite`;
  const db = new DatabaseSync(path);
  db.exec(
    "PRAGMA user_version=999999; CREATE TABLE evidence (value TEXT); INSERT INTO evidence VALUES ('unchanged')",
  );
  db.close();
  const secrets = memorySecrets();
  await assert.rejects(makeHost({ dbPath: path, secrets }), /newer JAI/);
  assert.deepEqual(secrets.log, []);
  const check = new DatabaseSync(path);
  assert.equal(check.prepare("SELECT value FROM evidence").get().value, "unchanged");
  assert.equal(check.prepare("PRAGMA user_version").get().user_version, 999999);
  check.exec("PRAGMA user_version=0");
  check.close();
  const { host } = await makeHost({ dbPath: path, secrets });
  await host.close();
});

test("phone profile permits one host until close", async () => {
  const path = `/locked-${Math.random()}.sqlite`;
  const { host } = await makeHost({ dbPath: path });
  await assert.rejects(makeHost({ dbPath: path }), /already open/);
  await host.close();
  const next = await makeHost({ dbPath: path });
  await next.host.close();
});

test("preflight opens an existing database read-only", () => {
  const path = `/readonly-${Math.random()}.sqlite`;
  const writable = new DatabaseSync(path);
  writable.exec("CREATE TABLE original (value TEXT)");
  writable.close();
  const readonly = new DatabaseSync(path, { readOnly: true });
  assert.throws(() => readonly.exec("INSERT INTO original VALUES ('changed')"), /readonly/i);
  assert.deepEqual(readonly.prepare("SELECT * FROM original").all(), []);
  readonly.close();
});
