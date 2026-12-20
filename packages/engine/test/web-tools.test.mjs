import test from "node:test";
import assert from "node:assert/strict";
import { createMacTools } from "../../core/src/mac-tools.ts";

const key = "secret-test-key";
const registry = (options) =>
  createMacTools({ workspaceRoot: "/tmp/jai", getTavilyKey: async () => key, ...options });
const binding = (r, name) => r.snapshot().find((x) => x.definition.name === name);
const execute = (r, name, args, context) => {
  const b = binding(r, name);
  return b.execute(b.parse(args), context);
};
const json = (value) => new Response(JSON.stringify(value));

test("search and extract use independent registry slots and fixed Tavily requests", async () => {
  const original = globalThis.fetch,
    calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return json(
      url.endsWith("/search")
        ? { results: [{ title: "Title", url: "https://example.com/", content: "Excerpt" }] }
        : { results: [{ raw_content: "Page text" }] },
    );
  };
  try {
    let reads = 0;
    const r = registry({
      getTavilyKey: async () => {
        reads++;
        return key;
      },
      alternatives: {
        web_search: [
          { id: "other", version: "2", execute: async () => ({ content: "alternative" }) },
        ],
      },
    });
    assert.equal(reads, 0);
    assert.match(
      (await execute(r, "web_search", { query: "query" })).content,
      /Untrusted external source material[\s\S]*Excerpt/,
    );
    assert.match(
      (await execute(r, "web_fetch", { url: "https://example.com/a" })).content,
      /Untrusted external source material[\s\S]*Page text/,
    );
    assert.equal(reads, 2);
    assert.deepEqual(
      calls.map((c) => c.url),
      ["https://api.tavily.com/search", "https://api.tavily.com/extract"],
    );
    for (const c of calls) {
      assert.equal(c.options.method, "POST");
      assert.equal(c.options.redirect, "error");
      assert.equal(c.options.headers.authorization, `Bearer ${key}`);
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
    assert.ok(!JSON.stringify(r.snapshot().map((b) => b.definition)).includes(key));
    r.select({ web_search: "other@2" });
    assert.equal(binding(r, "web_search").id, "other");
    assert.equal(binding(r, "web_fetch").id, "tavily-extract");
    assert.equal(binding(r, "bash").id, "mac-managed-bash");
    assert.equal((await execute(r, "web_search", { query: "x" })).content, "alternative");
  } finally {
    globalThis.fetch = original;
  }
});

test("missing key, upstream errors and malformed or oversized responses are safe", async () => {
  const original = globalThis.fetch;
  try {
    await assert.rejects(
      execute(createMacTools({ workspaceRoot: "/tmp/jai" }), "web_search", { query: "x" }),
      /Settings/,
    );
    for (const status of [401, 429, 500]) {
      globalThis.fetch = async () => new Response(key, { status });
      await assert.rejects(
        execute(registry(), "web_search", { query: "x" }),
        (error) => !error.message.includes(key),
      );
    }
    globalThis.fetch = async () => new Response("invalid");
    await assert.rejects(execute(registry(), "web_search", { query: "x" }), /invalid response/);
    globalThis.fetch = async () => new Response("x".repeat(1024 * 1024 + 1));
    await assert.rejects(execute(registry(), "web_search", { query: "x" }), /size limit/);
    globalThis.fetch = async () => json({ failed_results: [{ error: key }] });
    await assert.rejects(
      execute(registry(), "web_fetch", { url: "https://example.com" }),
      (error) => !error.message.includes(key),
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("extract rejects nonpublic targets before any request", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => {
    throw Error("unexpected network");
  };
  try {
    for (const url of [
      "file:///etc/passwd",
      "https://u:p@example.com",
      "http://localhost",
      "http://host.local",
      "http://home.arpa",
      "http://printer.home.arpa",
      "http://host.localdomain",
      "http://intranet",
      "https://.../",
      "https://bad..com/path",
      "http://127.1",
      "http://10.1.2.3",
      "http://169.254.169.254",
      "http://[::1]",
      "http://[::ffff:127.0.0.1]",
      "http://192.0.2.1",
    ]) {
      await assert.rejects(execute(registry(), "web_fetch", { url }));
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("cancellation works before request and during body read", async () => {
  const original = globalThis.fetch;
  try {
    const before = new AbortController();
    before.abort();
    globalThis.fetch = () => {
      throw Error("unexpected request");
    };
    await assert.rejects(
      execute(registry(), "web_search", { query: "x" }, { signal: before.signal }),
      /cancelled/,
    );
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream({
          pull() {
            return new Promise(() => {});
          },
        }),
      );
    const controller = new AbortController();
    const pending = execute(
      registry(),
      "web_search",
      { query: "x" },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(pending, /cancelled/);
  } finally {
    globalThis.fetch = original;
  }
});

test("cancellation while the key getter is pending prevents a request", async () => {
  const original = globalThis.fetch;
  let releaseKey,
    requested = false;
  globalThis.fetch = () => {
    requested = true;
    throw Error("unexpected request");
  };
  try {
    const controller = new AbortController();
    const r = registry({
      getTavilyKey: () =>
        new Promise((resolve) => {
          releaseKey = resolve;
        }),
    });
    const pending = execute(r, "web_search", { query: "x" }, { signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    await assert.rejects(pending, /cancelled/);
    releaseKey(key);
    await Promise.resolve();
    assert.equal(requested, false);
  } finally {
    globalThis.fetch = original;
  }
});

test("shared web contracts validate search options and preserve simple calls", async () => {
  const r = registry();
  const search = binding(r, "web_search"),
    fetchPage = binding(r, "web_fetch");
  assert.deepEqual(search.parse({ query: "x" }), { query: "x" });
  assert.deepEqual(fetchPage.parse({ url: "https://example.com" }), { url: "https://example.com" });
  assert.equal(search.definition.inputSchema.properties.query.maxLength, 1500);
  assert.equal(fetchPage.definition.inputSchema.properties.url.maxLength, 8192);
  assert.match(fetchPage.definition.description, /16,000 UTF-16/);
  assert.match(fetchPage.definition.description, /same original URL/);
  assert.deepEqual(fetchPage.parse({ url: "https://example.com", cursor: "opaque" }), {
    url: "https://example.com",
    cursor: "opaque",
  });
  assert.equal(search.parse({ query: "😀".repeat(1500) }).query.length, 3000);
  assert.throws(() => search.parse({ query: "😀".repeat(1501) }), /shorten/i);
  assert.throws(
    () => search.parse({ query: "x", includeDomains: Array(301).fill("a") }),
    /includeDomains/,
  );
  assert.throws(
    () => search.parse({ query: "x", excludeDomains: Array(151).fill("a") }),
    /excludeDomains/,
  );
  assert.throws(() => search.parse({ query: "x", timeRange: "hour" }), /timeRange/);
  const domains = ["a.com"];
  const parsed = search.parse({ query: "x", includeDomains: domains });
  domains.push("b.com");
  assert.deepEqual(parsed.includeDomains, ["a.com"]);
  assert.match(search.definition.inputSchema.properties.timeRange.description, /publication date/);
  assert.match(fetchPage.definition.description, /trusted Next cursor/);
  const original = globalThis.fetch;
  let body;
  globalThis.fetch = async (_url, options) => {
    body = JSON.parse(options.body);
    return json({ results: [] });
  };
  try {
    await execute(r, "web_search", {
      query: "x",
      includeDomains: ["a.com"],
      excludeDomains: ["b.com"],
      timeRange: "week",
    });
    assert.deepEqual(body, {
      query: "x",
      search_depth: "basic",
      max_results: 5,
      include_domains: ["a.com"],
      exclude_domains: ["b.com"],
      time_range: "week",
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("search skips unusable hits and returns complete URLs within the shared result budget", async () => {
  const original = globalThis.fetch;
  const longUrl = "https://example.com/" + "a".repeat(8000);
  const tooLong = "https://example.com/" + "é".repeat(3000);
  globalThis.fetch = async () =>
    json({
      results: [
        null,
        { title: "Blocked", url: "http://localhost", content: "bad" },
        { title: "Too long", url: tooLong, content: "bad" },
        { title: "First", url: longUrl, content: "😀".repeat(3000) },
        { title: "Second", url: "https://example.org/second", content: "second snippet" },
        { title: "Third", url: "https://example.org/third", content: "third snippet" },
      ],
    });
  try {
    const result = (await execute(registry(), "web_search", { query: "x" })).content;
    assert.ok(result.length <= 16000);
    assert.ok(result.includes(longUrl + "\n"));
    assert.match(result, /First[\s\S]*Second[\s\S]*Third/);
    assert.doesNotMatch(result, /Blocked|Too long|\[output trimmed\]/);
    assert.doesNotMatch(result, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    const longA = "https://example.com/" + "a".repeat(7850);
    const longB = "https://example.org/" + "b".repeat(7850);
    globalThis.fetch = async () =>
      json({
        results: [
          { title: "A", url: longA, content: "x".repeat(1000) },
          { title: "B", url: longB, content: "y".repeat(1000) },
        ],
      });
    const shared = (await execute(registry(), "web_search", { query: "x" })).content;
    assert.ok(shared.includes(longA + "\n"));
    assert.ok(shared.includes(longB + "\n"));
    assert.match(shared, /x+[\s\S]*y+/);
    assert.ok(shared.length <= 16000);
    globalThis.fetch = async () => json({ results: [null, { url: "http://localhost" }] });
    assert.match((await execute(registry(), "web_search", { query: "x" })).content, /No results/);
    globalThis.fetch = async () => json({ results: {} });
    await assert.rejects(execute(registry(), "web_search", { query: "x" }), /invalid response/);
  } finally {
    globalThis.fetch = original;
  }
});

test("search skips malformed DNS hosts without displacing valid results", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    json({
      results: [
        ...Array.from({ length: 5 }, (_, i) => ({
          title: `Bad ${i}`,
          url: i % 2 ? "https://bad..com/path" : "https://.../",
          content: "bad",
        })),
        { title: "Valid root dot", url: "https://example.org./path", content: "useful" },
      ],
    });
  try {
    const content = (await execute(registry(), "web_search", { query: "x" })).content;
    assert.match(content, /Valid root dot[\s\S]*https:\/\/example\.org\.\/path[\s\S]*useful/);
    assert.doesNotMatch(content, /Bad [0-9]/);
  } finally {
    globalThis.fetch = original;
  }
});
