import { test } from "node:test";
import assert from "node:assert/strict";
import { protectIpc } from "../src/trusted-ipc.ts";

test("every registered invoke and message checks the exact renderer and top frame", async () => {
  const handles = new Map(),
    messages = new Map();
  const ipc = {
    handle: (key, fn) => handles.set(key, fn),
    on: (key, fn) => messages.set(key, fn),
    removeHandler: (key) => handles.delete(key),
  };
  const url = "file:///app/renderer.html";
  const frame = { url };
  const contents = { mainFrame: frame, isDestroyed: () => false };
  let calls = 0;
  const safe = protectIpc(ipc, () => contents, url);
  safe.handle("jai:write", () => ++calls);
  safe.on("jai:send", () => {
    calls++;
  });
  for (const event of [
    { sender: {}, senderFrame: frame },
    { sender: contents, senderFrame: { url } },
    { sender: contents, senderFrame: null },
  ]) {
    assert.throws(() => handles.get("jai:write")(event), /Not allowed/);
    messages.get("jai:send")(event);
  }
  assert.equal(calls, 0);
  frame.url = "file:///tmp/other.html";
  assert.throws(
    () => handles.get("jai:write")({ sender: contents, senderFrame: frame }),
    /Not allowed/,
  );
  frame.url = url;
  assert.equal(handles.get("jai:write")({ sender: contents, senderFrame: frame }), 1);
  messages.get("jai:send")({ sender: contents, senderFrame: frame });
  assert.equal(calls, 2);
});
