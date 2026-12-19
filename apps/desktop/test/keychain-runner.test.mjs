import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ChromeCookiesError, readChromePassword } from "../src/chrome-cookies.ts";
import { KEYCHAIN_MAX_BYTES, createSecurityRunner, minimalEnv } from "../src/keychain-runner.ts";
import { randomPassword } from "./fixtures/cookie-fixtures.mjs";

// The Keychain runner over a fake `spawn`: no test starts `security`, reads the Keychain or shows a prompt. Every secret here is made up
// at run time, and a failing check names the check and never prints one.

const zero = (buffer) => buffer.every((byte) => byte === 0);
const ENV = {
  HOME: "/Users/someone",
  USER: "someone",
  LOGNAME: "someone",
  TMPDIR: "/tmp/x/",
  PATH: "/opt/evil",
  SECRET_TOKEN: "x",
  DYLD_INSERT_LIBRARIES: "y",
};

/** A child the test drives: it emits what the command would, and records the kill. */
function fakeSpawn() {
  const spawned = [];
  const spawn = (file, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kills = [];
    child.kill = (signal) => {
      child.kills.push(signal);
      return true;
    };
    child.call = { file, args, options };
    spawned.push(child);
    return child;
  };
  return { spawn, spawned };
}

test("the command, its arguments and its options are exactly these, and there is no timeout", async () => {
  const { spawn, spawned } = fakeSpawn();
  const run = createSecurityRunner(spawn, ENV)(new AbortController().signal);
  const password = randomPassword();
  const pending = readChromePassword(run);
  const [child] = spawned;
  assert.equal(child.call.file, "/usr/bin/security");
  assert.deepEqual(child.call.args, [
    "find-generic-password",
    "-w",
    "-s",
    "Chrome Safe Storage",
    "-a",
    "Chrome",
  ]);
  assert.deepEqual(child.call.options.stdio, ["ignore", "pipe", "ignore"]);
  assert.deepEqual(
    Object.keys(child.call.options).sort(),
    ["env", "stdio"],
    "no timeout, no signal, no shell, no maxBuffer key",
  );
  assert.deepEqual(child.call.options.env, {
    PATH: "/usr/bin:/bin",
    HOME: "/Users/someone",
    USER: "someone",
    LOGNAME: "someone",
    TMPDIR: "/tmp/x/",
  });
  child.stdout.emit("data", Buffer.concat([password, Buffer.from("\n")]));
  child.emit("close", 0, null);
  const got = await pending;
  assert.ok(got.equals(password), "the password, without its newline");
});

test("the environment is the few variables the command needs, not the app's", () => {
  assert.deepEqual(minimalEnv({}), { PATH: "/usr/bin:/bin" });
  assert.deepEqual(minimalEnv({ HOME: "", USER: undefined, PATH: "/x" }), {
    PATH: "/usr/bin:/bin",
  });
  assert.equal("SECRET_TOKEN" in minimalEnv(ENV), false);
  assert.equal("DYLD_INSERT_LIBRARIES" in minimalEnv(ENV), false);
});

test("the password comes back across several chunks, and every chunk the runner held is zeroed", async () => {
  const { spawn, spawned } = fakeSpawn();
  const run = createSecurityRunner(spawn, ENV)(new AbortController().signal);
  const password = randomPassword();
  const full = Buffer.concat([password, Buffer.from("\n")]);
  const chunks = [
    Buffer.from(full.subarray(0, 5)),
    Buffer.from(full.subarray(5, 11)),
    Buffer.from(full.subarray(11)),
  ];
  const pending = run("/usr/bin/security", ["x"], { encoding: "buffer" });
  for (const chunk of chunks) spawned[0].stdout.emit("data", chunk);
  spawned[0].emit("close", 0, null);
  const { stdout } = await pending;
  assert.ok(stdout.equals(full), "all of it, in order");
  for (const chunk of chunks) assert.ok(zero(chunk), "a chunk is zeroed once it is copied");
  stdout.fill(0);
});

test("a non-zero exit rejects with its code and nothing the command printed", async () => {
  const { spawn, spawned } = fakeSpawn();
  const run = createSecurityRunner(spawn, ENV)(new AbortController().signal);
  const password = randomPassword();
  const printed = Buffer.from(password);
  const pending = run("/usr/bin/security", [], { encoding: "buffer" });
  spawned[0].stdout.emit("data", printed);
  spawned[0].emit("close", 51, null);
  const error = await pending.catch((caught) => caught);
  assert.equal(error.code, 51);
  assert.equal(JSON.stringify(Object.entries(error)).includes(password.toString()), false);
  assert.equal(String(error.message + error.stack).includes(password.toString()), false);
  assert.ok(zero(printed), "what it printed before it failed is zeroed");
  // Through readChromePassword the rejection becomes a keychain error with the exit code, and only that.
  const second = fakeSpawn();
  const reading = readChromePassword(
    createSecurityRunner(second.spawn, ENV)(new AbortController().signal),
  );
  second.spawned[0].stdout.emit("data", Buffer.from(password));
  second.spawned[0].emit("close", 44, null);
  const refused = await reading.catch((caught) => caught);
  assert.ok(refused instanceof ChromeCookiesError);
  assert.equal(refused.code, "keychain");
  assert.equal(refused.exitCode, 44);
  assert.equal(String(refused.message + refused.stack).includes(password.toString()), false);
});

test("a child that cannot start, errors, or ends on a signal rejects with no exit code", async () => {
  // spawn throws
  const throwing = createSecurityRunner(() => {
    throw new Error("SENTINEL_SPAWN_MESSAGE");
  }, ENV)(new AbortController().signal);
  const first = await throwing("/usr/bin/security", [], { encoding: "buffer" }).catch(
    (caught) => caught,
  );
  assert.ok(first instanceof Error, "it rejected");
  assert.equal(first.code, undefined);
  assert.equal(first.message.includes("SENTINEL"), false);
  // the `error` event (ENOENT, EACCES)
  const { spawn, spawned } = fakeSpawn();
  const run = createSecurityRunner(spawn, ENV)(new AbortController().signal);
  const printed = Buffer.from(randomPassword());
  const second = run("/usr/bin/security", [], { encoding: "buffer" });
  spawned[0].stdout.emit("data", printed);
  spawned[0].emit("error", Object.assign(new Error("SENTINEL_SPAWN_ERROR"), { code: "ENOENT" }));
  const failed = await second.catch((caught) => caught);
  assert.ok(failed instanceof Error, "it rejected");
  assert.equal(failed.code, undefined, "a string errno is not an exit code");
  assert.equal(failed.message.includes("SENTINEL"), false);
  assert.ok(zero(printed));
  // `close` after `error` settles nothing twice
  spawned[0].emit("close", 0, null);
  // killed by a signal: no code
  const third = fakeSpawn();
  const runThird = createSecurityRunner(third.spawn, ENV)(new AbortController().signal);
  const ended = runThird("/usr/bin/security", [], { encoding: "buffer" });
  third.spawned[0].emit("close", null, "SIGKILL");
  const signalled = await ended.catch((caught) => caught);
  assert.ok(signalled instanceof Error, "an exit by a signal is a failure");
  assert.equal(signalled.code, undefined);
  // and through readChromePassword each is a keychain error without an exit code
  for (const how of ["error", "signal"]) {
    const f = fakeSpawn();
    const reading = readChromePassword(
      createSecurityRunner(f.spawn, ENV)(new AbortController().signal),
    );
    if (how === "error") f.spawned[0].emit("error", new Error("x"));
    else f.spawned[0].emit("close", null, "SIGTERM");
    const refused = await reading.catch((caught) => caught);
    assert.equal(refused.code, "keychain", how);
    assert.equal(refused.exitCode, undefined, how);
  }
});

test("output past the limit kills the child, zeroes what is held and rejects", async () => {
  const { spawn, spawned } = fakeSpawn();
  const run = createSecurityRunner(spawn, ENV)(new AbortController().signal);
  const first = Buffer.alloc(KEYCHAIN_MAX_BYTES, 0x41);
  const second = Buffer.alloc(1, 0x42);
  const later = Buffer.alloc(8, 0x43);
  const pending = run("/usr/bin/security", [], { encoding: "buffer" });
  spawned[0].stdout.emit("data", first);
  assert.deepEqual(spawned[0].kills, [], "exactly the limit is allowed");
  spawned[0].stdout.emit("data", second);
  assert.deepEqual(spawned[0].kills, ["SIGTERM"]);
  const error = await pending.catch((caught) => caught);
  assert.ok(error instanceof Error, "it rejected");
  assert.equal(error.code, undefined);
  assert.ok(zero(first) && zero(second), "what was held is zeroed");
  // Output that still arrives before the child is gone is zeroed on the spot, and closing settles nothing again.
  spawned[0].stdout.emit("data", later);
  assert.ok(zero(later));
  spawned[0].emit("close", 0, null);
});

test("aborting the signal kills the child, zeroes what it printed and rejects at once", async () => {
  const { spawn, spawned } = fakeSpawn();
  const controller = new AbortController();
  const reading = readChromePassword(createSecurityRunner(spawn, ENV)(controller.signal));
  const printed = Buffer.from(randomPassword());
  spawned[0].stdout.emit("data", printed);
  controller.abort();
  assert.deepEqual(spawned[0].kills, ["SIGTERM"]);
  const error = await reading.catch((caught) => caught);
  assert.ok(error instanceof ChromeCookiesError);
  assert.equal(
    controller.signal.aborted,
    true,
    "the service tells a cancel by the signal, not by the error",
  );
  assert.ok(zero(printed));
  // The child's own close, and anything it printed since, change nothing.
  const late = Buffer.from(randomPassword());
  spawned[0].stdout.emit("data", late);
  spawned[0].emit("close", null, "SIGTERM");
  assert.ok(zero(late));
  // Aborting after the command finished kills nothing.
  const done = fakeSpawn();
  const other = new AbortController();
  const password = randomPassword();
  const finished = readChromePassword(createSecurityRunner(done.spawn, ENV)(other.signal));
  done.spawned[0].stdout.emit("data", Buffer.concat([password, Buffer.from("\n")]));
  done.spawned[0].emit("close", 0, null);
  await finished;
  other.abort();
  assert.deepEqual(done.spawned[0].kills, []);
});

test("a signal that is already aborted starts nothing", async () => {
  const { spawn, spawned } = fakeSpawn();
  const controller = new AbortController();
  controller.abort();
  const error = await readChromePassword(createSecurityRunner(spawn, ENV)(controller.signal)).catch(
    (caught) => caught,
  );
  assert.ok(error instanceof ChromeCookiesError);
  assert.deepEqual(spawned, [], "no child was made");
});

test("nothing is written to the console, and no listener is left on the signal", async () => {
  const logged = [];
  const methods = ["log", "info", "warn", "error", "debug"];
  const originals = methods.map((name) => console[name]);
  for (const name of methods) console[name] = (...args) => logged.push(args);
  try {
    const { spawn, spawned } = fakeSpawn();
    const controller = new AbortController();
    const reading = readChromePassword(createSecurityRunner(spawn, ENV)(controller.signal));
    spawned[0].stdout.emit("data", Buffer.from(randomPassword()));
    spawned[0].emit("close", 1, null);
    await reading.catch(() => {});
    const again = fakeSpawn();
    const other = new AbortController();
    const second = readChromePassword(createSecurityRunner(again.spawn, ENV)(other.signal));
    again.spawned[0].emit("error", new Error("SENTINEL"));
    await second.catch(() => {});
    other.abort();
    assert.deepEqual(again.spawned[0].kills, [], "a finished run is not killed by a later abort");
  } finally {
    methods.forEach((name, index) => (console[name] = originals[index]));
  }
  assert.deepEqual(logged, []);
});
