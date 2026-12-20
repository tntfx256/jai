import test, { after } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";
const { MarketplaceSetup, MarketplaceReviewDialog, useMarketplace, SettingsDialog } = await load(
  "Marketplace",
  "useMarketplace",
  "SettingsDialog",
);
await stopEsbuild();
after(() => dom.close());
const h = React.createElement,
  doc = dom.document;
const button = (name, within = doc) =>
  [...within.querySelectorAll("button")].find((item) => item.textContent.trim() === name);
const press = async (name, within = doc) => {
  const target = button(name, within);
  assert.ok(Boolean(target), `button ${name}`);
  await dom.click(target);
  await dom.settle();
};
const popup = (title) =>
  [...doc.querySelectorAll('[data-slot="dialog-content"]')].find(
    (item) => item.querySelector('[data-slot="dialog-title"]')?.textContent === title,
  );
const entry = (id, kind = "plugin") => ({
  id,
  kind,
  publisher: "JAI",
  version: "1.0.0",
  sha256: (
    { "jai/openrouter": "a", "jai/context": "b", "jai/web": "c", "jai/starter": "d" }[id] ?? "e"
  ).repeat(64),
  size: 4000,
});
const manifest = (id) => ({
  id,
  version: "1.0.0",
  apiVersion: "^1.0.0",
  label: { "jai/openrouter": "OpenRouter", "jai/context": "Context", "jai/web": "Web" }[id],
  line: "Fixture manifest",
  publisher: "JAI",
  kinds: [id === "jai/openrouter" ? "provider" : id === "jai/context" ? "context" : "tool"],
  choices: id === "jai/context" ? [{ kind: "context", tag: "context@1" }] : [],
  routes: [],
  operations: [{ id: "native.test", effect: "read", default: "ask", overrides: {} }],
  hosts: ["fixture.example"],
  programs: [],
  settings: id === "jai/web" ? [{ id: "tavily", type: "secret", packSettable: false }] : [],
  things: [],
  accountPrefix: null,
  where: "mac",
  entry: "io.tntfx.jai/entry.mjs",
  assets: [],
  migrations: [],
});
function fixture({ initial = [], deepLink = null, connected = false } = {}) {
  let lineages = initial.map((id) => ({
      lineage: `lineage-${id}`,
      id,
      status: "ready",
      desired: "on",
      owners: [],
      manifest: manifest(id),
      version: "1.0.0",
      source: "marketplace",
      metadataStale: false,
      hash: entry(id).sha256,
    })),
    pending = null,
    sequence = 0;
  let contextReady = initial.includes("jai/context"),
    modelReady = connected;
  const calls = [],
    catalog = [
      entry("jai/openrouter"),
      entry("jai/context"),
      entry("jai/web"),
      entry("jai/starter", "pack"),
    ];
  const api = {
    readiness: async () => ({
      modelsConnected: modelReady,
      contextReady,
      requiredReady: modelReady && contextReady,
      settingsRevision: "settings-1",
    }),
    list: async () => ({ revision: "installed-1", lineages, packs: [] }),
    refresh: async () => ({ catalog, indexError: null, updates: [] }),
    prepare: async (selected) => {
      calls.push(["prepare", selected]);
      const exact = catalog.find((item) => item.id === selected.id);
      assert.equal(exact.sha256, selected.sha256);
      const token = `token-${++sequence}`;
      pending = { token, id: selected.id, kind: "install" };
      return {
        token,
        expiresAt: Date.now() + 300000,
        plugins: [
          {
            lineage: `lineage-${selected.id}`,
            id: selected.id,
            previous: null,
            current: manifest(selected.id),
            hash: selected.sha256,
            desired: "on",
            source: "marketplace",
            owners: [],
          },
        ],
        changes: [],
        packs: [],
      };
    },
    approve: async (token) => {
      calls.push(["approve", token]);
      assert.equal(token, pending.token);
      if (pending.kind === "install") {
        const id = pending.id;
        lineages = [
          ...lineages,
          {
            lineage: `lineage-${id}`,
            id,
            status: "ready",
            desired: "on",
            owners: [],
            manifest: manifest(id),
            version: "1.0.0",
            source: "marketplace",
            metadataStale: false,
            hash: entry(id).sha256,
          },
        ];
        if (id === "jai/context") contextReady = true;
      }
      pending = null;
    },
    cancel: async (token) => {
      calls.push(["cancel", token]);
      pending = null;
    },
    local: async (request) => {
      calls.push(["local", request]);
      return null;
    },
    lifecycle: async (request) => {
      calls.push(["lifecycle", request]);
      const plugin = lineages.find((item) => item.lineage === request.target);
      pending = { token: `token-${++sequence}`, kind: request.kind };
      return {
        token: pending.token,
        expiresAt: Date.now() + 300000,
        plugins: [{ ...plugin, previous: plugin.manifest, current: null }],
        changes: [],
        packs: [],
      };
    },
    intent: async () => {
      const next = deepLink;
      deepLink = null;
      return next;
    },
    intentClosed: async (id) => {
      calls.push(["intentClosed", id]);
      return true;
    },
    modelSetting: async ({ lineage, setting }) => {
      calls.push(["model", lineage, setting.kind, setting.key]);
      if (setting.kind === "connection") return { mode: "key" };
      if (setting.kind === "status")
        return [{ id: "openrouter", status: modelReady ? "connected" : "signed-out" }];
      if (setting.kind === "listAccounts") return [];
      if (setting.kind === "saveKey") modelReady = true;
    },
    toolSetting: async (request) => {
      calls.push(["secret", request]);
    },
    choice: async (request) => {
      calls.push(["choice", request]);
      contextReady = true;
    },
  };
  return { api, calls };
}
function Harness({ api, settings = false }) {
  const market = useMarketplace(api);
  const legacy = { providerStatus: async () => [], permissions: {} };
  return market.enabled
    ? h(
        React.Fragment,
        null,
        settings
          ? h(SettingsDialog, {
              open: true,
              onClose() {},
              api: legacy,
              marketplace: market,
              initialSection: "plugins",
              preview: true,
            })
          : h(MarketplaceSetup, { market }),
        h(MarketplaceReviewDialog, { market }),
      )
    : h("span", null, "Preview");
}

test("first launch reviews exact catalogue pin, cancels safely, connects provider and installs required Context", async (t) => {
  const f = fixture(),
    view = await dom.mount(h(Harness, { api: f.api }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.ok(doc.body.textContent.includes("Connect a provider"));
  assert.equal(button("Start Chatting").disabled, true);
  await press("Install");
  assert.equal(f.calls.filter((call) => call[0] === "approve").length, 0);
  assert.ok(popup("Install OpenRouter").textContent.includes("Runs with your access"));
  assert.ok(popup("Install OpenRouter").textContent.includes("fixture.example"));
  await press("Cancel", popup("Install OpenRouter"));
  assert.deepEqual(f.calls.at(-1), ["cancel", "token-1"]);
  await press("Install");
  await press("Install", popup("Install OpenRouter"));
  assert.deepEqual(
    f.calls.find((call) => call[0] === "approve"),
    ["approve", "token-2"],
  );
  await press("Connect");
  const field = doc.querySelector('input[aria-label="OpenRouter API key"]');
  assert.ok(Boolean(field));
  assert.equal(field.type, "password");
  await dom.type(field, "synthetic-key");
  await press("Connect", popup("Connect OpenRouter"));
  assert.ok(
    f.calls.some(
      (call) => call[0] === "model" && call[2] === "saveKey" && call[3] === "synthetic-key",
    ),
  );
  await press("Close", popup("Manage OpenRouter"));
  assert.ok(doc.body.textContent.includes("Install Context"));
  assert.equal(button("Start Chatting").disabled, true);
  await press("Install");
  await press("Install", popup("Install Context"));
  assert.equal(button("Start Chatting").disabled, false);
  await press("Start Chatting");
  assert.equal(Boolean(popup("Marketplace")), false);
});

test("deep link asks for review before preparing and acknowledges a cancelled sheet", async (t) => {
  const f = fixture({
      initial: ["jai/openrouter", "jai/context"],
      connected: true,
      deepLink: { requestId: "intent-fixture", kind: "plugin", id: "jai/web" },
    }),
    view = await dom.mount(h(Harness, { api: f.api }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.ok(doc.body.textContent.includes("Opened from Marketplace"));
  assert.equal(
    f.calls.some((call) => call[0] === "prepare"),
    false,
  );
  await press("Review");
  assert.ok(popup("Install Web").textContent.includes("Opened from Marketplace"));
  await press("Cancel", popup("Install Web"));
  assert.ok(f.calls.some((call) => call[0] === "intentClosed" && call[1] === "intent-fixture"));
  assert.equal(
    f.calls.some((call) => call[0] === "approve"),
    false,
  );
});

test("installed Settings exposes protected tool secret and explicit lifecycle review", async (t) => {
  const f = fixture({ initial: ["jai/web", "jai/openrouter", "jai/context"], connected: true }),
    view = await dom.mount(h(Harness, { api: f.api, settings: true }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.ok(doc.body.textContent.includes("Installed plugins"));
  await press("Manage");
  const field = doc.querySelector('input[aria-label="tavily key"]');
  assert.ok(Boolean(field));
  assert.equal(field.value, "");
  await dom.type(field, "fixture-tavily");
  await press("Save Key", popup("Web"));
  assert.equal(field.value, "");
  assert.ok(f.calls.some((call) => call[0] === "secret" && call[1].value === "fixture-tavily"));
  await press("Turn Off", popup("Web"));
  assert.equal(
    f.calls.some((call) => call[0] === "approve"),
    false,
  );
  assert.ok(Boolean(popup("Turn off plugin")));
  await press("Cancel", popup("Turn off plugin"));
});

test("Import Plugin selects verified offline files, while Advanced explicitly offers Local import", async (t) => {
  const f = fixture();
  const view = await dom.mount(h(Harness, { api: f.api }));
  t.after(() => view.unmount());
  await dom.settle();
  await press("Import Plugin…");
  assert.deepEqual(
    f.calls.find((call) => call[0] === "local"),
    ["local", { mode: "offline", linked: false }],
  );
  await press("Advanced");
  await press("Import Local Plugin…");
  assert.deepEqual(f.calls.filter((call) => call[0] === "local").at(-1), [
    "local",
    { mode: "archive", linked: false },
  ]);
  assert.equal(
    f.calls.some((call) => call[0] === "approve"),
    false,
  );
});
