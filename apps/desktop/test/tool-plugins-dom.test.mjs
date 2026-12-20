// Settings > Plugins, the tool rows, from the dialog down: the real dialog over the main process's handlers (tool-plugins.ts), a
// real engine, registry and tool key store in a scratch folder, and real background jobs. The second providers are made up; the
// model, safeStorage and the old Keychain reader are fakes.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

const { FixtureChatEngine } = await import("../../../packages/engine/test/fixtures/engine.mjs");
const { createMacTools } = await import("../../../packages/core/src/mac-tools.ts");
const { createToolKeyStore } = await import("../src/router-key-store.ts");
const { installToolPlugins } = await import("../src/tool-plugins.ts");
const { SettingsDialog } = await load("SettingsDialog");
await stopEsbuild();
after(() => dom.close());
const h = React.createElement;
const { settle, run } = dom;
const doc = dom.document;

const fake = (id) => ({ id, version: "1", execute: async () => ({ content: id }) });
const web = {
  family: "web",
  id: "example",
  version: "1",
  label: "Example search",
  line: "Searches with Example search",
  settings: [{ id: "example", kind: "secret", label: "Example key" }],
  create: () => ({ web_search: fake("example-search"), web_fetch: fake("example-fetch") }),
};
const shell = {
  family: "bash",
  id: "example-shell",
  version: "1",
  label: "Example shell",
  line: "Runs commands with Example shell",
  create: () => ({ bash: fake("example-shell") }),
};

const row = (family) => doc.querySelector(`[data-plugin="${family}"]`);
const select = (family) => row(family).querySelector("select");
const options = (family) => [...select(family).options].map((o) => o.textContent);
const button = (scope, label) =>
  [...scope.querySelectorAll("button")].find((b) => b.textContent.trim() === label);
const dialog = () => doc.querySelector('[role="alertdialog"]');
const setValue = (el, proto, value, type) =>
  run(() => {
    Object.getOwnPropertyDescriptor(proto.prototype, "value").set.call(el, value);
    el.dispatchEvent(new dom.win.Event(type, { bubbles: true }));
  });
const choose = (family, value) =>
  setValue(select(family), dom.win.HTMLSelectElement, value, "change");

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "jai-tool-plugins-dom-"));
  const secrets = new Set();
  const keys = createToolKeyStore(
    {
      userDataPath: dir,
      safeStorage: {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (text) => Buffer.from(`protected:${text}`),
        decryptStringAsync: async (data) => ({
          result: data.toString().replace(/^protected:/, ""),
          shouldReEncrypt: false,
        }),
      },
      readLegacy: async () => null,
    },
    secrets,
  );
  const tools = createMacTools({
    workspaceRoot: dir,
    wakeOnEnd: true,
    keepRunning: true,
    plugins: [web, shell],
    getSecret: (id) => keys.getKey(id),
  });
  for (const { providers } of tools.families())
    for (const { settings } of providers) for (const { id } of settings) secrets.add(id);
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [{ id: "one", provider: "test", account: "a", model: "model" }],
    toolRegistry: tools,
    transport: {
      async run(request) {
        if (request.purpose) return "{}";
        const started = request.messages.some((m) => m.content.includes("start a job"));
        if (started)
          await request.tools.call({
            name: "bash",
            id: "start",
            arguments: { action: "start", command: "sleep 30" },
          });
        return "ok";
      },
    },
  });
  const handlers = new Map();
  installToolPlugins({ handle: (name, listener) => handlers.set(name, listener) }, engine, keys);
  // What preload.cts exposes, without Electron between.
  const invoke = async (name, ...args) => structuredClone(await handlers.get(name)({}, ...args));
  const api = {
    providerStatus: async () => [],
    getSettings: async () => ({}),
    routes: async () => [],
    instructionsStatus: async () => ({ ...engine.instructionsStatus(), files: [], skipped: [] }),
    memoryStatus: async () => ({ value: "learned@4", defaultTag: "learned@4", available: [] }),
    skillsStatus: async () => ({ value: "workspace@2", defaultTag: "workspace@2", available: [] }),
    loggerStatus: async () => ({
      value: "file@1",
      defaultTag: "file@1",
      caps: { keepDays: 14, fileMB: 64, totalMB: 1024 },
      saved: { bytes: 0, days: 0 },
    }),
    permissions: {},
    toolPlugins: () => invoke("jai:tool-plugins"),
    chooseToolPlugin: (family, key) => invoke("jai:tool-plugin-choose", family, key),
    saveToolSecret: (id, value) => invoke("jai:tool-secret-save", id, value),
    removeToolSecret: (id) => invoke("jai:tool-secret-remove", id),
  };
  const view = await dom.mount(
    h(SettingsDialog, { open: true, onClose() {}, api, preview: true, initialSection: "plugins" }),
  );
  t.after(async () => {
    await view.unmount();
    doc.body.replaceChildren();
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  await settle(40);
  return { engine, tools };
}

test("every family has a row with a pop-up, drawn from what its providers declare", async (t) => {
  const { engine } = await setup(t);
  assert.deepEqual(
    [...doc.querySelectorAll('[aria-label="Tools"] [data-plugin]')].map((el) => el.dataset.plugin),
    ["web", "bash", "files", "images", "browser"],
  );
  assert.ok(
    ![...doc.querySelectorAll(".settings-nav button")].some((b) => b.textContent === "Tools"),
  );
  assert.deepEqual(options("web"), ["Tavily (default)", "Example search"]);
  assert.deepEqual(options("images"), ["This Mac (default)"]);
  assert.equal(select("images").disabled, false);
  assert.deepEqual(options("files"), ["Off"]);
  assert.equal(select("files").disabled, true);
  assert.match(row("web").textContent, /Searches and reads pages/);
  assert.match(row("web").textContent, /No Tavily key yet/);

  // The made-up provider: its own key takes Tavily's place, with no change to the dialog.
  await choose("web", "example@1");
  await settle(60);
  assert.equal(engine.getSettings()["tool.web"], "example@1");
  assert.equal(row("web").querySelector('[data-secret="tavily"]'), null);
  assert.match(row("web").textContent, /Searches with Example search.*No Example key yet/);
  assert.equal(dialog(), null, "nothing runs under Web, so nothing is asked");

  await run(() => button(row("web"), "Add key").click());
  await settle(10);
  const input = row("web").querySelector('input[aria-label="Example key"]');
  await setValue(input, dom.win.HTMLInputElement, "example-value", "input");
  await run(() => button(row("web"), "Save").click());
  await settle(60);
  assert.match(row("web").textContent, /Example key set/);
  assert.doesNotMatch(doc.body.innerHTML, /example-value/);
  await run(() => button(row("web"), "Remove key").click());
  await settle(60);
  assert.match(row("web").textContent, /No Example key yet/);
});

test("switching Bash with a job running asks first; Cancel keeps it, Switch stops it", async (t) => {
  const { engine } = await setup(t);
  const chat = engine.createChat();
  await engine.send(chat.id, "start a job", "one");
  const running = () => engine.listJobs(chat.id).filter((job) => job.state === "running").length;
  assert.equal(running(), 1);

  await choose("bash", "example-shell@1");
  await settle(60);
  assert.match(dialog().textContent, /Switch Bash to Example shell\?/);
  assert.match(dialog().textContent, /Switching stops 1 background job\./);
  await run(() => button(dialog(), "Cancel").click());
  await settle(60);
  assert.equal(select("bash").value, "mac-bash@2");
  assert.equal(running(), 1);

  await choose("bash", "example-shell@1");
  await settle(60);
  await run(() => button(dialog(), "Switch").click());
  await settle(60);
  assert.equal(engine.getSettings()["tool.bash"], "example-shell@1");
  assert.equal(select("bash").value, "example-shell@1");
  for (let i = 0; running() && i < 300; i++) await settle(10);
  assert.equal(running(), 0);
});
