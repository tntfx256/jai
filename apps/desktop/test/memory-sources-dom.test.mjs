import test, { after } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { stop } from "esbuild";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";
const { MemorySources } = await load("MemorySources");
await stop();
after(() => dom.close());

test("Memory settings independently toggle the exact discovered search and read sources", async (t) => {
  const plugin = { lineage: "memory-lineage", hash: "a".repeat(64) };
  const calls = [];
  const state = {
    active: true,
    sources: [
      {
        id: "search-id",
        pluginId: "jai/web",
        name: "web_search",
        operation: "search",
        enabled: false,
      },
      { id: "read-id", pluginId: "jai/web", name: "web_fetch", operation: "read", enabled: false },
    ],
  };
  const api = {
    discoverySettings: async (request) => {
      assert.deepEqual(request, plugin);
      return structuredClone(state);
    },
    discoveryChange: async (request) => {
      calls.push(request);
      state.sources.find(({ id }) => id === request.source).enabled = request.enabled;
      return structuredClone(state);
    },
  };
  const view = await dom.mount(
    React.createElement(MemorySources, { plugin, api, revision: "fixture" }),
  );
  t.after(() => view.unmount());
  await dom.settle();
  const control = (name) =>
    dom.document.querySelector(`[role="switch"][aria-label="Web · ${name}"]`);
  assert.equal(control("Search").getAttribute("aria-checked"), "false");
  assert.equal(control("Read").getAttribute("aria-checked"), "false");
  await dom.click(control("Search"));
  await dom.settle();
  assert.equal(control("Search").getAttribute("aria-checked"), "true");
  assert.equal(control("Read").getAttribute("aria-checked"), "false");
  await dom.click(control("Read"));
  await dom.settle();
  assert.equal(control("Read").getAttribute("aria-checked"), "true");
  assert.deepEqual(calls, [
    { ...plugin, source: "search-id", enabled: true },
    { ...plugin, source: "read-id", enabled: true },
  ]);
});
