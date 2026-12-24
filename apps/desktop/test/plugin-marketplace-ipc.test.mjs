import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { InstallIntents } from "../src/plugin-install-intents.ts";
import { choicesInUse, registerMarketplaceIpc } from "../src/plugin-marketplace-ipc.ts";
import { protectIpc } from "../src/trusted-ipc.ts";

test("trusted marketplace IPC binds native selections and cold intents to the real renderer", async () => {
  const documentUrl = "file:///fixture/renderer.html";
  const frame = { url: documentUrl };
  const contents = { mainFrame: frame, isDestroyed: () => false };
  const handlers = new Map();
  const ipc = protectIpc(
    {
      handle: (channel, fn) => handlers.set(channel, fn),
      removeHandler: (channel) => handlers.delete(channel),
      on() {},
    },
    () => contents,
    documentUrl,
  );
  let ready = false,
    session = "renderer-1";
  const intent = new InstallIntents();
  intent.offer("jai://install/jai/context");
  const calls = [];
  const token = randomUUID();
  const marketplace = {
    listInstalled: () => ({ lineages: [] }),
    refresh: async () => ({ catalog: [] }),
    catalogReady: () => ready,
    known: (kind, id) => kind === "plugin" && id === "jai/context",
    prepareCatalog: (sender, input) => calls.push({ sender, input }),
    prepareLocalSelection: (sender, selected, linked) => {
      calls.push({ sender, selected, linked });
      return { token };
    },
    approve: (sender, value) => calls.push({ sender, value }),
    readDeveloperLog: (...input) => calls.push(input),
  };
  let selected = async () => "/native/dialog-approved.jaiplugin";
  const dispose = registerMarketplaceIpc({
    ipc,
    marketplace,
    intents: intent,
    sessionFor: () => session,
    pickLocal: () => selected(),
  });
  const event = { sender: contents, senderFrame: frame };
  const invoke = (name, input) => handlers.get(`jai:marketplace-${name}`)(event, input);
  assert.throws(
    () => handlers.get("jai:marketplace-list")({ sender: {}, senderFrame: frame }),
    /Not allowed/,
  );
  assert.equal(invoke("intent"), null); // offline catalogue keeps the cold intent pending
  ready = true;
  const pending = invoke("intent");
  assert.equal(pending.id, "jai/context");
  session = "renderer-2";
  assert.deepEqual(invoke("intent"), pending);
  assert.equal(invoke("intent-closed", pending.requestId), true);
  assert.throws(
    () =>
      invoke("prepare", {
        kind: "plugin",
        id: "../context",
        version: "1.0.0",
        sha256: "a".repeat(64),
      }),
    /Invalid catalogue identity/,
  );
  const review = await invoke("local", {
    mode: "archive",
    linked: false,
    path: "/renderer-supplied",
  });
  assert.equal(review.token, token);
  assert.deepEqual(calls.at(-1), {
    sender: "renderer-2",
    selected: "/native/dialog-approved.jaiplugin",
    linked: false,
  });
  let finish;
  selected = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const stale = invoke("local", { mode: "archive", linked: false });
  session = "renderer-3";
  finish("/native/late.jaiplugin");
  await assert.rejects(stale, /session changed/);
  assert.equal(calls.at(-1).selected, "/native/dialog-approved.jaiplugin");
  session = "renderer-2";
  invoke("approve", token);
  assert.deepEqual(calls.at(-1), { sender: "renderer-2", value: token });
  invoke("developer-log", { lineage: token, clear: false });
  assert.deepEqual(calls.at(-1), [token, false]);
  for (const wrong of [undefined, { lineage: "../x", clear: false }, { lineage: token }])
    assert.throws(() => invoke("developer-log", wrong), /Invalid developer log request/);
  dispose();
  assert.equal(handlers.size, 0);
});

test("a provider connection that fails answers with a fixed code, never the provider's words", async (t) => {
  t.mock.method(console, "warn", () => {});
  const handlers = new Map();
  let thrown;
  registerMarketplaceIpc({
    ipc: { handle: (channel, fn) => handlers.set(channel, fn), removeHandler() {} },
    marketplace: {},
    intents: new InstallIntents(),
    sessionFor: () => "renderer",
    pickLocal: async () => null,
    modelSetting: async () => {
      throw thrown;
    },
  });
  const save = () =>
    handlers.get("jai:marketplace-model-setting")(
      {},
      { lineage: randomUUID(), setting: { kind: "saveKey", key: "synthetic-key" } },
    );
  thrown = Object.assign(new Error("synthetic-key was refused"), { code: "KEY_REJECTED" });
  assert.deepEqual(await save(), { failed: "KEY_REJECTED" });
  thrown = Object.assign(new Error("down"), { transient: true });
  assert.deepEqual(await save(), { failed: "TEMPORARY" });
  thrown = Object.assign(new Error("something else"), { code: "UNKNOWN" });
  await assert.rejects(save(), /something else/);
});

test("a plugin is in use only for the choices saved for it", () => {
  assert.deepEqual(
    choicesInUse({
      "choice:memory": "l1:learned@4",
      "choice:tool:mac-bash@2": "l2:mac-bash@2",
      // Turned off or removed: the choice is cleared.
      "choice:skills": null,
      "plugin:l1:setting": "l1:value",
    }),
    [
      { kind: "memory", lineage: "l1" },
      { kind: "tool", lineage: "l2" },
    ],
  );
  assert.deepEqual(choicesInUse({}), []);
});
