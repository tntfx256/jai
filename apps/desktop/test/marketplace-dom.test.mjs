import test, { after } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";
import { declarationChanges } from "../src/plugin-marketplace.ts";
const { SetupPage, MarketplaceReviewDialog, useMarketplace, PluginsDialog } = await load(
  "SetupPage",
  "Marketplace",
  "useMarketplace",
  "PluginsDialog",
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
  official: false,
  version: "1.0.0",
  sha256: (
    { "jai/openrouter": "a", "jai/context": "b", "jai/web": "c", "jai/starter-pack": "d" }[id] ??
    "e"
  ).repeat(64),
  size: 4000,
});
const manifest = (id) => ({
  id,
  version: "1.0.0",
  apiVersion: "^1.0.0",
  label: {
    "jai/openrouter": "OpenRouter",
    "jai/chatgpt": "ChatGPT",
    "jai/context": "Context",
    "jai/web": "Web",
    "jai/memory": "Memory",
    "jai/skills": "Skills",
  }[id],
  line: "Fixture manifest",
  publisher: "JAI",
  kinds: [
    {
      "jai/openrouter": "provider",
      "jai/chatgpt": "provider",
      "jai/context": "context",
      "jai/memory": "memory",
      "jai/skills": "skills",
    }[id] ?? "tool",
  ],
  choices:
    {
      "jai/context": [{ kind: "context", tag: "context@1" }],
      "jai/memory": [
        { kind: "memory", tag: "learned@1" },
        { kind: "memory", tag: "learned@4" },
      ],
      "jai/skills": [{ kind: "skills", tag: "workspace@2" }],
    }[id] ?? [],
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
const installedDetails = {
  official: false,
  ownerLabels: [],
  reapprovalRequired: false,
  linkedChanged: false,
  failure: null,
  withdrawalReason: null,
};
const reviewDetails = {
  official: false,
  previousOwners: [],
  ownerLabels: [],
  previousHash: null,
  previousSource: null,
  approvalReset: false,
  firstPublisher: false,
  declarationChanges: [],
  previousArtifact: null,
  currentArtifact: null,
  rotated: false,
};
const reviewSummary = {
  changes: [],
  packs: [],
  setupChanges: [],
  warnings: [],
  personalList: false,
  deleteData: [],
  deletionTargets: [],
};
function fixture({
  initial = [],
  deepLink = null,
  connected = false,
  updates = [],
  activity = [],
  shared = false,
} = {}) {
  let lineages = initial.map((id) => ({
      ...installedDetails,
      lineage: `lineage-${id}`,
      id,
      status: "ready",
      desired: "on",
      owners: shared && id === "jai/web" ? ["user", "pack-1"] : [],
      ownerLabels:
        shared && id === "jai/web"
          ? [
              { id: "user", label: "You" },
              { id: "pack-1", label: "Starter Pack" },
            ]
          : [],
      manifest: manifest(id),
      version: "1.0.0",
      source: "marketplace",
      metadataStale: false,
      hash: entry(id).sha256,
    })),
    pending = null,
    sequence = 0,
    retained = [];
  let contextReady = initial.includes("jai/context"),
    modelReady = connected;
  let keySaved = false;
  const inUse = [];
  const calls = [],
    catalog = [
      entry("jai/openrouter"),
      entry("jai/context"),
      entry("jai/web"),
      entry("jai/starter-pack", "pack"),
    ].map((entry) => updates.find((item) => item.entry.id === entry.id)?.entry ?? entry);
  const api = {
    readiness: async () => ({
      modelsConnected: modelReady,
      contextReady,
      requiredReady: modelReady && contextReady,
      settingsRevision: "settings-1",
      inUse,
    }),
    list: async () => ({
      revision: 1,
      lineages,
      packs: [],
      updates,
      activity,
      retained,
      rollbackAvailable: false,
    }),
    refresh: async () => ({ catalog, indexError: null, updates: [] }),
    prepare: async (selected) => {
      calls.push(["prepare", selected]);
      const exact = catalog.find((item) => item.id === selected.id);
      assert.equal(exact.sha256, selected.sha256);
      const token = `token-${++sequence}`;
      pending = { token, id: selected.id, kind: "install" };
      return {
        ...reviewSummary,
        token,
        expiresAt: Date.now() + 300000,
        plugins: [
          {
            ...reviewDetails,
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
            ...installedDetails,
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
      } else if (pending.kind === "remove") {
        const plugin = lineages.find((item) => item.lineage === pending.target);
        retained = [...retained, { lineage: plugin.lineage, id: plugin.id, local: false }];
        lineages = lineages.filter((item) => item.lineage !== pending.target);
      } else if (pending.kind === "delete-data") {
        retained = retained.filter((item) => item.lineage !== pending.target);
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
      pending = { token: `token-${++sequence}`, kind: request.kind, target: request.target };
      return {
        ...reviewSummary,
        token: pending.token,
        expiresAt: Date.now() + 300000,
        warnings:
          request.kind === "delete-data" ? ["Permanently delete retained private data."] : [],
        deleteData:
          request.kind === "delete-data"
            ? [retained.find((item) => item.lineage === request.target).id]
            : [],
        deletionTargets:
          request.kind === "delete-data"
            ? retained.filter((item) => item.lineage === request.target)
            : [],
        plugins: plugin
          ? [
              {
                ...reviewDetails,
                ...plugin,
                previous: plugin.manifest,
                current: request.kind === "remove" ? null : plugin.manifest,
                previousOwners: plugin.owners,
                owners:
                  request.kind === "remove-direct"
                    ? plugin.owners.filter((owner) => owner !== "user")
                    : request.kind === "remove"
                      ? []
                      : plugin.owners,
                previousHash: plugin.hash,
                previousSource: plugin.source,
              },
            ]
          : [],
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
    settings: async () => ({ values: {}, keys: { tavily: keySaved ? "saved" : "missing" } }),
    setting: async (request) => {
      calls.push(["secret", request]);
      keySaved = request.value !== null;
    },
    choice: async (request) => {
      calls.push(["choice", request]);
      inUse.push({ kind: request.kind, lineage: request.lineage });
      contextReady ||= request.kind === "context";
    },
  };
  return { api, calls };
}
function Harness({ api, settings = false, chats, only }) {
  const market = useMarketplace(api);
  const legacy = { providerStatus: async () => [] };
  return market.enabled
    ? h(
        React.Fragment,
        null,
        settings
          ? h(PluginsDialog, {
              open: true,
              onClose() {},
              api: legacy,
              marketplace: market,
              initialTab: only && "catalog",
              only,
              preview: true,
            })
          : h(SetupPage, {
              market,
              onBrowse() {},
              onStart: () => chats?.push("new"),
            }),
        h(MarketplaceReviewDialog, { market }),
      )
    : h("span", null, "Preview");
}

const socket = (part) => doc.querySelector(`[data-socket="${part}"]`);
const filled = () =>
  [...doc.querySelectorAll("[data-socket][data-filled]")].map((item) => item.dataset.socket);

test("the guide says which of two model plugins is connected, and with which account", async (t) => {
  const f = fixture({ initial: ["jai/openrouter", "jai/chatgpt", "jai/context"], connected: true }),
    modelSetting = f.api.modelSetting;
  f.api.modelSetting = async (input) => {
    if (input.lineage !== "lineage-jai/chatgpt") return modelSetting(input);
    if (input.setting.kind === "status") return [{ id: "codex", status: "signed-out" }];
    return [];
  };
  const read = f.api.modelSetting;
  f.api.modelSetting = async (input) =>
    input.setting.kind === "listAccounts" && input.lineage === "lineage-jai/openrouter"
      ? [
          { id: "1", email: "old@example.com", connected: true },
          { id: "2", email: "used@example.com", connected: true, inUse: true },
        ]
      : read(input);
  const view = await dom.mount(h(Harness, { api: f.api }));
  t.after(() => view.unmount());
  await dom.settle();
  const [first, second] = socket("model").querySelectorAll("[data-row]");
  assert.match(first.textContent, /used@example\.com/);
  assert.match(second.textContent, /Installed\. Connect it to use it\./);
  assert.equal(button("Start").disabled, false);
});

test("See Tools shows the tools first, and everything on request", async (t) => {
  const view = await dom.mount(h(Harness, { api: fixture().api, settings: true, only: "tool" }));
  t.after(() => view.unmount());
  await dom.settle();
  const list = () => doc.querySelector('[data-slot="dialog-content"]').textContent;
  assert.match(list(), /Tavily/);
  assert.doesNotMatch(list(), /OpenRouter|Starter Pack/);
  await press("Show All");
  assert.match(list(), /OpenRouter/);
  assert.match(list(), /Starter Pack/);
  assert.equal(doc.activeElement, doc.querySelector('input[aria-label="Search Marketplace"]'));
});

for (const [status, connected, says] of [
  ["unavailable", true, /Not working right now\. Check its connection\./],
  ["connected", false, /Connected · Can’t use its models right now/],
])
  test(`a model plugin that is ${status} while models ${connected ? "are" : "are not"} there is not offered to connect`, async (t) => {
    const f = fixture({ initial: ["jai/openrouter", "jai/context"], connected }),
      modelSetting = f.api.modelSetting;
    f.api.modelSetting = async (input) =>
      input.setting.kind === "status" ? [{ id: "openrouter", status }] : modelSetting(input);
    const view = await dom.mount(h(Harness, { api: f.api }));
    t.after(() => view.unmount());
    await dom.settle();
    assert.match(socket("model").textContent, says);
    assert.doesNotMatch(socket("model").textContent, /Connect…/);
    assert.match(
      doc.querySelector("[data-setup-page]").textContent,
      connected ? /Everything it needs is in\./ : /Your model isn’t working right now\./,
    );
  });

test("Memory and Skills say what they are and are offered in the guide", async (t) => {
  const f = fixture();
  f.api.refresh = async () => ({
    catalog: [entry("jai/memory"), entry("jai/skills")],
    indexError: null,
    updates: [],
  });
  const view = await dom.mount(h(Harness, { api: f.api }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.match(socket("memory").textContent, /What to know\..*We use pnpm, not npm/);
  assert.match(socket("skills").textContent, /How to do a job\..*How we write release notes/);
  assert.match(socket("memory").textContent, /Memory.*Install/);
  assert.match(socket("skills").textContent, /Skills.*Install/);
  assert.deepEqual(filled(), []);
});

test("an installed Memory is put to use from the guide, on its newest version", async (t) => {
  const f = fixture({ initial: ["jai/memory", "jai/skills"] }),
    view = await dom.mount(h(Harness, { api: f.api }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.match(socket("memory").textContent, /Installed, not in use/);
  await press("Use Memory");
  await dom.settle();
  assert.deepEqual(
    f.calls.filter((call) => call[0] === "choice"),
    [
      [
        "choice",
        {
          lineage: "lineage-jai/memory",
          kind: "memory",
          tag: "learned@4",
          revision: "settings-1",
        },
      ],
    ],
  );
  assert.match(socket("memory").textContent, /Ready.*On/);
  assert.match(socket("skills").textContent, /Installed, not in use/);
  f.api.choice = async () => {
    throw new Error("refused");
  };
  await press("Use Skills");
  await dom.settle();
  assert.match(socket("skills").textContent, /Couldn’t turn on Skills\. Try again\./);
  assert.doesNotMatch(socket("memory").textContent, /Couldn’t/);
});

test("a plugin that is both Memory and Skills is on only for what it is used for", async (t) => {
  const f = fixture({ initial: ["jai/memory"] }),
    list = f.api.list;
  f.api.list = async () => {
    const installed = await list();
    const [plugin] = installed.lineages;
    const manifest = {
      ...plugin.manifest,
      kinds: ["memory", "skills"],
      choices: [...plugin.manifest.choices, { kind: "skills", tag: "workspace@2" }],
    };
    return { ...installed, lineages: [{ ...plugin, manifest }] };
  };
  const view = await dom.mount(h(Harness, { api: f.api }));
  t.after(() => view.unmount());
  await dom.settle();
  await press("Use Memory");
  await dom.settle();
  assert.match(socket("memory").textContent, /Ready.*On/);
  assert.match(socket("skills").textContent, /Installed, not in use.*Use Skills/);
});

test("an installed tool fills its socket", async (t) => {
  const f = fixture({ initial: ["jai/web"] }),
    view = await dom.mount(h(Harness, { api: f.api }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.deepEqual(filled(), ["tools"]);
  assert.match(socket("tools").textContent, /Web/);
  assert.match(socket("tools").textContent, /Add Another Tool/);
});

test("the guide and the list say when a plugin still needs a key, and Manage has the place for it", async (t) => {
  const f = fixture({ initial: ["jai/web", "jai/memory"] });
  const { list } = f.api;
  let needs = "key";
  f.api.list = async () => {
    const all = await list();
    return { ...all, lineages: all.lineages.map((plugin) => ({ ...plugin, needs })) };
  };
  const view = await dom.mount(h(Harness, { api: f.api }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.match(socket("tools").textContent, /Needs a key/);
  assert.match(socket("memory").textContent, /Needs a key/);
  assert.doesNotMatch(socket("memory").textContent, /Ready|Use Memory/);
  await press("Manage…", socket("tools"));
  assert.match(popup("Web").textContent, /Needs a key/);
  assert.ok(popup("Web").querySelector('[aria-label="Settings"] input[type="password"]'));
  needs = null;
  await dom.type(popup("Web").querySelector('input[type="password"]'), "fixture-key");
  await press("Save Key", popup("Web"));
  assert.doesNotMatch(socket("tools").textContent, /Needs a key/);
});

test("offline, the guide offers a file or another try, once", async (t) => {
  const f = fixture();
  f.api.refresh = async () => ({ catalog: [], indexError: "offline", updates: [] });
  const view = await dom.mount(h(Harness, { api: f.api }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.equal(doc.querySelectorAll('[data-setup-page] [role="alert"]').length, 1);
  assert.match(socket("model").textContent, /Can’t reach the Marketplace/);
  assert.match(socket("context").textContent, /Needs the Marketplace too\./);
  await press("Install File…");
  assert.equal(f.calls.find((call) => call[0] === "local")[1].mode, "offline");
  f.api.refresh = fixture().api.refresh;
  await press("Try Again");
  await dom.settle();
  assert.match(socket("model").textContent, /OpenRouter/);
  assert.notEqual(doc.activeElement, doc.body);
});

test("installed plugins that can't be read leave every part unknown", async (t) => {
  const f = fixture({ initial: ["jai/openrouter", "jai/context"], connected: true });
  f.api.list = async () => {
    throw new Error("unreadable");
  };
  const view = await dom.mount(h(Harness, { api: f.api }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.deepEqual(filled(), []);
  assert.match(doc.body.textContent, /Couldn’t read your plugins\./);
  assert.equal(button("Start").disabled, true);
});

test("first launch reviews exact catalogue pin, cancels safely, connects provider and installs required Context", async (t) => {
  const f = fixture(),
    chats = [],
    view = await dom.mount(h(Harness, { api: f.api, chats }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.ok(doc.body.textContent.includes("Build your JAI"));
  assert.ok(doc.body.textContent.includes("Needs a model and context."));
  assert.deepEqual(filled(), []);
  // JAI is not only for chats: nothing it says itself is about them.
  assert.doesNotMatch(doc.querySelector("[data-setup-page]").textContent, /chat/i);
  assert.equal(button("Start").disabled, true);
  await press("Install");
  assert.equal(f.calls.filter((call) => call[0] === "approve").length, 0);
  assert.ok(popup("Install OpenRouter").textContent.includes("Runs with your access"));
  assert.match(
    popup("Install OpenRouter").querySelector("[data-given]").textContent,
    /What it sees.*everything the model gets/,
  );
  assert.ok(popup("Install OpenRouter").textContent.includes("fixture.example"));
  await press("Cancel", popup("Install OpenRouter"));
  assert.deepEqual(f.calls.at(-1), ["cancel", "token-1"]);
  await press("Install");
  await press("Install", popup("Install OpenRouter"));
  assert.deepEqual(
    f.calls.find((call) => call[0] === "approve"),
    ["approve", "token-2"],
  );
  assert.match(socket("model").textContent, /Installed\. Connect it to use it\./);
  await press("Connect…");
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
  assert.match(socket("model").textContent, /Ready.*OpenRouter.*Connected/);
  assert.ok(doc.body.textContent.includes("Needs context."));
  assert.equal(button("Start").disabled, true);
  await press("Install");
  await press("Install", popup("Install Context"));
  assert.ok(doc.body.textContent.includes("Your JAI is built"));
  assert.match(socket("context").textContent, /Ready.*Context.*On/);
  assert.deepEqual(filled(), ["model", "context"]);
  assert.match(socket("tools").textContent, /None yet\./);
  assert.equal(button("Start").disabled, false);
  await dom.settle(200);
  // The Install button that opened the review is gone: focus is not left on the page's body.
  assert.notEqual(doc.activeElement, doc.body);
  assert.deepEqual(chats, []);
  await press("Start");
  assert.deepEqual(chats, ["new"]);
});

test("a key is saved with Return, and a refused one says why without showing it", async (t) => {
  const f = fixture(),
    modelSetting = f.api.modelSetting;
  let saves = 0;
  f.api.modelSetting = async (input) => {
    if (input.setting.kind !== "saveKey") return modelSetting(input);
    saves++;
    return { failed: "KEY_REJECTED" };
  };
  const view = await dom.mount(h(Harness, { api: f.api }));
  t.after(() => view.unmount());
  await dom.settle();
  await press("Install");
  await press("Install", popup("Install OpenRouter"));
  await press("Connect…");
  const field = doc.querySelector('input[aria-label="OpenRouter API key"]');
  assert.equal(doc.activeElement, field);
  await dom.key(field, "Enter");
  assert.equal(saves, 0);
  await dom.type(field, "synthetic-key");
  await dom.key(field, "Enter");
  await dom.settle();
  assert.equal(saves, 1);
  const open = popup("Connect OpenRouter");
  assert.match(open.textContent, /OpenRouter rejected this key/);
  assert.doesNotMatch(open.textContent, /synthetic-key/);
});

test("deep link asks for review before preparing and acknowledges a cancelled sheet", async (t) => {
  const f = fixture({
      initial: ["jai/openrouter", "jai/context"],
      connected: true,
      deepLink: { requestId: "intent-fixture", kind: "plugin", id: "jai/web" },
    }),
    view = await dom.mount(h(Harness, { api: f.api, settings: true }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.ok(doc.body.textContent.includes("Opened from Marketplace"));
  assert.equal(
    f.calls.some((call) => call[0] === "prepare"),
    false,
  );
  await press("Review");
  assert.ok(popup("Install Tavily").textContent.includes("Opened from Marketplace"));
  await press("Cancel", popup("Install Tavily"));
  assert.ok(f.calls.some((call) => call[0] === "intentClosed" && call[1] === "intent-fixture"));
  assert.equal(
    f.calls.some((call) => call[0] === "approve"),
    false,
  );
});

test("the Plugins dialog exposes protected tool secret and explicit lifecycle review", async (t) => {
  const f = fixture({ initial: ["jai/web", "jai/openrouter", "jai/context"], connected: true }),
    view = await dom.mount(h(Harness, { api: f.api, settings: true }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.ok(doc.body.textContent.includes("Installed plugins"));
  await press("Manage");
  const field = popup("Web").querySelector('input[type="password"]');
  assert.equal(doc.querySelector(`label[for="${field.id}"]`).textContent, "tavily");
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
  assert.ok(Boolean(popup("Turn off plugin?")));
  await press("Cancel", popup("Turn off plugin?"));
});

test("removal keeps private data until the person separately confirms deletion", async (t) => {
  const f = fixture({ initial: ["jai/web", "jai/openrouter", "jai/context"], connected: true }),
    view = await dom.mount(h(Harness, { api: f.api, settings: true }));
  t.after(() => view.unmount());
  await dom.settle();
  await press("Manage");
  await press("Remove", popup("Web"));
  const sheet = popup("Remove plugin?");
  assert.ok(sheet.textContent.includes("Data is kept by default"));
  const checkbox = sheet.querySelector('input[type="checkbox"]');
  assert.equal(checkbox.checked, false);
  await dom.click(checkbox);
  await press("Remove", sheet);
  assert.ok(popup("Delete private plugin data?").textContent.includes("This cannot be undone"));
  await dom.settle(200);
  // The page behind the second confirmation must not take focus.
  assert.ok(popup("Delete private plugin data?").contains(doc.activeElement));
  assert.deepEqual(
    f.calls.filter((call) => call[0] === "approve").map((call) => call[1]),
    ["token-1"],
  );
  await press("Delete Data", popup("Delete private plugin data?"));
  assert.deepEqual(
    f.calls.filter((call) => call[0] === "approve").map((call) => call[1]),
    ["token-1", "token-2"],
  );
});

test("shared ownership, delayed update and durable activity use the host's review facts", async (t) => {
  const update = {
    kind: "plugin",
    lineage: "lineage-jai/web",
    entry: { ...entry("jai/web"), version: "2.0.0", sha256: "f".repeat(64) },
    firstObserved: 0,
    badge: true,
    identityChanged: false,
  };
  const f = fixture({
      initial: ["jai/web", "jai/openrouter", "jai/context"],
      connected: true,
      shared: true,
      updates: [update],
      activity: [
        {
          id: "permission:1",
          at: 1,
          label: "Web",
          action: "Search request: allowed",
          detail: "Ask · Allow once",
        },
      ],
    }),
    view = await dom.mount(h(Harness, { api: f.api, settings: true }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.ok(doc.body.textContent.includes("Update available"));
  await press("Manage");
  assert.ok(popup("Web").textContent.includes("Starter Pack"));
  await press("Remove My Copy", popup("Web"));
  assert.ok(
    popup("Remove your separate installation?").textContent.includes("Shared installation"),
  );
  assert.equal(
    Boolean(popup("Remove your separate installation?").querySelector('input[type="checkbox"]')),
    false,
  );
  await press("Cancel", popup("Remove your separate installation?"));
  await press("Activity");
  assert.ok(doc.body.textContent.includes("Search request: allowed"));
  await press("Details");
  assert.ok(popup("Web · Activity").textContent.includes("Ask · Allow once"));
});

test("Import Plugin selects verified offline files, while Advanced explicitly offers Local import", async (t) => {
  const f = fixture();
  const view = await dom.mount(h(Harness, { api: f.api, settings: true }));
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

test("the install page says who pays, as the plugin's words", async (t) => {
  for (const [pays, words] of [
    ["plan", "your plan"],
    ["key", "your key"],
    ["free", "nothing"],
  ]) {
    const f = fixture();
    const prepare = f.api.prepare;
    f.api.prepare = async (selection) => {
      const review = await prepare(selection);
      review.plugins[0].current = { ...review.plugins[0].current, model: { pays } };
      return review;
    };
    const view = await dom.mount(h(Harness, { api: f.api }));
    t.after(() => view.unmount());
    await dom.settle();
    await press("Install");
    const sheet = popup("Install OpenRouter").textContent;
    assert.ok(sheet.includes(`It says you pay with: ${words}`), sheet);
    assert.doesNotMatch(sheet, /approved|verified by JAI/i);
    assert.deepEqual(declarationChanges(manifest("jai/openrouter"), review(pays)), [
      { label: "It says you pay with", before: "None", after: words, widened: false },
    ]);
    await press("Cancel", popup("Install OpenRouter"));
    await view.unmount();
  }
  function review(pays) {
    return { ...manifest("jai/openrouter"), model: { pays } };
  }
});

test("update sheet shows the host-approved before/after access and reset before installation", async (t) => {
  const updated = { ...entry("jai/web"), version: "2.0.0", sha256: "f".repeat(64) };
  const f = fixture({
    initial: ["jai/web", "jai/openrouter", "jai/context"],
    connected: true,
    updates: [
      {
        kind: "plugin",
        lineage: "lineage-jai/web",
        entry: updated,
        firstObserved: 0,
        badge: true,
        identityChanged: false,
      },
    ],
  });
  const previousPrepare = f.api.prepare;
  f.api.prepare = async (selection) => {
    const review = await previousPrepare(selection);
    const operation = {
      id: "native.test",
      effect: "read",
      default: "deny",
      overrides: { ask: "allow", planner: "deny" },
    };
    const previous = { ...manifest("jai/web"), operations: [operation] };
    const current = {
      ...previous,
      version: "2.0.0",
      hosts: ["fixture.example", "downloads.example"],
      operations: [{ ...operation, overrides: { ask: "allow" } }],
    };
    const changes = declarationChanges(previous, current);
    assert.equal(changes.find((change) => change.label === "Operations").widened, true);
    review.plugins = [
      {
        ...review.plugins[0],
        previous,
        current,
        previousHash: entry("jai/web").sha256,
        approvalReset: true,
        declarationChanges: changes,
      },
    ];
    review.setupChanges = [{ label: "Selected Context", before: "None", after: "Context" }];
    return review;
  };
  const view = await dom.mount(h(Harness, { api: f.api, settings: true }));
  t.after(() => view.unmount());
  await dom.settle();
  await press("Manage");
  await press("Review Update", popup("Web"));
  const sheet = popup("Update Tavily");
  for (const text of [
    "This plugin is asking for more access",
    "Previous approvals",
    "Operations · More access",
    "planner: deny",
    "Before: fixture.example",
    "After: fixture.example, downloads.example",
    "1.0.0 → 2.0.0",
    "Changes to your setup",
  ])
    assert.ok(sheet.textContent.includes(text), text);
  assert.equal(
    f.calls.some((call) => call[0] === "approve"),
    false,
  );
  await press("Cancel", sheet);
});

// The label follows the host's flag. Every string a package supplies says "By JAI" here, and none of them may stand in for it.
const trustLabels = (within) =>
  [...within.querySelectorAll("[data-publisher-label]")].map((item) => [
    item.getAttribute("data-publisher-label"),
    item.textContent,
  ]);
for (const official of [false, true])
  test(`package text saying "By JAI" never makes a trust label, official: ${official}`, async (t) => {
    const spoof = "By JAI";
    const f = fixture({ initial: ["jai/context"], connected: true });
    const { list, prepare, refresh } = f.api;
    const members = [
      {
        id: "jai/context",
        label: spoof,
        version: "1.0.0",
        publisher: spoof,
        source: "marketplace",
        official,
        status: "Included",
      },
    ];
    const pack = {
      key: "pack-1",
      pack: { id: "example/pack", label: spoof, source: "marketplace", members: [] },
      status: "installed",
      official,
    };
    f.api.list = async () => {
      const installed = await list();
      return {
        ...installed,
        lineages: installed.lineages.map((plugin) => ({
          ...plugin,
          official,
          manifest: { ...plugin.manifest, label: spoof, line: spoof, publisher: spoof },
        })),
        packs: [{ ...pack, withdrawalReason: null, manual: [], provenance: [] }],
      };
    };
    f.api.refresh = async () => {
      const result = await refresh();
      return {
        ...result,
        catalog: result.catalog.map((row) => ({ ...row, publisher: spoof, official })),
      };
    };
    const change = { label: "Operations", before: "None", after: "native.test", widened: true };
    f.api.prepare = async (selected) => {
      const review = await prepare(selected);
      const plugin = {
        ...review.plugins[0],
        current: { ...review.plugins[0].current, line: spoof, publisher: spoof },
        official,
        firstPublisher: true,
        rotated: true,
        approvalReset: true,
        declarationChanges: [change],
      };
      return {
        ...review,
        plugins: [plugin],
        packs: [
          {
            ...pack,
            previous: null,
            current: null,
            publisher: spoof,
            firstPublisher: true,
            previousArtifact: null,
            currentArtifact: null,
            rotated: true,
            pins: [],
            members,
          },
        ],
      };
    };
    const view = await dom.mount(h(Harness, { api: f.api, settings: true }));
    t.after(() => view.unmount());
    await dom.settle();
    const expected = (count) =>
      Array(count).fill(official ? ["official", "By JAI"] : ["unverified", "Unverified publisher"]);
    // One installed plugin and one installed pack.
    assert.deepEqual(trustLabels(popup("Plugins")), expected(2));
    await press("Manage");
    assert.deepEqual(trustLabels(popup(spoof)), expected(1));
    await press("Close", popup(spoof));
    // The three catalogue rows that are not installed yet.
    await press("Marketplace");
    assert.deepEqual(trustLabels(popup("Plugins")), expected(3));
    await press("Install");
    const sheet = popup("Install OpenRouter");
    // The plugin, the pack and the pack's member.
    assert.deepEqual(trustLabels(sheet), expected(3));
    assert.equal(sheet.textContent.includes("identity hasn’t been verified"), !official);
    assert.equal(sheet.textContent.includes("First plugin from"), !official);
    assert.equal(sheet.textContent.includes("First pack from"), !official);
    for (const kept of [
      "Runs with your access",
      "JAI does not sandbox plugins",
      "Publisher signing key changed",
      "Pack signing key changed",
      "This plugin is asking for more access",
    ])
      assert.ok(sheet.textContent.includes(kept), kept);
    await press("Cancel", sheet);
  });

test("Manage says why a plugin is not working, in JAI's words", async (t) => {
  const f = fixture({ initial: ["jai/web", "jai/openrouter", "jai/context"], connected: true });
  const api = {
    ...f.api,
    list: async () => {
      const state = await f.api.list();
      return {
        ...state,
        lineages: state.lineages.map((plugin) =>
          plugin.id === "jai/web" ? { ...plugin, failure: "call-failed" } : plugin,
        ),
      };
    },
  };
  const view = await dom.mount(h(Harness, { api, settings: true }));
  t.after(() => view.unmount());
  await dom.settle();
  await press("Manage");
  const text = popup("Web").textContent;
  assert.ok(text.includes("Active · A call failed"));
  assert.ok(text.includes("A recent call failed or took too long."));
});

const settingsPane = () => doc.querySelector(".settings-pane");

test("the dialog lists providers with every other plugin, and keeps a provider's update without a catalogue row", async (t) => {
  const update = {
    kind: "plugin",
    lineage: "lineage-jai/openrouter",
    entry: { ...entry("jai/openrouter"), version: "2.0.0", sha256: "f".repeat(64) },
    firstObserved: 0,
    badge: true,
    identityChanged: false,
  };
  const f = fixture({
      initial: ["jai/openrouter", "jai/context"],
      connected: true,
      updates: [update],
    }),
    view = await dom.mount(h(Harness, { api: f.api, settings: true }));
  t.after(() => view.unmount());
  await dom.settle();
  assert.ok(settingsPane().textContent.includes("OpenRouter"));
  assert.ok(settingsPane().textContent.includes("Update available"));
  await press("Manage");
  await press("Review Update", popup("OpenRouter"));
  assert.equal(f.calls.find((call) => call[0] === "prepare")[1].sha256, "f".repeat(64));
});

test("the Plugins dialog makes an installed Context the one in use", async (t) => {
  const f = fixture({ initial: ["jai/openrouter", "jai/context"], connected: true });
  const readiness = f.api.readiness;
  let chosen = false;
  f.api.readiness = async () => ({
    ...(await readiness()),
    contextReady: chosen,
    requiredReady: chosen,
  });
  f.api.choice = async () => {
    chosen = true;
  };
  const view = await dom.mount(h(Harness, { api: f.api, settings: true }));
  t.after(() => view.unmount());
  await dom.settle();
  await press("Use Context");
  assert.equal(chosen, true);
  assert.equal(Boolean(button("Use Context")), false);
});

test("the Plugins dialog says when Context could not be selected", async (t) => {
  const f = fixture({ initial: ["jai/openrouter", "jai/context"], connected: true });
  const readiness = f.api.readiness;
  f.api.readiness = async () => ({
    ...(await readiness()),
    contextReady: false,
    requiredReady: false,
  });
  f.api.choice = async () => {
    throw new Error("secret text");
  };
  const view = await dom.mount(h(Harness, { api: f.api, settings: true }));
  t.after(() => view.unmount());
  await dom.settle();
  await press("Use Context");
  assert.ok(doc.querySelector('[role="alert"]').textContent.includes("Couldn’t select Context."));
  assert.equal(doc.body.textContent.includes("secret text"), false);
});
