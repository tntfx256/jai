// The engine's own tests, unchanged, run with `node:sqlite` replaced by the phone's alias (SQLite WebAssembly): the schema and its
// migrations, folders, chats, a stored turn, the queue, search by full text. The aliased SQLite keeps each file in memory under its path,
// so a database closed and opened again is the same one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const engine = join(here, "../../../packages/engine/test");
const files = [
  "chat-delete-undo",
  "chats-stopped",
  "folders",
  "host-notes",
  "kept-messages",
  "notify-user",
  "plain-chat-ask",
  "planner-chat",
  "planner-tools",
  "request-order",
  "retrieval",
  "schema",
  "skill-search",
  "steering",
].map((name) => join(engine, `${name}.test.mjs`));
// Two schema tests read the .sqlite file's own bytes from the real disk, which a phone's SQLite does not write there.
const skipped = [
  "a database of the build before the fresh start",
  "a database from a newer build is refused by the engine",
];

test("the engine's own tests pass on the phone's SQLite", () => {
  const run = spawnSync(
    process.execPath,
    [
      "--import",
      join(here, "fixtures/phone-sqlite.mjs"),
      "--test",
      "--test-concurrency=2",
      ...skipped.map((pattern) => `--test-skip-pattern=${pattern}`),
      ...files,
    ],
    // Without this the child sees it is inside a test run and skips its own.
    { encoding: "utf8", timeout: 240_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined } },
  );
  const count = (name) => Number(new RegExp(`^ℹ ${name} (\\d+)`, "m").exec(run.stdout)?.[1]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(count("cancelled"), 0, "a test file did not run to its end");
  assert.equal(
    count("fail"),
    0,
    run.stdout
      .split("\n")
      .filter((l) => l.startsWith("✖"))
      .join("\n") + run.stderr,
  );
  // 253 on 15 December: a file that stopped running (a bad path, a renamed test) must not pass for free.
  assert.ok(count("pass") >= 250, `only ${count("pass")} tests passed`);
});
