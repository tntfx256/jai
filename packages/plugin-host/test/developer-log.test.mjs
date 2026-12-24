import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { DeveloperLog, readLines } from "../src/developer-log.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { RpcPeer } from "../src/rpc.ts";

const bootstrap = fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url));

test("whole lines are passed on, a long one is cut, and the last one needs no line end", async () => {
  const stream = new PassThrough();
  const lines = [];
  readLines(stream, (line) => lines.push(line));
  stream.write("one\r\ntw");
  stream.write("o\n\n");
  for (let index = 0; index < 50; index++) stream.write("x".repeat(1000));
  stream.end("\nlast é");
  await new Promise((resolve) => stream.once("close", resolve));
  assert.deepEqual(lines, ["one", "two", `${"x".repeat(4000)}…`, "last é"]);
});

test("a log keeps the last 500 lines of each plugin and forgets what it is told to", () => {
  let now = 0;
  const log = new DeveloperLog(() => ++now);
  for (let index = 1; index <= 501; index++) log.add("a", `line ${index}`);
  log.add("b", "other");
  assert.equal(log.read("a").length, 500);
  assert.deepEqual(log.read("a")[0], { at: 2, text: "line 2" });
  log.keep(new Set(["b"]));
  assert.deepEqual(log.read("a"), []);
  assert.equal(log.read("b").length, 1);
  // A program the plugin started can still print after the plugin is gone.
  log.add("a", "late");
  assert.deepEqual(log.read("a"), []);
  log.clear("b");
  assert.deepEqual(log.read("b"), []);
});

const method = (args, result, run) => `{ args: ${args}, result: ${result}, run: ${run} }`;
async function plugin(t, source, use = async () => {}) {
  const cwd = await mkdtemp(join(tmpdir(), "jai-developer-log-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entry = join(cwd, "entry.mjs");
  await writeFile(entry, source);
  const identity = { session: "developer-log", generation: 1 };
  const lines = [];
  const launched = nodeLauncher(bootstrap).launch({
    entry,
    cwd,
    identity,
    environment: { HOME: cwd, TMPDIR: cwd },
    output: (line) => lines.push(line),
  });
  const any = { args: () => true, result: () => true };
  const peer = new RpcPeer({
    transport: launched.transport,
    identity,
    outbound: new Map(
      [
        "runtime.ready",
        "test.fail",
        "test.args",
        "test.result",
        "test.none",
        "test.quiet",
        "test.wait",
      ].map((name) => [name, any]),
    ),
    inbound: new Map(),
    onProtocolFault: () => {},
  });
  try {
    await use(peer);
  } finally {
    // The pipes close after the process does.
    const settled = async (pattern) => {
      for (let tries = 0; tries < 200 && !pattern.test(lines.join("\n")); tries++)
        await new Promise((resolve) => setTimeout(resolve, 25));
    };
    await settled(/END|failed|must|could not|refused/);
    peer.close();
    await launched.stop();
  }
  return lines.join("\n");
}

test("a plugin's own load errors reach its developer, and the host still sees only that it stopped", async (t) => {
  const notReady = (peer) => assert.rejects(peer.call("runtime.ready", null));
  const missing = await plugin(t, `import "./missing.mjs";`, notReady);
  assert.match(missing, /The plugin could not be loaded: .*missing\.mjs/);
  const thrown = await plugin(
    t,
    `export function activate() { console.log("printed first"); throw new Error("no config"); }`,
    notReady,
  );
  assert.match(thrown, /printed first/);
  assert.match(thrown, /activate\(\) failed: Error: no config\n\s+at (Module\.)?activate/);
  const shape = await plugin(t, `export const activate = () => ({ version: 2 });`, notReady);
  assert.match(shape, /activate\(\) must return \{ version: 1, methods, hostMethods \}/);
  const none = await plugin(t, `export const start = 1;`, notReady);
  assert.match(none, /must export activate\(\)/);
  const deadline = await plugin(
    t,
    `export const activate = () => ({ version: 1, hostMethods: [], methods: {
      "test.fail": { args: () => true, result: () => true, timeoutMs: 0, run: () => null } } });`,
    notReady,
  );
  assert.match(deadline, /timeoutMs/);
  const full = await plugin(
    t,
    `export function activate() { process.stderr.write("x".repeat(1_000_000) + "\\n"); throw new Error("after much text"); }`,
    notReady,
  );
  assert.match(full, /activate\(\) failed: Error: after much text/);
});

test("a method's error and a refused value are printed; the wire carries only a fixed code, and a stopped call is not an error", async (t) => {
  const yes = "() => true";
  const text = await plugin(
    t,
    `export const activate = () => ({ version: 1, hostMethods: [], methods: {
      "test.fail": ${method(yes, yes, `() => { throw new Error("secret detail"); }`)},
      "test.args": ${method("() => false", yes, "() => null")},
      "test.result": ${method(yes, "() => false", "() => null")},
      "test.none": ${method(yes, yes, "() => {}")},
      "test.quiet": ${method(yes, yes, `(_, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => resolve()))`)},
      "test.wait": ${method(yes, yes, `(_, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => { reject(new Error("was stopped")); setTimeout(() => console.error("END"), 50); }))`)},
    } });`,
    async (peer) => {
      await peer.call("runtime.ready", null);
      const code = (expected) => (error) => {
        assert.equal(error.code, expected);
        assert.doesNotMatch(String(error.stack), /secret detail/);
        return true;
      };
      await assert.rejects(peer.call("test.fail", null), code("INTERNAL_ERROR"));
      await assert.rejects(peer.call("test.args", null), code("INVALID_ARGUMENT"));
      await assert.rejects(peer.call("test.result", null), code("INVALID_ARGUMENT"));
      await assert.rejects(peer.call("test.none", null));
      for (const name of ["test.quiet", "test.wait"]) {
        const stop = new AbortController();
        const waiting = peer.call(name, null, { signal: stop.signal });
        setTimeout(() => stop.abort(), 50);
        await assert.rejects(waiting);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    },
  );
  assert.match(text, /test\.fail failed: Error: secret detail/);
  assert.match(text, /test\.args: args\(\) refused what JAI sent/);
  assert.match(text, /test\.result: result\(\) refused what run\(\) returned/);
  assert.match(text, /test\.none: run\(\) returned undefined/);
  assert.match(text, /END/);
  assert.doesNotMatch(text, /was stopped|test\.quiet/);
});
