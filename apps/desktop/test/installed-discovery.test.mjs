import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import { createWorkspaceKnowledge } from "@jai/engine/workspace-knowledge";
import { startReviewedInstalledCore } from "../src/reviewed-installed-core.ts";
import { buildMemory } from "../../../plugins/jai/build-memory.mjs";
import { buildNativeTool } from "../../../plugins/jai/build-native-tool.mjs";
import { buildContextLogger } from "../../../plugins/jai/build-context-logger.mjs";

const route = {
  id: "fixture:one",
  provider: "fixture",
  model: "one",
  account: "synthetic",
  efforts: ["low"],
  contextWindow: 65536,
};

test("installed Core Memory uses only explicitly granted Web search/read and persists exact grants", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "jai-installed-discovery-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let host;
  let credential = "fixture-key";
  const requests = [];
  const options = {
    profile: join(directory, "profile"),
    root: generateKeyPairSync("ed25519").publicKey,
    marketplaceOrigin: new URL("https://marketplace.example"),
    fetch: async () => assert.fail("No Marketplace network"),
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission: { apiVersion: "1.0.0" },
    authorizeJournal() {},
    onUnavailable: (id) => assert.fail(`Unexpected unavailable plugin: ${id}`),
    engine: {
      workspaceKnowledge: createWorkspaceKnowledge({ home: directory }),
      reflectChats: false,
    },
    secrets: {
      get: async () => assert.fail("Unexpected secret access"),
      set: async () => assert.fail("Unexpected secret mutation"),
      delete: async () => assert.fail("Unexpected secret removal"),
    },
    models: {
      review: () => undefined,
      consent: () => ({
        allowed: false,
        backgroundConsent: false,
        billingConsent: false,
        automaticKeyBilling: false,
        incomingEmail: false,
      }),
      settingsAllowed: () => false,
    },
    tools: {
      grants: (_binding, manifest) => new Set(manifest.operations.map(({ id }) => id)),
      host: (binding) => ({
        workspaceRoot: directory,
        allowPath: () => false,
        tavilyKey: () => credential,
        webDiscoveryAccess: (operation, scope) =>
          host.discovery.webAccess(binding, operation, scope),
        fetch: async (url, request) => {
          assert.equal(request.headers.authorization, `Bearer ${credential}`);
          const body = JSON.parse(request.body);
          requests.push({ url, body });
          if (url.endsWith("/search"))
            return new Response(
              JSON.stringify({
                results: [
                  {
                    title: "Fixture",
                    url: "https://example.com/",
                    content: "fixture-search-evidence",
                  },
                ],
              }),
            );
          assert.deepEqual(body.urls, ["https://example.com/"]);
          return new Response(
            JSON.stringify({ results: [{ raw_content: "fixture-read-evidence" }] }),
          );
        },
      }),
    },
  };
  const open = async () => {
    host = await startReviewedInstalledCore(options);
    return host;
  };
  await open();
  try {
    for (const artifact of [
      await buildContextLogger("context"),
      await buildMemory(),
      await buildNativeTool("web"),
    ]) {
      const file = join(directory, artifact.inspected.manifest.id.split("/")[1] + ".jaiplugin");
      await writeFile(file, artifact.bytes);
      const review = await host.marketplace.prepareLocalSelection("fixture", file, false);
      await host.marketplace.approve("fixture", review.token);
    }
    const memory = host.marketplace
      .listInstalled()
      .lineages.find((item) => item.id === "jai/memory");
    const web = host.marketplace.listInstalled().lineages.find((item) => item.id === "jai/web");
    await host.marketplace.changeChoice({
      lineage: memory.lineage,
      kind: "memory",
      tag: "learned@4",
    });
    const settings = () => host.discovery.settings(memory.lineage, memory.hash);
    const change = async (operation, enabled) =>
      host.changeDiscovery({
        lineage: memory.lineage,
        hash: memory.hash,
        source: settings().sources.find((item) => item.operation === operation).id,
        enabled,
      });
    assert.equal(settings().active, true);
    assert.deepEqual(
      settings()
        .sources.map(({ operation, enabled }) => [operation, enabled])
        .sort(),
      [
        ["read", false],
        ["search", false],
      ],
    );
    let lastResult;
    const run = async () => {
      lastResult = undefined;
      host.transport.replaceProviders([
        {
          ids: ["fixture"],
          routes: async () => [route],
          run: async (request) => {
            if (!request.tools.definitions.some(({ name }) => name === "memory_search"))
              return "done";
            lastResult = await request.tools.call({
              id: "fixture-search",
              name: "memory_search",
              arguments: { query: "fixture" },
            });
            return "done";
          },
        },
      ]);
      const chat = host.engine.createChat("Memory discovery fixture");
      await host.engine.send(chat.id, "Find fixture", route.id);

      assert.doesNotMatch(
        JSON.stringify(host.engine.listToolCalls(chat.id)),
        /fixture-search-evidence|fixture-read-evidence/,
      );
      return lastResult?.content ?? "";
    };
    assert.doesNotMatch(await run(), /fixture-search-evidence/);
    assert.equal(requests.length, 0);
    await change("search", true);
    assert.match(await run(), /fixture-search-evidence/);
    assert.equal(requests.length, 1);
    await change("read", true);
    assert.match(await run(), /fixture-read-evidence/);
    assert.equal(requests.length, 3);
    const webBinding = host.runtime.bindingFor(web.lineage);
    const scope = { account: "public-web" };
    const original = host.discovery.webAccess(webBinding, "search", scope).revision;
    const finish = host.discovery.beginKeyChange(webBinding);
    credential = undefined;
    assert.equal(host.discovery.webAccess(webBinding, "search", scope), null);
    credential = "fixture-key";
    finish();
    assert.notEqual(host.discovery.webAccess(webBinding, "search", scope).revision, original);
    await host.close();
    await open();
    assert.ok(settings().sources.every(({ enabled }) => enabled));
    assert.match(await run(), /fixture-read-evidence/);
    await change("read", false);
    assert.match(await run(), /fixture-search-evidence/);
    assert.equal(requests.filter(({ url }) => url.endsWith("/extract")).length, 2);
    await change("search", false);
    assert.doesNotMatch(await run(), /fixture-search-evidence/);
    assert.equal(settings().sources.filter(({ enabled }) => enabled).length, 0);
    await change("search", true);
    for (const kind of ["off", "on"]) {
      const review = await host.marketplace.prepareLifecycle("fixture", {
        kind,
        target: web.lineage,
      });
      await host.marketplace.approve("fixture", review.token);
    }
    assert.equal(settings().sources.filter(({ enabled }) => enabled).length, 0);
    assert.doesNotMatch(await run(), /fixture-search-evidence/);
  } finally {
    try {
      for (const plugin of host.marketplace.listInstalled().lineages) {
        const review = await host.marketplace.prepareLifecycle("fixture", {
          kind: "remove",
          target: plugin.lineage,
        });
        await host.marketplace.approve("fixture", review.token);
      }
    } finally {
      await host.close();
    }
  }
});
