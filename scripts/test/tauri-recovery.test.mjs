import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Window } from "happy-dom";

const root = resolve(import.meta.dirname, "../..");
const require = createRequire(resolve(root, "apps/desktop/package.json"));
const { build } = require("esbuild");
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("independent UI fences reload, blocks actions during read and stops after a stream gap", async () => {
  const example = resolve(root, "examples/alternate-ui-tauri/src");
  const [{ outputFiles }, html] = await Promise.all([
    build({
      entryPoints: [resolve(example, "app.js")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      nodePaths: [resolve(root, "apps/desktop/node_modules")],
    }),
    readFile(resolve(example, "index.html"), "utf8"),
  ]);
  const window = new Window({ url: "https://test.local" });
  Object.assign(globalThis, {
    window,
    document: window.document,
    localStorage: window.localStorage,
  });
  try {
    document.write(html.replace(/<script[^>]*><\/script>/g, ""));
    const calls = [];
    const listeners = {};
    const chat = {
      id: "chat-a",
      title: "Saved chat",
      messages: [],
      queuedMessages: [],
      decision: null,
    };
    let releaseList, releaseSend;
    let firstList = new Promise((resolve) => {
      releaseList = resolve;
    });
    const pendingSend = new Promise((resolve) => {
      releaseSend = resolve;
    });
    let listed = false;
    let sequence = 10;
    window.__TAURI__ = {
      event: {
        async listen(name, callback) {
          listeners[name] = callback;
        },
      },
      core: {
        async invoke(command) {
          calls.push(command);
          switch (command) {
            case "core_hello":
              return {
                version: { major: 1, minor: 0 },
                instanceId: "instance",
                capabilities: ["createChat", "send"],
                sequence,
              };
            case "core_routes":
              return [];
            case "core_list_chats": {
              if (!listed) {
                listed = true;
                return firstList;
              }
              return [chat];
            }
            case "core_get_chat":
              return structuredClone(chat);
            case "core_send":
              return pendingSend;
            default:
              throw new Error(`Unexpected invocation ${command}`);
          }
        },
      },
    };
    const appUrl = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`;
    const startup = import(appUrl);
    for (let i = 0; !listed && i < 100; i++) await tick();
    assert.ok(listed);
    assert.equal(document.getElementById("create").disabled, true);
    document.getElementById("create").dispatchEvent(new window.Event("click"));
    assert.ok(!calls.includes("core_create_chat"));
    releaseList([chat]);
    await startup;
    await tick();
    assert.equal(document.getElementById("title").textContent, "Saved chat");
    assert.equal(document.getElementById("send").disabled, false);
    assert.equal(calls.filter((call) => call === "core_get_chat").length, 1);
    const submit = () =>
      document
        .getElementById("composer")
        .dispatchEvent(new window.Event("submit", { cancelable: true }));
    document.getElementById("message").value = "one user action";
    submit();
    assert.equal(calls.filter((call) => call === "core_send").length, 1);
    listeners["core-change"]({
      payload: {
        instanceId: "instance",
        sequence: 12,
        event: { type: "completed", chatId: "chat-a" },
      },
    });
    await tick();
    assert.ok(!calls.includes("core_disconnect"));
    assert.match(document.getElementById("status").textContent, /OUTCOME_UNKNOWN/);
    assert.match(document.getElementById("connection").textContent, /Reload UI/);
    assert.equal(document.getElementById("send").disabled, true);
    assert.equal(document.getElementById("create").disabled, true);
    document.getElementById("message").value = "do not retry";
    submit();
    document.getElementById("create").dispatchEvent(new window.Event("click"));
    assert.match(document.getElementById("status").textContent, /OUTCOME_UNKNOWN/);
    releaseSend({}); // Even a late success from IPC must not override the unknown outcome.
    await tick();
    assert.equal(calls.filter((call) => call === "core_send").length, 1);
    assert.ok(!calls.includes("core_create_chat"));
    assert.match(document.getElementById("status").textContent, /OUTCOME_UNKNOWN/);

    // Simulate a reload of the document on the same still-running host.
    document.open();
    document.write(html.replace(/<script[^>]*><\/script>/g, ""));
    document.close();
    listed = false;
    sequence = 12;
    chat.title = "Saved after reload";
    firstList = new Promise((resolve) => {
      releaseList = resolve;
    });
    const reload = import(`${appUrl}#reload`);
    for (let i = 0; !listed && i < 100; i++) await tick();
    assert.ok(listed);
    assert.equal(document.getElementById("create").disabled, true);
    assert.equal(document.getElementById("send").disabled, true);
    document.getElementById("create").dispatchEvent(new window.Event("click"));
    assert.ok(!calls.includes("core_create_chat"));
    releaseList([chat]);
    await reload;
    await tick();
    assert.equal(document.getElementById("title").textContent, "Saved after reload");
    assert.equal(document.getElementById("send").disabled, false);
    assert.equal(calls.filter((call) => call === "core_hello").length, 2);
    assert.equal(calls.filter((call) => call === "core_get_chat").length, 2);
    assert.equal(calls.filter((call) => call === "core_send").length, 1);
    assert.ok(!calls.includes("core_disconnect"));
    listeners["core-disconnected"]({});
    await tick();
    assert.equal(document.getElementById("send").disabled, true);
    assert.match(document.getElementById("connection").textContent, /Restart this application/);
  } finally {
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.localStorage;
    window.happyDOM.abort();
  }
});

test("startup fence recovers from a mid-fence deleted chat, clears stale status, and handles empty list", async () => {
  const example = resolve(root, "examples/alternate-ui-tauri/src");
  const [{ outputFiles }, html] = await Promise.all([
    build({
      entryPoints: [resolve(example, "app.js")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      nodePaths: [resolve(root, "apps/desktop/node_modules")],
    }),
    readFile(resolve(example, "index.html"), "utf8"),
  ]);
  const window = new Window({ url: "https://test.local" });
  Object.assign(globalThis, {
    window,
    document: window.document,
    localStorage: window.localStorage,
  });
  try {
    document.write(html.replace(/<script[^>]*><\/script>/g, ""));
    let listCalls = 0;
    const chatA = { id: "chat-a", title: "Gone", messages: [], queuedMessages: [], decision: null };
    const chatB = { id: "chat-b", title: "Kept", messages: [], queuedMessages: [], decision: null };
    window.__TAURI__ = {
      event: { async listen() {} },
      core: {
        async invoke(command, args) {
          switch (command) {
            case "core_hello":
              return {
                version: { major: 1, minor: 0 },
                instanceId: "instance",
                capabilities: ["createChat", "send"],
                sequence: 1,
              };
            case "core_routes":
              return [];
            case "core_list_chats":
              return ++listCalls === 1 ? [chatA, chatB] : [chatB];
            case "core_get_chat":
              if (args.chatId === "chat-a") throw new Error("Chat not found.");
              return structuredClone(chatB);
            default:
              throw new Error(`Unexpected invocation ${command}`);
          }
        },
      },
    };
    const appUrl = `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`;
    await import(`${appUrl}#deleted-recovery`);
    await tick();
    assert.equal(document.getElementById("title").textContent, "Kept");
    assert.equal(document.getElementById("status").textContent, "");
    assert.equal(document.getElementById("send").disabled, false);

    // Empty list startup should also settle cleanly without calling core_get_chat.
    document.open();
    document.write(html.replace(/<script[^>]*><\/script>/g, ""));
    document.close();
    let getChatCalled = false;
    window.__TAURI__.core.invoke = async (command) => {
      switch (command) {
        case "core_hello":
          return {
            version: { major: 1, minor: 0 },
            instanceId: "instance",
            capabilities: ["createChat", "send"],
            sequence: 2,
          };
        case "core_routes":
          return [];
        case "core_list_chats":
          return [];
        case "core_get_chat":
          getChatCalled = true;
          throw new Error("Should not call core_get_chat on empty list");
        default:
          throw new Error(`Unexpected invocation ${command}`);
      }
    };
    await import(`${appUrl}#empty-list`);
    await tick();
    assert.equal(getChatCalled, false);
    assert.equal(document.getElementById("create").disabled, false);
    assert.equal(document.getElementById("send").disabled, true);
  } finally {
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.localStorage;
    window.happyDOM.abort();
  }
});
