// The host's tests (test/host/*.test.mjs) run in a child process with every Node module the phone replaces replaced by its alias
// (test/fixtures/phone-node.mjs), so they test what a phone runs and not Node's own `fs`, `crypto` or `child_process`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const files = [
  "attachments",
  "bridge",
  "chat",
  "p4c-host",
  "p5-host",
  "phone-chat",
  "planner",
  "previews",
  "providers",
  "relay",
  "scripted",
].map((name) => join(here, "host", `${name}.test.mjs`));

test("the host's tests pass on the phone's aliases", () => {
  const run = spawnSync(
    process.execPath,
    ["--import", join(here, "fixtures/phone-node.mjs"), "--test", "--test-concurrency=1", ...files],
    // Without this the child sees it is inside a test run and skips its own.
    { encoding: "utf8", timeout: 280_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined } },
  );
  const count = (name) => Number(new RegExp(`^ℹ ${name} (\\d+)`, "m").exec(run.stdout)?.[1]);
  assert.equal(run.status, 0, run.stdout.slice(-4000) + run.stderr);
  assert.equal(count("cancelled"), 0, "a test file did not run to its end");
  assert.equal(count("fail"), 0);
  // 47 on 17 December, 49 with the previews, 52 with their order tests and the scripted launch, 55 with the chat view's, 64 with P4c's host calls, Automatic with a key and the scripted network, 89 with P5-a's accounts and its typed-answer test: a file that stopped running (a bad path, a renamed test) must not pass for free.
  assert.ok(count("pass") >= 89, `only ${count("pass")} tests passed`);
});
