// The page-to-Worker bridge, with `structuredClone` between the two ends as the browser has it, and the device's parts over a fake native.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createBridgeClient, serveBridge } from "../../src/host/relay.ts";
import { describeSystem, deviceParts, nativeSecrets } from "../../src/host/device.ts";
import { makeHost, route, scripted } from "./helpers.mjs";

async function wired(extra = {}) {
  const made = await makeHost(extra);
  const toPage = [];
  const toWorker = [];
  let server;
  let dropChanges = false;
  const client = createBridgeClient((message) => {
    const copy = structuredClone(message);
    toWorker.push(copy);
    queueMicrotask(() => server.receive(copy));
  });
  server = serveBridge(
    made.bridge,
    (message) => {
      const copy = structuredClone(message);
      toPage.push(copy);
      if (dropChanges && copy.type === "bridgeChange") return;
      queueMicrotask(() => client.receive(copy));
    },
    made.host.snapshot,
  );
  made.host.onChange(server.change);
  return {
    ...made,
    client,
    toPage,
    toWorker,
    dropChanges: (value) => {
      dropChanges = value;
    },
  };
}

test("calls go by path, answer with their value, and a refusal comes back as an error with its words", async () => {
  const { host, client } = await wired();
  assert.deepEqual(await client.bridge.listChatSummaries(), []);
  const chat = await client.bridge.createChat();
  assert.equal((await client.bridge.getChat(chat.id)).id, chat.id);
  await assert.rejects(client.bridge.getChat(""), /Invalid chatId/);
  await host.close();
});

test("only the bridge's own methods are reached: no prototype, no engine, no planner.open or planner.write", async () => {
  const { host, client, toPage } = await wired();
  for (const name of [
    "constructor",
    "__proto__",
    "engine",
    "toString",
    "planner.open",
    "planner.write",
    "planner.constructor",
    "close",
    "eraseSecrets",
  ])
    await assert.rejects(
      new Promise((resolve, reject) => {
        const parts = name.split(".");
        let target = client.bridge;
        for (const part of parts) target = target[part];
        Promise.resolve(target()).then(resolve, reject);
      }),
      /does not support|No such method/,
      name,
    );
  assert.ok(toPage.every((m) => m.type === "bridgeResult"));
  await host.close();
});

test("bytes survive the clone, a value that cannot be sent fails the call and not the page, and changes are pushed", async () => {
  const { host, client } = await wired({ extraProviders: [scripted(async () => "hi").entry] });
  const told = [];
  client.onChange((change) => told.push(change.kind));
  const chat = await client.bridge.createChat();
  await assert.rejects(
    client.bridge.saveDraft(chat.id, () => {}),
    /could not be cloned|DataCloneError/,
  );
  const png = new Uint8Array([137, 80, 78, 71]);
  await assert.rejects(
    client.bridge.addAttachmentBytes(chat.id, { filename: "a.png", bytes: png }),
    (error) => {
      // The bytes arrived as bytes (a refusal that is about the picture, not about a lost type).
      assert.doesNotMatch(error.message, /Uint8Array or ArrayBuffer/);
      return true;
    },
  );
  await client.bridge.send(chat.id, "hello", route.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(told.includes("chat"));
  await host.close();
});

test("the device's parts: secrets go through the plugin's three calls, the sheet opens and closes, and the system is told short", async () => {
  const calls = [];
  const store = new Map();
  const native = {
    on() {},
    async call(method, args = {}) {
      calls.push(method);
      if (method === "secretGet") return { value: store.get(args.name) };
      if (method === "secretSet") store.set(args.name, args.value);
      if (method === "secretDelete") store.delete(args.name);
      return {};
    },
  };
  const secrets = nativeSecrets(native);
  assert.equal(await secrets.get("a"), null);
  await secrets.set("a", "é 你");
  assert.equal(await secrets.get("a"), "é 你");
  await secrets.delete("a");
  assert.equal(await secrets.get("a"), null);
  const parts = deviceParts(native, { system: "iOS 27.2", language: "tr-TR" });
  await parts.openExternal("https://example.test/");
  await parts.closeExternal();
  assert.deepEqual(calls.slice(-2), ["openBrowser", "closeBrowser"]);
  assert.deepEqual(parts.systemFacts(), { os: "iOS 27.2", locale: "tr-TR" });
  assert.ok("missing" in parts.googleClient() && "missing" in parts.microsoftClient());
  assert.equal(
    describeSystem("Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15"),
    "iOS 27.2",
  );
  assert.equal(describeSystem("Mozilla/5.0 (Linux; Android 16; Pixel 9) Chrome/140"), "Android 16");
  assert.equal(describeSystem("Mozilla/5.0 (X11; Linux x86_64)"), undefined);
});

test("a result that cannot be cloned is an error the page hears of, and awaiting the bridge itself does not wait for ever", async () => {
  const { host, client, bridge } = await wired();
  bridge.listChatSummaries = async () => [() => {}];
  await assert.rejects(client.bridge.listChatSummaries(), /could not be cloned|DataCloneError/);
  assert.equal(await Promise.resolve(client.bridge), client.bridge);
  await host.close();
});

test("a real Core Worker relay refreshes a missing change and rejects admitted work on Worker loss", async () => {
  const { host, client, bridge, dropChanges } = await wired();
  const chat = await client.bridge.createChat();
  let state;
  await client.recover([chat.id], (snapshot) => {
    state = snapshot;
  });
  assert.equal(state.chats[0].id, chat.id);
  let didGap = false;
  client.onRecovery(() => {
    didGap = true;
  });
  dropChanges(true);
  await client.bridge.renameChat(chat.id, "missed");
  dropChanges(false);
  await assert.rejects(client.bridge.renameChat(chat.id, "present"), { code: "OUTCOME_UNKNOWN" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(didGap, true);
  await client.recover([chat.id], (snapshot) => {
    state = snapshot;
  });
  assert.equal(state.chats[0].title, "present");
  bridge.saveDraft = () => new Promise(() => {});
  const pending = client.bridge.saveDraft(chat.id, "unknown");
  const rejected = assert.rejects(pending, { code: "OUTCOME_UNKNOWN" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  client.lost();
  await rejected;
  await host.close();
});

test("unreviewed host properties cannot extend the Worker allowlist", async () => {
  const made = await makeHost();
  let called = false;
  made.bridge.unreviewed = () => {
    called = true;
  };
  made.bridge.planner.unreviewed = () => {
    called = true;
  };
  let server;
  const client = createBridgeClient((message) =>
    queueMicrotask(() => server.receive(structuredClone(message))),
  );
  server = serveBridge(
    made.bridge,
    (message) => queueMicrotask(() => client.receive(structuredClone(message))),
    made.host.snapshot,
  );
  await assert.rejects(client.bridge.unreviewed(), /does not support|No such method/);
  await assert.rejects(client.bridge.planner.unreviewed(), /does not support|No such method/);
  assert.equal(called, false);
  await made.host.close();
});
