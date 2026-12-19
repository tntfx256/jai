import test from "node:test";
import assert from "node:assert/strict";
import { ToolRegistry } from "../src/tools/registry.ts";
import { tavilyPlugin } from "@jai/web-plugin/plugin";

// The web tools make their Tavily requests with the `fetch` the host gives the provider (a phone's, which is not bound by a web
// view's cross-origin rules); with none, the global one is used at each call (web-tools.test.mjs).

const key = "secret-test-key";
const json = (value) => new Response(JSON.stringify(value));

test("a fetch given to the web provider carries every request of both tools, and the global one is never called", async () => {
  const original = globalThis.fetch,
    calls = [];
  globalThis.fetch = async () => {
    throw Error("the global fetch must not be used");
  };
  try {
    const given = async (url, options) => {
      calls.push({ url, options });
      return json(
        url.endsWith("/search")
          ? { results: [{ title: "Title", url: "https://example.com/", content: "Excerpt" }] }
          : { results: [{ raw_content: "Page text" }] },
      );
    };
    const registry = new ToolRegistry().registerPlugin(tavilyPlugin, {
      workspaceRoot: "/tmp/jai",
      secret: () => key,
      fetch: given,
    });
    const run = (name, args) => {
      const binding = registry.snapshot().find((entry) => entry.definition.name === name);
      return binding.execute(binding.parse(args), {});
    };
    assert.match((await run("web_search", { query: "query" })).content, /Excerpt/);
    assert.match((await run("web_fetch", { url: "https://example.com/a" })).content, /Page text/);
    assert.deepEqual(
      calls.map((call) => call.url),
      ["https://api.tavily.com/search", "https://api.tavily.com/extract"],
    );
    for (const { options } of calls) {
      assert.equal(options.method, "POST");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.authorization, `Bearer ${key}`);
      assert.ok(options.signal instanceof AbortSignal);
    }
    assert.deepEqual(JSON.parse(calls[0].options.body), {
      query: "query",
      search_depth: "basic",
      max_results: 5,
    });
    assert.deepEqual(JSON.parse(calls[1].options.body), {
      urls: ["https://example.com/a"],
      extract_depth: "basic",
      format: "markdown",
    });
  } finally {
    globalThis.fetch = original;
  }
});
