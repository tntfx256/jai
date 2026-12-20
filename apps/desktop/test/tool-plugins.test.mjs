// Settings > Plugins' tool rows in the main process (tool-plugins.ts): the view and the four calls, over a real engine, registry and
// tool key store in a scratch folder. safeStorage and the old Keychain reader are fakes.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "../../../packages/engine/test/fixtures/engine.mjs";
import { createMacTools } from "../../../packages/core/src/mac-tools.ts";
import { createToolKeyStore } from "../src/router-key-store.ts";
import { installToolPlugins } from "../src/tool-plugins.ts";

const safeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (text) => Buffer.from(`protected:${text}`),
  decryptStringAsync: async (data) => ({
    result: data.toString().replace(/^protected:/, ""),
    shouldReEncrypt: false,
  }),
};
const fake = (id) => ({ id, version: "1", execute: async () => ({ content: id }) });
/** A made-up second web provider with its own key, as a launch profile would add one. */
const example = {
  family: "web",
  id: "example",
  version: "1",
  label: "Example search",
  line: "Searches with Example",
  settings: [{ id: "example", kind: "secret", label: "Example key" }],
  create: () => ({ web_search: fake("example-search"), web_fetch: fake("example-fetch") }),
};

async function setup(t, saved) {
  const dir = await mkdtemp(join(tmpdir(), "jai-tool-plugins-"));
  const read = [];
  const secrets = new Set();
  const keys = createToolKeyStore(
    {
      userDataPath: dir,
      safeStorage,
      readLegacy: async (id) => {
        read.push(id);
        return null;
      },
    },
    secrets,
  );
  if (saved) {
    await mkdir(join(dir, "tool-keys"), { recursive: true });
    await writeFile(join(dir, "tool-keys", "tavily.json"), saved);
  }
  const tools = createMacTools({
    workspaceRoot: dir,
    plugins: [example],
    getSecret: (id) => keys.getKey(id),
  });
  for (const { providers } of tools.families())
    for (const { settings } of providers) for (const { id } of settings) secrets.add(id);
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [{ id: "one", provider: "test", account: "a", model: "model" }],
    toolRegistry: tools,
    transport: { run: async () => "ok" },
  });
  const handlers = new Map();
  installToolPlugins({ handle: (name, listener) => handlers.set(name, listener) }, engine, keys);
  t.after(async () => {
    engine.close();
    await tools.shutdown();
    await rm(dir, { recursive: true, force: true });
  });
  const invoke = async (name, ...args) => handlers.get(name)({}, ...args);
  const web = async () => (await invoke("jai:tool-plugins")).find((f) => f.family === "web");
  return { dir, read, invoke, web };
}

test("a Tavily key saved by the build before is still read", async (t) => {
  const saved = JSON.stringify({
    encrypted: Buffer.from("protected:old-key").toString("base64"),
  });
  const { web, read } = await setup(t, saved);
  const family = await web();
  assert.deepEqual(family.choices[0].settings, [
    { id: "tavily", kind: "secret", label: "Tavily key", state: "set" },
  ]);
  assert.equal(family.choices[1].settings[0].state, "missing");
  assert.equal(family.value, "tavily@1");
  // The old JAI's Keychain is asked for no secret but Tavily's, and not for that once it has a file.
  assert.deepEqual(read, []);
});

test("the four calls choose a provider and keep only declared secrets, never showing a value", async (t) => {
  const { dir, read, invoke, web } = await setup(t);
  await invoke("jai:tool-secret-save", "example", "  example-value  ");
  await invoke("jai:tool-plugin-choose", "web", "example@1");
  const family = await web();
  assert.deepEqual(
    [family.name, family.value, family.defaultKey, family.choices.map((c) => c.label)],
    ["Web", "example@1", "tavily@1", ["Tavily", "Example search"]],
  );
  assert.equal(family.choices[1].settings[0].state, "set");
  assert.doesNotMatch(JSON.stringify(await invoke("jai:tool-plugins")), /example-value/);
  assert.match(await readFile(join(dir, "tool-keys", "example.json"), "utf8"), /encrypted/);
  // Choosing another provider keeps the key: a switch is not a removal.
  await invoke("jai:tool-plugin-choose", "web", "tavily@1");
  assert.equal((await web()).choices[1].settings[0].state, "set");
  await invoke("jai:tool-secret-remove", "example");
  assert.equal((await web()).choices[1].settings[0].state, "missing");
  for (const id of ["openrouter", "../tavily", "unknown"]) {
    await assert.rejects(invoke("jai:tool-secret-save", id, "value"), /Unknown/);
    await assert.rejects(invoke("jai:tool-secret-remove", id), /Unknown/);
  }
  await assert.rejects(invoke("jai:tool-plugin-choose", "web", "other@1"), /Unknown tool plugin/);
  assert.ok(read.every((id) => id === "tavily"));
});
