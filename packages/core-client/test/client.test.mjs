import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "../src/index.ts";
function transport() {
  let receive, disconnect;
  const sent = [];
  return {
    sent,
    deliver: (message) => receive(message),
    drop: () => disconnect(),
    send(request) {
      sent.push(request);
      if (request.method === "core.hello")
        receive({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            version: { major: 1, minor: 0 },
            instanceId: "fixture",
            capabilities: ["send", "getChat"],
          },
        });
    },
    onMessage(handler) {
      receive = handler;
      return () => {};
    },
    onClose(handler) {
      disconnect = handler;
      return () => {};
    },
    async close() {},
  };
}
test("a dropped in-flight mutation rejects once and is never replayed", async () => {
  const pipe = transport();
  const client = await connect(pipe);
  const pending = client.send("chat", "Hello");
  pipe.drop();
  await assert.rejects(pending, { code: "OUTCOME_UNKNOWN" });
  assert.equal(pipe.sent.filter((request) => request.method === "send").length, 1);
  await assert.rejects(client.send("chat", "Hello"), { code: "OUTCOME_UNKNOWN" });
});
test("unsupported methods do not reach the host, and out-of-order events force recovery", async () => {
  const pipe = transport();
  const client = await connect(pipe);
  await assert.rejects(client.stopReply("chat", "reply"), { code: "CAPABILITY_UNAVAILABLE" });
  const errors = [];
  client.onDisconnect((error) => errors.push(error.code));
  pipe.deliver({
    jsonrpc: "2.0",
    method: "core.change",
    params: { instanceId: "fixture", sequence: 2, event: { chatId: "chat", type: "delta" } },
  });
  assert.deepEqual(errors, ["RESYNC_REQUIRED"]);
  assert.equal(pipe.sent.length, 1);
});

test("direct paged read merges a delta arriving before the final page", async () => {
  const pipe = transport();
  const client = await connect(pipe);
  const pending = client.getChat("chat");
  pipe.deliver({
    jsonrpc: "2.0",
    id: pipe.sent.at(-1).id,
    result: { paged: true, chatId: "chat" },
  });
  await Promise.resolve();
  await Promise.resolve();
  const read = pipe.sent.at(-1);
  assert.equal(read.method, "core.getChatPage");
  pipe.deliver({
    jsonrpc: "2.0",
    method: "core.change",
    params: {
      instanceId: "fixture",
      sequence: 1,
      event: { chatId: "chat", type: "delta", messageId: "reply", offset: 1, delta: "B" },
    },
  });
  pipe.deliver({
    jsonrpc: "2.0",
    id: read.id,
    result: {
      headerFragment: JSON.stringify({ id: "chat" }),
      revision: "1",
      metadataFragment: JSON.stringify({ id: "reply" }),
      entries: [{ messageId: "reply", offset: 0, text: "A", done: true }],
      next: null,
    },
  });
  assert.equal((await pending).messages[0].content, "AB");
  await client.close();
});

test("a sequence gap makes in-flight mutations unknown", async () => {
  const pipe = transport();
  const client = await connect(pipe);
  const pending = client.send("chat", "Hello");
  const disconnected = [];
  client.onDisconnect((error) => disconnected.push(error.code));
  pipe.deliver({
    jsonrpc: "2.0",
    method: "core.change",
    params: { instanceId: "fixture", sequence: 2, event: { chatId: "chat", type: "delta" } },
  });
  await assert.rejects(pending, { code: "OUTCOME_UNKNOWN" });
  assert.deepEqual(disconnected, ["RESYNC_REQUIRED"]);
  assert.equal(pipe.sent.filter((request) => request.method === "send").length, 1);
});

test("paged values restart after the revision changes", async () => {
  const pipe = transport();
  const client = await connect(pipe);
  pipe.deliver({
    jsonrpc: "2.0",
    method: "core.change",
    params: {
      instanceId: "fixture",
      sequence: 1,
      event: { chatId: null, type: "folders", invalidated: true },
    },
  });
  await Promise.resolve();
  const read = pipe.sent.at(-1);
  assert.equal(read.method, "layout");
  pipe.deliver({ jsonrpc: "2.0", id: read.id, result: { pagedValue: true, method: "layout" } });
  await Promise.resolve();
  let page = pipe.sent.at(-1);
  assert.equal(page.method, "core.getValuePage");
  pipe.deliver({
    jsonrpc: "2.0",
    id: page.id,
    result: { fragment: '{"folders":', next: { revision: "a", offset: 11 } },
  });
  await Promise.resolve();
  page = pipe.sent.at(-1);
  pipe.deliver({
    jsonrpc: "2.0",
    id: page.id,
    error: { code: -32000, message: "changed", data: { code: "RESYNC_REQUIRED" } },
  });
  await Promise.resolve();
  page = pipe.sent.at(-1);
  assert.equal(page.params[1], null);
  const received = [];
  client.onChange((event) => received.push(event));
  pipe.deliver({
    jsonrpc: "2.0",
    id: page.id,
    result: { fragment: '{"folders":[],"items":{}}', next: null },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(received[0].layout, { folders: [], items: {} });
  await client.close();
});

test("client rejects missing, malformed and unsupported hello minors", async () => {
  for (const version of [
    { major: 1 },
    { major: 1, minor: -1 },
    { major: 1, minor: 0.5 },
    { major: 1, minor: 1 },
  ]) {
    let receive;
    const pipe = {
      send(request) {
        receive({
          jsonrpc: "2.0",
          id: request.id,
          result: { version, instanceId: "fixture", capabilities: [] },
        });
      },
      onMessage(handler) {
        receive = handler;
        return () => {};
      },
      onClose() {
        return () => {};
      },
      async close() {},
    };
    await assert.rejects(connect(pipe), { code: "VERSION_UNSUPPORTED" });
  }
});

test("started, queued and completed events remain ordered during a paged refresh", async () => {
  const pipe = transport();
  const client = await connect(pipe);
  const seen = [];
  client.onChange((event) => seen.push(event));
  const transition = (type, sequence, state) =>
    pipe.deliver({
      jsonrpc: "2.0",
      method: "core.change",
      params: {
        instanceId: "fixture",
        sequence,
        event: { chatId: "chat", type, invalidated: true, transition: state },
      },
    });
  transition("started", 1, {
    draftCleared: true,
    chatStatus: "running",
    reply: { id: "reply", status: "streaming" },
    decisionId: null,
    queuedCount: 0,
  });
  const firstPage = pipe.sent.at(-1);
  assert.equal(firstPage.method, "core.getChatPage");
  transition("queued", 2, {
    draftCleared: true,
    chatStatus: "running",
    reply: { id: "reply", status: "streaming" },
    decisionId: null,
    queuedCount: 1,
  });
  transition("completed", 3, {
    draftCleared: true,
    chatStatus: "idle",
    reply: { id: "reply", status: "complete" },
    decisionId: null,
    queuedCount: 1,
  });
  assert.deepEqual(
    seen.map((event) => event.type),
    ["started", "queued", "completed"],
  );
  pipe.deliver({
    jsonrpc: "2.0",
    id: firstPage.id,
    result: { revision: "old", headerFragment: '{"id":"chat"}', entries: [], next: null },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const secondPage = pipe.sent.at(-1);
  assert.notEqual(secondPage.id, firstPage.id);
  pipe.deliver({
    jsonrpc: "2.0",
    id: secondPage.id,
    result: { revision: "new", headerFragment: '{"id":"chat"}', entries: [], next: null },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    seen.map((event) => event.type),
    ["started", "queued", "completed", "snapshot"],
  );
  assert.equal(seen[2].transition.reply.status, "complete");
  await client.close();
});

test("repeated valid invalidations during a paged refresh restart without disconnecting", async () => {
  const pipe = transport();
  const client = await connect(pipe);
  const disconnected = [];
  const snapshots = [];
  client.onDisconnect((error) => disconnected.push(error.code));
  client.onChange((event) => {
    if (event.type === "snapshot") snapshots.push(event);
  });
  let seq = 0;
  const invalidate = (type) =>
    pipe.deliver({
      jsonrpc: "2.0",
      method: "core.change",
      params: {
        instanceId: "fixture",
        sequence: ++seq,
        event: { chatId: "chat", type, invalidated: true },
      },
    });
  invalidate("draft");
  // Interrupt five consecutive in-flight page reads with legitimate mutations (exceeding the old limit of 4).
  for (let i = 0; i < 5; i++) {
    const page = pipe.sent.at(-1);
    assert.equal(page.method, "core.getChatPage");
    invalidate(i % 2 === 0 ? "started" : "completed");
    pipe.deliver({
      jsonrpc: "2.0",
      id: page.id,
      result: { revision: `r${i}`, headerFragment: '{"id":"chat"}', entries: [], next: null },
    });
    await new Promise((resolve) => setImmediate(resolve));
  }
  const finalPage = pipe.sent.at(-1);
  assert.equal(finalPage.method, "core.getChatPage");
  pipe.deliver({
    jsonrpc: "2.0",
    id: finalPage.id,
    result: { revision: "final", headerFragment: '{"id":"chat"}', entries: [], next: null },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(disconnected, []);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].chat.id, "chat");
  await client.close();
});
