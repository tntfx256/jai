import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { nodeLauncher, pluginEnvironment } from "../src/node-launcher.ts";
import { RpcPeer } from "../src/rpc.ts";

test("node plugin process uses the same stream and reverse call protocol, with an allowlisted environment", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "jai-plugin-host-"));
  const identity = { session: "fixture-process", generation: 1 };
  const fixture = fileURLToPath(new URL("./fixture-process.mjs", import.meta.url));
  const launched = nodeLauncher(fixture).launch({
    entry: fixture,
    cwd,
    identity,
    environment: {
      HOME: cwd,
      TMPDIR: cwd,
      PATH: "/usr/bin:/bin",
      JAI_TEST_SECRET: "canary",
      NODE_OPTIONS: "--invalid",
    },
  });
  const method = {
    args: (v) => typeof v === "string",
    result: (v) => typeof v === "string",
    event: (v) => typeof v === "string",
  };
  const peer = new RpcPeer({
    transport: launched.transport,
    identity,
    outbound: new Map([["model.send", method]]),
    inbound: new Map([
      [
        "host.read",
        {
          ...method,
          run: (value, { handle }) => {
            assert.equal(handle, "fixture-handle");
            return `read:${value}`;
          },
        },
      ],
    ]),
    onProtocolFault: () => assert.fail("protocol fault"),
  });
  try {
    const events = [];
    assert.equal(
      await peer.call("model.send", "query", {
        onEvent: (value) => {
          events.push(value);
        },
      }),
      "complete",
    );
    assert.deepEqual(events, ["read:query"]);
    assert.throws(() => pluginEnvironment({ PATH: ".:/bin" }));
  } finally {
    peer.close();
    await launched.stop();
    await launched.exited;
    await rm(cwd, { recursive: true, force: true });
  }
});

test("the real bootstrap imports a plugin entry and binds its reverse capability to the initiating invocation", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "jai-plugin-bootstrap-"));
  const identity = { session: "bootstrap-fixture", generation: 2 };
  const entry = fileURLToPath(new URL("./installed-plugin.mjs", import.meta.url));
  const bootstrap = fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url));
  const launched = nodeLauncher(bootstrap).launch({
    entry,
    cwd,
    identity,
    environment: { HOME: cwd, TMPDIR: cwd },
  });
  const text = (value) => typeof value === "string";
  const method = { args: text, result: text, event: text };
  const peer = new RpcPeer({
    transport: launched.transport,
    identity,
    outbound: new Map([
      ["runtime.ready", { args: (v) => v === null, result: (v) => v === true }],
      ["model.send", method],
    ]),
    inbound: new Map([
      [
        "host.read",
        {
          ...method,
          run: (value, { handle }) => {
            assert.equal(handle, "exact-invocation");
            return `read:${value}`;
          },
        },
      ],
    ]),
    onProtocolFault: () => assert.fail("protocol fault"),
  });
  try {
    assert.equal(await peer.call("runtime.ready", null), true);
    const events = [];
    assert.equal(
      await peer.call("model.send", "query", {
        handle: "exact-invocation",
        onEvent: (value) => events.push(value),
      }),
      "complete",
    );
    assert.deepEqual(events, ["read:query"]);
  } finally {
    peer.close();
    await launched.stop();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("a Node plugin with active timers exits when its parent disconnects", async (t) => {
  const { fork } = await import("node:child_process");
  const { writeFile, access } = await import("node:fs/promises");
  const { once } = await import("node:events");
  const { setTimeout: wait } = await import("node:timers/promises");
  const cwd = await mkdtemp(join(tmpdir(), "jai-plugin-parent-loss-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entry = join(cwd, "plugin.mjs");
  await writeFile(
    entry,
    'import {writeFileSync} from "node:fs";writeFileSync("ready","1");setInterval(()=>{},1000);export function activate(){return {version:1,hostMethods:[],methods:{}}}',
  );
  const child = fork(
    fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url)),
    [JSON.stringify({ entry, identity: { session: "fixture", generation: 1 } })],
    {
      cwd,
      env: { HOME: cwd, TMPDIR: cwd, PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  );
  const exited = once(child, "exit");
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  const until = Date.now() + 3000;
  for (;;) {
    try {
      await access(join(cwd, "ready"));
      break;
    } catch {
      if (Date.now() > until) assert.fail("plugin never loaded");
      await wait(10);
    }
  }
  child.disconnect();
  const [code, signal] = await Promise.race([
    exited,
    wait(1000, undefined, { ref: false }).then(() =>
      assert.fail("plugin survived parent disconnect"),
    ),
  ]);
  assert.equal(code, 0);
  assert.equal(signal, null);
});
