import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createOrderedClient,
  createOrderedHost,
  sessionError,
} from "@jai/chat-state/ordered-session";

function fixture() {
  let drop = false;
  let write;
  let writes = 0;
  let state = [];
  const host = createOrderedHost("fixture-instance", (event) => {
    if (!drop) client.receive(structuredClone(event));
  });
  const client = createOrderedClient({
    async open(version) {
      try {
        return { ok: true, value: host.open(version, ["write", "read"]) };
      } catch (error) {
        return sessionError(error);
      }
    },
    invoke(sessionId, method) {
      return host.dispatch(sessionId, () => {
        if (method === "read") return state;
        writes++;
        return new Promise((resolve) => {
          write = resolve;
        });
      });
    },
    async readSnapshot(sessionId) {
      const snapshot = host.snapshot(sessionId, () => {
        state = [...state, "fenced"];
        host.publish("fenced");
        return [...state];
      });
      host.publish("after");
      return { ok: true, value: snapshot };
    },
  });
  return {
    host,
    client,
    drop: (next) => {
      drop = next;
    },
    writes: () => writes,
    finish: () => write?.("done"),
  };
}

test("negotiates methods, captures a synchronous snapshot cursor, and consumes only newer events", async () => {
  const { host, client } = fixture();
  assert.throws(() => host.open({ major: 2, minor: 0 }, []), { code: "VERSION_UNSUPPORTED" });
  const seen = [];
  client.onChange((event) => seen.push(event));
  await client.recover([], (state) => seen.push(...state));
  assert.deepEqual(seen, ["fenced", "after"]);
  await assert.rejects(client.call("arbitrary", []), { code: "CAPABILITY_UNAVAILABLE" });
  assert.equal((await host.dispatch("forged", () => assert.fail("unauthorized call"))).ok, false);
});

test("missing event interrupts an admitted write, resnapshots, and never retries the write", async () => {
  const { host, client, drop, writes, finish } = fixture();
  const seen = [];
  let gaps = 0;
  client.onChange((event) => seen.push(event));
  client.onRecovery(() => gaps++);
  await client.recover([], () => {});
  const pending = client.call("write", []);
  const rejected = assert.rejects(pending, { code: "OUTCOME_UNKNOWN" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes(), 1);
  drop(true);
  host.publish("missing");
  drop(false);
  host.publish("gap");
  await rejected;
  assert.equal(gaps, 1);
  await assert.rejects(client.call("write", []), { code: "RESYNC_REQUIRED" });
  await client.recover([], (state) => seen.push(...state));
  finish();
  assert.deepEqual(seen, ["after", "fenced", "fenced", "after"]);
  assert.equal(writes(), 1);
});

test("permanent host loss rejects every admitted request and requires a new connection", async () => {
  const { client } = fixture();
  await client.recover([], () => {});
  const pending = client.call("write", []);
  const rejected = assert.rejects(pending, { code: "OUTCOME_UNKNOWN" });
  await new Promise((resolve) => setImmediate(resolve));
  client.lost();
  await rejected;
  await assert.rejects(
    client.recover([], () => {}),
    { code: "RESYNC_REQUIRED" },
  );
});

test("a failed snapshot requires another successful fence before calls resume", async () => {
  const host = createOrderedHost("fixture-instance", () => {});
  let fail = true;
  const client = createOrderedClient({
    async open(version) {
      return { ok: true, value: host.open(version, ["read"]) };
    },
    invoke(sessionId) {
      return host.dispatch(sessionId, () => "ready");
    },
    async readSnapshot(sessionId) {
      if (fail) return sessionError(new Error("Snapshot unavailable"));
      return { ok: true, value: host.snapshot(sessionId, () => "state") };
    },
  });
  await assert.rejects(
    client.recover([], () => {}),
    /Snapshot unavailable/,
  );
  await assert.rejects(client.call("read", []), { code: "RESYNC_REQUIRED" });
  fail = false;
  await client.recover([], (value) => assert.equal(value, "state"));
  assert.equal(await client.call("read", []), "ready");
});

import { join } from "node:path";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

test(
  "real sandboxed Electron preload negotiates and recovers a missing host event; another window is denied",
  { skip: skipReason, timeout: 90000 },
  async () => {
    const { result } = await runElectron({
      main: join(root, "test/fixtures/ordered-session-main.cjs"),
      bundles: {
        "preload.cjs": "src/preload.cts",
        "trusted.cjs": "src/trusted-ipc.ts",
        "ordered.cjs": "../../packages/chat-state/src/ordered-session.ts",
      },
    });
    assert.equal(result.before, "before");
    assert.match(result.unknown, /Connection lost/);
    assert.equal(result.gaps, 1);
    assert.equal(result.after, "after");
    assert.deepEqual(result.events, []);
    assert.match(result.denied, /Not allowed/);
  },
);
