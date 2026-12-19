import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMacWake } from "../src/mac-wake.ts";

const service = fileURLToPath(new URL("./fixtures/isolated-wake-service.mjs", import.meta.url));
test("isolated wake service registers, replaces and clears only its disposable state", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "jai-wake-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "test-wakes.json");
  await writeFile(
    stateFile,
    JSON.stringify({ owner: "jai-disposable-wake-test", registered: false, wakes: [] }),
  );
  const run = (binary, args, timeout) =>
    new Promise((resolve, reject) => {
      execFile(binary, [service, stateFile, ...args], { timeout }, (error, stdout) => {
        if (error) reject(error);
        else resolve({ stdout, code: 0 });
      });
    });
  const wake = createMacWake({
    clientPath: process.execPath,
    run,
    now: () => new Date("2030-01-01T00:00:00Z"),
  });
  assert.deepEqual(await wake.status(), { state: "not-registered" });
  assert.deepEqual(await wake.register(), { state: "enabled" });
  assert.deepEqual(await wake.setWakes([new Date("2030-01-02T00:00:00Z")]), {
    ok: true,
    scheduled: 1,
  });
  assert.deepEqual(JSON.parse(await readFile(stateFile, "utf8")).wakes, ["2030-01-02T00:00:00Z"]);
  assert.deepEqual(await wake.setWakes([]), { ok: true, scheduled: 0 });
  assert.deepEqual(await wake.unregister(), { state: "not-registered" });
  assert.deepEqual(JSON.parse(await readFile(stateFile, "utf8")), {
    owner: "jai-disposable-wake-test",
    registered: false,
    wakes: [],
  });
});
