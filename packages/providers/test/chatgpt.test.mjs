import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "@jai/engine/tools/registry";
import { HOST_NOTE_LABEL } from "@jai/engine";
import { createChatGPT } from "../src/chatgpt.ts";
import { createTransport } from "../src/index.ts";
import { createChatGPTAccounts } from "../src/chatgpt-accounts.ts";
import { formatMaskedToolResult } from "../src/native-tools.ts";

const account = {
  id: "archive-id",
  subject: "subject",
  connected: true,
  label: "Account",
  revision: 1,
};
const models = {
  models: [
    {
      slug: "gpt-test",
      display_name: "Test",
      visibility: "list",
      context_window: 10000,
      supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }],
      default_reasoning_level: "low",
      description: "A test model for everyday work.",
    },
    { slug: "hidden", display_name: "Hidden", visibility: "hide" },
  ],
};
const stream = (events) =>
  new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
const call = (id, args = '{"command":"pwd"}') => ({
  type: "response.output_item.done",
  item: { type: "function_call", namespace: "jai", call_id: id, name: "bash", arguments: args },
});
const complete = {
  type: "response.completed",
  response: { usage: { input_tokens: 12, output_tokens: 3 } },
};
const delta = { type: "response.output_text.delta", delta: "done" };
function setup(responses, currentAccount = () => account, retry = { attempts: 0 }) {
  const requests = [],
    calls = [];
  const api = createChatGPT({
    retry,
    accounts: {
      list: async () => [currentAccount()],
      accessToken: async (id, expected) => {
        assert.equal(id, account.id);
        assert.equal(expected.subject, account.subject);
        assert.ok(Number.isSafeInteger(expected.revision));
        return "secret";
      },
    },
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (url.endsWith("/models")) return Response.json(models);
      const next = responses.shift();
      return next instanceof Response ? next : stream(next);
    },
  });
  const tools = {
    definitions: [
      {
        name: "bash",
        description: "Run",
        inputSchema: {
          type: "object",
          properties: { command: { type: "string", maxLength: 10 } },
          required: ["command"],
          additionalProperties: false,
        },
      },
    ],
    call: async (c) => {
      calls.push(c);
      return { content: "ok", isError: false };
    },
  };
  return { api, requests, calls, tools };
}
const messages = [
  { role: "system", content: "project", instructions: true },
  { role: "system", content: "summary" },
  { role: "user", content: "hello" },
];

test("catalog and native calls preserve account, schema, history, and usage", async () => {
  const x = setup([
    [call("c1"), complete],
    [delta, complete],
  ]);
  const [route] = await x.api.routes();
  assert.match(route.id, /^codex:plan:[a-f0-9]{64}:gpt-test$/);
  assert.equal(route.contextWindow, 10000);
  assert.deepEqual(route.efforts, ["low", "medium"]);
  assert.equal(route.defaultEffort, "low");
  assert.equal(
    route.description,
    "A test model for everyday work.",
    "the catalogue's own line is kept",
  );
  let usage;
  assert.equal(
    await x.api.run({
      route,
      messages,
      tools: x.tools,
      systemChannel: true,
      onUsage: (u) => {
        usage = u;
      },
    }),
    "done",
  );
  assert.deepEqual(usage, { inputTokens: 12, outputTokens: 3 });
  assert.equal(x.calls.length, 1);
  const posts = x.requests
    .filter((r) => r.url.endsWith("/responses"))
    .map((r) => JSON.parse(r.init.body));
  assert.deepEqual(posts[0].tools[0].tools[0].parameters, x.tools.definitions[0].inputSchema);
  assert.equal(posts[0].input.find((m) => m.content === "project").role, "developer");
  assert.equal(posts[0].input.find((m) => m.content?.includes("summary")).role, "user");
  assert.equal(posts[1].input.at(-1).type, "function_call_output");
  assert.equal(posts[0].store, false);
});

test("rounds of one turn share their prefix and carry the chat's session-id, so the endpoint can reuse its cache", async () => {
  const reasoning = (id) => ({
    type: "response.output_item.done",
    item: {
      type: "reasoning",
      id,
      encrypted_content: `enc-${id}`,
      summary: [{ type: "summary_text", text: "t" }],
    },
  });
  const x = setup([
    [reasoning("r1"), call("c1"), complete],
    [reasoning("r2"), call("c2"), complete],
    [reasoning("r3"), call("c3"), complete],
    [reasoning("r4"), delta, complete],
  ]);
  const [route] = await x.api.routes();
  assert.equal(
    await x.api.run({ route, messages, tools: x.tools, cacheKey: "chat-key-1" }),
    "done",
  );
  const sent = x.requests.filter((r) => r.url.endsWith("/responses"));
  assert.equal(sent.length, 4);
  const posts = sent.map((r) => JSON.parse(r.init.body));
  const { input: firstInput, ...firstHead } = posts[0];
  for (const [i, post] of posts.entries()) {
    assert.equal(sent[i].init.headers["session-id"], "chat-key-1");
    assert.equal(post.prompt_cache_key, "chat-key-1");
    const { input, ...head } = post;
    assert.deepEqual(head, firstHead);
    if (i === 0) continue;
    // Everything the previous round sent comes back unchanged, in order, ahead of what this round adds.
    const previous = posts[i - 1].input;
    assert.ok(input.length > previous.length);
    assert.deepEqual(input.slice(0, previous.length), previous);
  }
  assert.ok(firstInput.length > 0);

  // A refused prompt_cache_key turns the body field off; the session-id header stays.
  const y = setup([
    Response.json({ error: { message: "Unknown parameter: prompt_cache_key" } }, { status: 400 }),
    [delta, complete],
  ]);
  const [r2] = await y.api.routes();
  assert.equal(await y.api.run({ route: r2, messages, cacheKey: "chat-key-2" }), "done");
  const retried = y.requests.filter((r) => r.url.endsWith("/responses"));
  assert.equal("prompt_cache_key" in JSON.parse(retried[1].init.body), false);
  assert.deepEqual(
    retried.map((r) => r.init.headers["session-id"]),
    ["chat-key-2", "chat-key-2"],
  );

  // No key, or one a header cannot carry, sends no session-id.
  const z = setup([
    [delta, complete],
    [delta, complete],
  ]);
  const [r3] = await z.api.routes();
  await z.api.run({ route: r3, messages });
  await z.api.run({ route: r3, messages, cacheKey: "has space" });
  for (const r of z.requests.filter((r) => r.url.endsWith("/responses")))
    assert.equal("session-id" in r.init.headers, false);
});

test("truncated, malformed, unknown and duplicate calls never execute", async () => {
  for (const events of [
    [call("x")],
    [call("x", "{}"), complete],
    [call("x"), call("x"), complete],
    [{ ...call("x"), item: { ...call("x").item, name: "unknown" } }, complete],
  ]) {
    const x = setup([events]);
    const [route] = await x.api.routes();
    await assert.rejects(x.api.run({ route, messages, tools: x.tools }));
    assert.equal(x.calls.length, 0);
  }
});

test("empty tools omit the definitions, and nothing is said about them", async () => {
  const x = setup([[delta, complete]]);
  const [route] = await x.api.routes();
  await x.api.run({ route, messages, tools: { definitions: [], call: async () => {} } });
  const body = JSON.parse(x.requests.find((r) => r.url.endsWith("/responses")).init.body);
  assert.equal(body.tools, undefined);
  assert.doesNotMatch(JSON.stringify(body.input), /JAI tools/);
});

test("only a confirmed plan limit enters quota cooldown", async () => {
  const code = "subscription_sharing_usage_limit_exceeded";
  const resetSeconds = Math.floor(Date.now() / 1000) + 500;
  const x = setup([
    Response.json({ error: { code: "subscription_sharing_usage_unavailable" } }, { status: 503 }),
    Response.json({ error: { code, resets_at: resetSeconds } }, { status: 429 }),
  ]);
  const [route] = await x.api.routes();
  await assert.rejects(x.api.run({ route, messages }), (error) => error.code !== "QUOTA_EXHAUSTED");
  await assert.rejects(x.api.run({ route, messages }), { code: "QUOTA_EXHAUSTED", resetSeconds });
});

test("generic HTTP and stream rate limits retry without quota classification", async () => {
  for (const response of [
    () => new Response(null, { status: 429 }),
    () => [{ type: "response.failed", response: { error: { code: "rate_limit_exceeded" } } }],
  ]) {
    const x = setup([response(), response(), [delta, complete]], undefined, {
      attempts: 2,
      delayMs: () => 0,
    });
    const [route] = await x.api.routes();
    let quotaCalls = 0;
    assert.equal(
      await x.api.run({
        route,
        messages,
        onQuota: () => {
          quotaCalls++;
        },
      }),
      "done",
    );
    assert.equal(x.requests.filter((r) => r.url.endsWith("/responses")).length, 3);
    assert.equal(quotaCalls, 0);
    const y = setup([response()]);
    const [other] = await y.api.routes();
    await assert.rejects(
      y.api.run({
        route: other,
        messages,
        onQuota: () => {
          quotaCalls++;
        },
      }),
      { code: "RATE_LIMITED", transient: true },
    );
    assert.equal(quotaCalls, 0);
  }
});

test("a stream that fails with no status and no code is sent again; one that names a code is not, and the code is in the message", async () => {
  const retry = { attempts: 2, delayMs: () => 0 };
  const bare = setup([[{ type: "error" }], [delta, complete]], undefined, retry);
  const [route] = await bare.api.routes();
  assert.equal(await bare.api.run({ route, messages }), "done");
  assert.equal(bare.requests.filter((r) => r.url.endsWith("/responses")).length, 2);
  const coded = setup(
    [
      [
        {
          type: "response.failed",
          response: { error: { code: "context_length_exceeded", message: "private-message" } },
        },
      ],
      [delta, complete],
    ],
    undefined,
    retry,
  );
  const [other] = await coded.api.routes();
  await assert.rejects(
    coded.api.run({ route: other, messages }),
    (error) =>
      error.message === "ChatGPT request failed (stream error: context_length_exceeded)" &&
      error.transient !== true,
  );
  assert.equal(coded.requests.filter((r) => r.url.endsWith("/responses")).length, 1);
});

test("a stream that fails as server_is_overloaded is sent again, and still names the code when it does not recover", async () => {
  const retry = { attempts: 2, delayMs: () => 0 };
  const overloaded = () => [
    { type: "response.failed", response: { error: { code: "server_is_overloaded" } } },
  ];
  const recovers = setup([overloaded(), [delta, complete]], undefined, retry);
  const [route] = await recovers.api.routes();
  assert.equal(await recovers.api.run({ route, messages }), "done");
  assert.equal(recovers.requests.filter((r) => r.url.endsWith("/responses")).length, 2);
  const stays = setup([overloaded(), overloaded(), overloaded()], undefined, retry);
  const [other] = await stays.api.routes();
  await assert.rejects(stays.api.run({ route: other, messages }), {
    message: "ChatGPT request failed (stream error: server_is_overloaded)",
    transient: true,
  });
  assert.equal(stays.requests.filter((r) => r.url.endsWith("/responses")).length, 3);
});

test("changing the account during a tool batch stops later calls", async () => {
  let revision = 1;
  const x = setup([[call("first"), call("second"), complete]], () => ({ ...account, revision }));
  const [route] = await x.api.routes();
  const original = x.tools.call;
  x.tools.call = async (call) => {
    const result = await original(call);
    revision++;
    return result;
  };
  await assert.rejects(x.api.run({ route, messages, tools: x.tools }), /account changed/);
  assert.deepEqual(
    x.calls.map((call) => call.id),
    ["first"],
  );
});

test("reauthorization during token acquisition never sends the new grant", async () => {
  let revision = 1,
    requests = 0;
  const accounts = {
    list: async () => [{ ...account, revision }],
    accessToken: async (_id, expected) => {
      assert.equal(expected.revision, 1);
      revision = 2;
      return "new-grant";
    },
  };
  const api = createChatGPT({
    retry: { attempts: 0 },
    accounts,
    fetch: async () => {
      requests++;
      return Response.json(models);
    },
  });
  await assert.rejects(api.routes(), /account changed/);
  assert.equal(requests, 0);
});

const cappedTools = (x, cap) => {
  let used = 0;
  const tools = {
    ...x.tools,
    exhausted: false,
    async call(c) {
      if (++used > cap) {
        tools.exhausted = true;
        return { content: `Used ${cap} calls.`, isError: true };
      }
      return x.tools.call(c);
    },
  };
  return tools;
};
const bodies = (x) =>
  x.requests.filter((r) => r.url.endsWith("/responses")).map((r) => JSON.parse(r.init.body));

test("more than eight rounds run, and a refused call leads to one final request that forbids calls", async () => {
  const x = setup([
    ...Array.from({ length: 20 }, (_, i) => [call(`c${i}`), complete]),
    [call("c20"), complete],
    [delta, complete],
  ]);
  const [route] = await x.api.routes();
  assert.equal(await x.api.run({ route, messages, tools: cappedTools(x, 20) }), "done");
  const posts = bodies(x);
  assert.equal(posts.length, 22);
  assert.equal(posts.at(-1).tool_choice, "none");
  assert.equal(posts.at(-2).tool_choice, "auto");
  assert.equal(posts.at(-1).tools[0].tools.length, 1);
  const refused = posts.at(-1).input.at(-1);
  assert.equal(refused.type, "function_call_output");
  assert.deepEqual(JSON.parse(refused.output), { content: "Used 20 calls.", isError: true });
});

test("a call in the final request, or a rejected final request, ends with the existing error", async () => {
  for (const last of [[call("z"), complete], Response.json({}, { status: 400 })]) {
    const x = setup([[call("a"), complete], [call("b"), complete], last]);
    const [route] = await x.api.routes();
    await assert.rejects(
      x.api.run({ route, messages, tools: cappedTools(x, 1) }),
      /could not complete the tool calls/,
    );
    assert.equal(bodies(x).length, 3);
  }
});

test("results are bounded once, earlier request bodies never change, and a spent budget ends with a checkpoint", async () => {
  const x = setup([
    ...Array.from({ length: 5 }, (_, i) => [call(`c${i}`), complete]),
    [delta, complete],
  ]);
  const [route] = await x.api.routes();
  const small = { ...route, contextWindow: 10_000 };
  let n = 0;
  x.tools.call = async () => ({ content: `out${++n} ` + "x".repeat(6000), isError: false });
  assert.deepEqual(
    await x.api.run({ route: small, messages, tools: x.tools, keepRecentRounds: 10 }),
    { content: "done", checkpoint: true },
  );
  const posts = bodies(x);
  assert.equal(posts.length, 6);
  for (let i = 1; i < posts.length; i++)
    assert.ok(
      JSON.stringify(posts[i].input).startsWith(JSON.stringify(posts[i - 1].input).slice(0, -1)),
      `request ${i + 1} changed earlier context`,
    );
  const outputs = posts.at(-1).input.filter((i) => i.type === "function_call_output");
  assert.equal(JSON.parse(outputs[0].output).content.length, 6005);
  assert.match(JSON.parse(outputs.at(-1).output).content, /cut from 6005 to about \d+ characters/);
  assert.equal(posts.at(-1).tool_choice, "none");
  assert.match(posts.at(-1).input.at(-1).content, /^JAI: the context budget for this turn is used/);
});

test("a call the model got wrong is answered with an error it can correct, and a server error sends the request again", async () => {
  for (const args of ["{}", '{"command":']) {
    const x = setup([
      [call("c1", args), complete],
      [delta, complete],
    ]);
    const [route] = await x.api.routes();
    assert.equal(await x.api.run({ route, messages, tools: x.tools }), "done");
    assert.equal(x.calls.length, 0);
    const second = JSON.parse(x.requests.filter((r) => r.url.endsWith("/responses"))[1].init.body),
      output = second.input.at(-1);
    assert.equal(output.type, "function_call_output");
    assert.equal(output.call_id, "c1");
    assert.equal(JSON.parse(output.output).isError, true);
    assert.match(
      JSON.parse(output.output).content,
      args === "{}" ? /^Invalid arguments for bash/ : /not valid JSON/,
    );
  }
  const retry = { attempts: 2, delayMs: () => 0 };
  const y = setup([Response.json({}, { status: 502 }), [delta, complete]], undefined, retry);
  const [route] = await y.api.routes();
  assert.equal(await y.api.run({ route, messages }), "done");
  const z = setup([Response.json({}, { status: 400 }), [delta, complete]], undefined, retry);
  const [other] = await z.api.routes();
  await assert.rejects(z.api.run({ route: other, messages }), /400/);
});

test("the model catalogue of an account is read once and reused until it expires or the sign-in changes", async () => {
  let time = 1_000_000,
    catalogRequests = 0,
    revision = 1;
  const api = createChatGPT({
    retry: { attempts: 0 },
    now: () => time,
    catalogCacheMs: 30_000,
    accounts: { list: async () => [{ ...account, revision }], accessToken: async () => "secret" },
    fetch: async (url) => {
      if (url.endsWith("/models")) {
        catalogRequests++;
        return Response.json(models);
      }
      return stream([delta, complete]);
    },
  });
  const [route] = await api.routes();
  await api.run({ route, messages });
  await api.run({ route, messages });
  assert.equal(catalogRequests, 1);
  time += 31_000;
  await api.run({ route, messages });
  assert.equal(catalogRequests, 2);
  revision = 2;
  await api.routes();
  assert.equal(catalogRequests, 3);
});

test("a completed answer with no text is a stall the engine may route elsewhere", async () => {
  const empty = setup([[complete]]);
  const [route] = await empty.api.routes();
  await assert.rejects(empty.api.run({ route, messages }), {
    message: "ChatGPT ended without a complete reply.",
    code: "STALLED",
  });
});

test("a stream that ends before response.completed is sent again, unless text was already shown", async () => {
  const retry = { attempts: 2, delayMs: () => 0 };
  const cut = setup([[], [delta, complete]], undefined, retry);
  const [route] = await cut.api.routes();
  const rounds = [];
  assert.equal(await cut.api.run({ route, messages, onRound: (r) => rounds.push(r) }), "done");
  const sent = cut.requests.filter((r) => r.url.endsWith("/responses"));
  assert.equal(sent.length, 2);
  assert.equal(sent[0].init.body, sent[1].init.body);
  assert.deepEqual(
    rounds.map((r) => [r.requestChars, r.retries]),
    [[sent[0].init.body.length, 1]],
  );
  const shown = setup([[delta], [delta, complete]], undefined, retry);
  const [r2] = await shown.api.routes();
  await assert.rejects(shown.api.run({ route: r2, messages }), /without a complete response/);
  assert.equal(shown.requests.filter((r) => r.url.endsWith("/responses")).length, 1);
  // An answer the service itself calls incomplete is not a dropped stream.
  const incomplete = setup(
    [[{ type: "response.incomplete" }], [delta, complete]],
    undefined,
    retry,
  );
  const [r3] = await incomplete.api.routes();
  await assert.rejects(incomplete.api.run({ route: r3, messages }), /incomplete response/);
});

test("the shared catalogue read belongs to no turn: stopping the turn that started it does not fail the next one", async () => {
  let time = 1_000_000,
    catalogRequests = 0,
    release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const api = createChatGPT({
    retry: { attempts: 0 },
    now: () => time,
    accounts: { list: async () => [account], accessToken: async () => "secret" },
    fetch: async (url, init) => {
      if (url.endsWith("/models")) {
        catalogRequests++;
        // The first read (route discovery) answers at once; the next one waits, and fails if its own signal is aborted.
        if (catalogRequests === 2)
          await Promise.race([
            gate,
            new Promise((_, reject) =>
              init.signal.addEventListener("abort", () => reject(init.signal.reason), {
                once: true,
              }),
            ),
          ]);
        return Response.json(models);
      }
      return stream([delta, complete]);
    },
  });
  const [route] = await api.routes();
  time += 31_000;
  const stopped = new AbortController();
  const first = api.run({ route, messages, signal: stopped.signal }),
    second = api.run({ route, messages });
  await new Promise((resolve) => setImmediate(resolve));
  stopped.abort(new Error("stopped by the user"));
  await assert.rejects(first, /stopped by the user/);
  release();
  // The second turn shared the read the first one started, and still gets its answer.
  assert.equal(await second, "done");
  assert.equal(catalogRequests, 2);
});

test("route discovery always reads the catalogue again, so a refresh reaches the service; turns reuse it", async () => {
  let catalogRequests = 0,
    list = models;
  const api = createChatGPT({
    retry: { attempts: 0 },
    accounts: { list: async () => [account], accessToken: async () => "secret" },
    fetch: async (url) => {
      if (url.endsWith("/models")) {
        catalogRequests++;
        return Response.json(list);
      }
      return stream([delta, complete]);
    },
  });
  const [route] = await api.routes();
  await api.run({ route, messages });
  assert.equal(catalogRequests, 1);
  // The service's list changed. A new discovery sees it at once, and so does the next turn.
  list = { models: [{ ...models.models[0], slug: "gpt-next", display_name: "Next" }] };
  assert.deepEqual(
    (await api.routes()).map((r) => r.model),
    ["gpt-next"],
  );
  assert.equal(catalogRequests, 2);
  await assert.rejects(
    api.run({ route, messages }),
    /no longer available|not available|unavailable|changed/i,
  );
  assert.equal(catalogRequests, 2);
});

test("limit metadata uses the outer HTTP status and only allowlisted provider data", async () => {
  const x = setup([
    Response.json(
      { error: { code: "rate_limit_exceeded", message: "private-message" }, id: "private-id" },
      { status: 429, headers: { "retry-after": "30", "x-private": "private-header" } },
    ),
    [
      {
        type: "response.failed",
        status: 429,
        response: {
          error: { code: "subscription_sharing_usage_limit_exceeded", message: "private-message" },
        },
      },
    ],
    Response.json(
      { error: { code: "private-code" } },
      { status: 429, headers: { "retry-after": "invalid" } },
    ),
  ]);
  const [route] = await x.api.routes();
  const before = Date.now() / 1000;
  for (const expected of [
    { code: "RATE_LIMITED", source: "http", status: 429, providerCode: "rate_limit_exceeded" },
    {
      code: "QUOTA_EXHAUSTED",
      source: "stream",
      status: 200,
      providerCode: "subscription_sharing_usage_limit_exceeded",
    },
    { code: "RATE_LIMITED", source: "http", status: 429 },
  ]) {
    await assert.rejects(x.api.run({ route, messages }), (error) => {
      for (const [key, value] of Object.entries(expected)) assert.equal(error[key], value);
      if (expected.source === "http" && expected.providerCode)
        assert(error.retryAt >= before + 30 && error.retryAt <= Date.now() / 1000 + 30);
      else assert.equal(error.retryAt, undefined);
      if (!expected.providerCode) assert.equal(error.providerCode, undefined);
      assert.doesNotMatch(JSON.stringify(error), /private/);
      return true;
    });
  }
});

test("passes prompt_cache_key when cacheKey is valid, falls back once on HTTP 400 rejection, and forwards via createTransport", async () => {
  const { createTransport } = await import("../src/index.ts");
  const rejected = Response.json(
    { error: { message: "Unknown parameter: prompt_cache_key" } },
    { status: 400 },
  );
  const x = setup([
    [delta, complete],
    [delta, complete],
    rejected,
    [delta, complete],
    [delta, complete],
  ]);
  const [route] = await x.api.routes();
  const transport = createTransport({
    chatgpt: x.api,
    claude: {
      routes: async () => [],
      run: async () => {
        throw Error("unexpected");
      },
    },
    antigravity: {
      routes: async () => [],
      run: async () => {
        throw Error("unexpected");
      },
    },
  });
  assert.equal(await transport.run({ route, messages, cacheKey: "abc123def456" }), "done");
  assert.equal(await x.api.run({ route, messages, cacheKey: "x".repeat(65) }), "done");
  const rounds = [];
  assert.equal(
    await x.api.run({ route, messages, cacheKey: "abc123def456", onRound: (r) => rounds.push(r) }),
    "done",
  );
  assert.equal(await x.api.run({ route, messages, cacheKey: "abc123def456" }), "done");
  const posts = x.requests
    .filter((r) => r.url.endsWith("/responses"))
    .map((r) => JSON.parse(r.init.body));
  assert.equal(posts.length, 5);
  assert.equal(posts[0].prompt_cache_key, "abc123def456");
  assert.equal("prompt_cache_key" in posts[1], false);
  assert.equal(posts[2].prompt_cache_key, "abc123def456");
  assert.equal("prompt_cache_key" in posts[3], false);
  assert.equal("prompt_cache_key" in posts[4], false);
  assert.equal(rounds[0].requestChars, JSON.stringify(posts[3]).length);

  // Unrelated 400 (even if its message mentions "cache") fails immediately without disabling promptCacheKey.
  const y = setup([
    Response.json(
      { error: { message: "invalid cache content", param: "input[1].content" } },
      { status: 400 },
    ),
    [delta, complete],
  ]);
  const [r2] = await y.api.routes();
  await assert.rejects(y.api.run({ route: r2, messages, cacheKey: "keep-key" }), /400/);
  assert.equal(y.requests.filter((r) => r.url.endsWith("/responses")).length, 1);
  assert.equal(await y.api.run({ route: r2, messages, cacheKey: "keep-key" }), "done");
  assert.equal(
    JSON.parse(y.requests.filter((r) => r.url.endsWith("/responses"))[1].init.body)
      .prompt_cache_key,
    "keep-key",
  );

  // Disconnecting during the first 400 aborts the retry before a second POST, and open sessions read the shared flag before POST.
  let connected = true,
    postCount = 0;
  const z = createChatGPT({
    retry: { attempts: 0 },
    accounts: { list: async () => [{ ...account, connected }], accessToken: async () => "secret" },
    fetch: async (url) => {
      if (url.endsWith("/models")) return Response.json(models);
      postCount++;
      connected = false;
      return Response.json(
        { error: { message: "Unknown parameter: prompt_cache_key" } },
        { status: 400 },
      );
    },
  });
  const [zr] = await z.routes();
  await assert.rejects(z.run({ route: zr, messages, cacheKey: "abc" }), /account changed/);
  assert.equal(postCount, 1);

  connected = true;
  let sharedPosts = 0;
  const parallel = createChatGPT({
    retry: { attempts: 0 },
    accounts: { list: async () => [account], accessToken: async () => "secret" },
    fetch: async (url, init) => {
      if (url.endsWith("/models")) return Response.json(models);
      sharedPosts++;
      if (JSON.parse(init.body).prompt_cache_key)
        return Response.json(
          { error: { message: "Unknown parameter: prompt_cache_key" } },
          { status: 400 },
        );
      return stream([delta, complete]);
    },
  });
  const [pr] = await parallel.routes();
  const s1 = await parallel.open({ route: pr, messages, cacheKey: "abc" });
  const s2 = await parallel.open({ route: pr, messages, cacheKey: "abc" });
  await s1.send({ final: false, onText: () => {} });
  assert.equal(sharedPosts, 2);
  await s2.send({ final: false, onText: () => {} });
  assert.equal(sharedPosts, 3);
});

test("emergency observation masking trims older function_call_output items while keeping encrypted reasoning and recent K=2 rounds intact", async () => {
  const reasoningItem = (id) => ({
    type: "response.output_item.done",
    item: { type: "reasoning", id: `rs-${id}`, encrypted_content: `enc-${id}` },
  });
  const doneUsage = (inputTokens) => ({
    type: "response.completed",
    response: { usage: { input_tokens: inputTokens, output_tokens: 10 } },
  });
  const x = setup([
    [reasoningItem("0"), call("m0"), doneUsage(500)],
    [reasoningItem("1"), call("m1"), doneUsage(2100)],
    [reasoningItem("2"), call("m2"), doneUsage(4200)],
    [reasoningItem("3"), call("m3"), doneUsage(2800)],
    [delta, doneUsage(3500)],
  ]);
  const [route] = await x.api.routes();
  const small = { ...route, contextWindow: 10_000 };
  let n = 0;
  x.tools.call = async () => ({
    content: `out-${++n}:` + "x".repeat(6000),
    isError: n === 1,
    spill: { path: `/tmp/spill/gpt-${n}.log`, bytes: 6010, lines: 1 },
  });
  assert.equal(await x.api.run({ route: small, messages, tools: x.tools }), "done");
  const lastBody = JSON.parse(
    x.requests.filter((r) => r.url.endsWith("/responses")).at(-1).init.body,
  );
  const outputs = lastBody.input.filter((i) => i.type === "function_call_output");
  assert.deepEqual(
    outputs.map((o) => o.call_id),
    ["m0", "m1", "m2", "m3"],
  );
  assert.equal(JSON.parse(outputs[0].output).isError, true);
  assert.match(
    JSON.parse(outputs[0].output).content,
    /^\[Output of bash \(m0, \d+ chars, error\) masked to save context; full output \(6010 B, 1 lines\) at \/tmp\/spill\/gpt-1\.log\.\]$/,
  );
  assert.match(
    JSON.parse(outputs[1].output).content,
    /^\[Output of bash \(m1, \d+ chars\) masked to save context; full output \(6010 B, 1 lines\) at \/tmp\/spill\/gpt-2\.log\.\]$/,
  );
  assert.match(JSON.parse(outputs[2].output).content, /^out-3:x+/);
  assert.match(JSON.parse(outputs[3].output).content, /^out-4:x+/);
  assert.deepEqual(
    lastBody.input.filter((i) => i.type === "reasoning").map((i) => i.encrypted_content),
    ["enc-0", "enc-1", "enc-2", "enc-3"],
  );
});

test("mid-turn steer appends user items after function_call_output while preserving prompt_cache_key and masking indices", async () => {
  const x = setup([
    [call("s0"), complete],
    [call("s1"), complete],
    [delta, complete],
  ]);
  const [route] = await x.api.routes();
  let polls = 0;
  const out = await x.api.run({
    route,
    messages,
    tools: x.tools,
    systemChannel: true,
    cacheKey: "chat-cache-key",
    pollSteering: () => (++polls === 1 ? ["steer to file B"] : []),
  });
  assert.equal(out, "done");
  const posts = bodies(x);
  assert.equal(posts.length, 3);
  assert.equal(posts[1].prompt_cache_key, "chat-cache-key");
  assert.deepEqual(posts[1].input.slice(-2), [
    {
      type: "function_call_output",
      call_id: "s0",
      output: JSON.stringify({ content: "ok", isError: false }),
    },
    { role: "user", content: "steer to file B" },
  ]);
  // Steer between rounds does not shift resultBatches item indices during observation masking.
  const session = await x.api.open({ route, messages, tools: x.tools });
  session.results(
    [
      {
        call: { id: "m0", name: "bash", arguments: {} },
        content: "q".repeat(5000),
        isError: false,
      },
    ],
    { checkpoint: false },
  );
  assert.ok((session.steer(["mid steer"]) ?? 0) > 0);
  session.results(
    [
      {
        call: { id: "m1", name: "bash", arguments: {} },
        content: "q".repeat(5000),
        isError: false,
      },
    ],
    { checkpoint: false },
  );
  const est = session.maskableChars(1);
  assert.ok(est > 0);
  assert.equal(session.maskObservations(1), est);
  assert.equal(session.maskableChars(1), 0);
});

const NOTE = HOST_NOTE_LABEL + "the user closed your browser tab.";
test("a host note from the engine reaches ChatGPT as a user item after the function output, as the engine gave it", async () => {
  const x = setup([
    [call("n0"), complete],
    [delta, complete],
  ]);
  const [route] = await x.api.routes();
  let polls = 0;
  const out = await x.api.run({
    route,
    messages,
    tools: x.tools,
    systemChannel: true,
    pollSteering: () => (++polls === 1 ? [NOTE] : []),
  });
  assert.equal(out, "done");
  const posts = bodies(x);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1].input.at(-1), { role: "user", content: NOTE });
  assert.equal(posts[1].input.at(-2).type, "function_call_output");
});

test("only max_output_tokens incomplete responses are output caps and capped calls never execute", async () => {
  for (const reason of ["max_output_tokens", "content_filter"]) {
    const x = setup([
      [
        call("a"),
        {
          type: "response.incomplete",
          response: {
            incomplete_details: { reason },
            usage: { input_tokens: 12, output_tokens: 3 },
          },
        },
      ],
      [delta, complete],
    ]);
    const [route] = await x.api.routes();
    if (reason === "max_output_tokens")
      assert.equal(await x.api.run({ route, messages, tools: x.tools }), "done");
    else
      await assert.rejects(
        x.api.run({ route, messages, tools: x.tools }),
        (error) => error.code !== "OUTPUT_LIMIT",
      );
    assert.equal(x.calls.length, 0);
  }
});

test("capped native response carries only completed encrypted reasoning before recovery cue", async () => {
  const reasoning = {
    type: "response.output_item.done",
    item: {
      type: "reasoning",
      id: "rs-cap",
      encrypted_content: "opaque",
      content: [{ type: "reasoning_text", text: "secret plaintext" }],
    },
  };
  const incomplete = {
    type: "response.incomplete",
    response: { incomplete_details: { reason: "max_output_tokens" } },
  };
  const x = setup([
    [call("done"), complete],
    [
      reasoning,
      {
        type: "response.output_item.done",
        item: { type: "reasoning", encrypted_content: "unfinished", status: "incomplete" },
      },
      call("partial", "{"),
      incomplete,
    ],
    [delta, complete],
  ]);
  const [route] = await x.api.routes();
  assert.equal(await x.api.run({ route, messages, tools: x.tools }), "done");
  assert.deepEqual(
    x.calls.map((c) => c.id),
    ["done"],
  );
  const posts = x.requests
    .filter((r) => r.url.endsWith("/responses"))
    .map((r) => JSON.parse(r.init.body));
  assert.deepEqual(posts[2].input.at(-2), {
    type: "reasoning",
    id: "rs-cap",
    encrypted_content: "opaque",
    summary: [],
  });
  assert.match(posts[2].input.at(-1).content, /No tools from it ran/);
  assert.ok(!posts[2].input.some((i) => i.call_id === "partial"));
});

test("capped native reasoning without an ID is omitted while recovery continues", async () => {
  const incomplete = {
    type: "response.incomplete",
    response: { incomplete_details: { reason: "max_output_tokens" } },
  };
  const x = setup([
    [call("done"), complete],
    [
      {
        type: "response.output_item.done",
        item: { type: "reasoning", encrypted_content: "missing" },
      },
      {
        type: "response.output_item.done",
        item: { type: "reasoning", id: "  ", encrypted_content: "blank" },
      },
      incomplete,
    ],
    [delta, complete],
  ]);
  const [route] = await x.api.routes();
  assert.equal(await x.api.run({ route, messages, tools: x.tools }), "done");
  const posts = x.requests
    .filter((r) => r.url.endsWith("/responses"))
    .map((r) => JSON.parse(r.init.body));
  assert.ok(!posts[2].input.some((i) => i.type === "reasoning"));
  assert.match(posts[2].input.at(-1).content, /No tools from it ran/);
  assert.deepEqual(
    x.calls.map((c) => c.id),
    ["done"],
  );
});

test("native recovery keeps visible text and drops rejected opaque reasoning independently of cache compatibility", async () => {
  for (const failures of [[400], ["cache"], ["cache", 400], [400, "cache"]]) {
    const opaque = {
      type: "response.output_item.done",
      item: { type: "reasoning", id: "rs", encrypted_content: "cipher" },
    };
    const cap = {
      type: "response.incomplete",
      response: { incomplete_details: { reason: "max_output_tokens" } },
    };
    const rejects = failures.map((kind) =>
      Response.json(
        {
          error: {
            message: kind === "cache" ? "prompt_cache_key unsupported" : "invalid reasoning",
          },
        },
        { status: 400 },
      ),
    );
    const x = setup([
      [
        { type: "response.output_text.delta", delta: "partial " },
        opaque,
        call("partial", "{"),
        cap,
      ],
      ...rejects,
      [delta, complete],
    ]);
    const [route] = await x.api.routes();
    assert.equal(
      await x.api.run({ route, messages, tools: x.tools, cacheKey: "key" }),
      "partial done",
    );
    const posts = bodies(x);
    const last = posts.at(-1);
    assert.ok(last.input.some((item) => item.role === "assistant" && item.content === "partial "));
    assert.equal(
      last.input.some((item) => item.type === "reasoning"),
      !failures.includes(400),
    );
    assert.equal(!!last.prompt_cache_key, !failures.includes("cache"));
    assert.ok(!last.input.some((item) => item.call_id === "partial"));
    assert.equal(x.calls.length, 0);
  }
});

test("native cap replays visible text without valid encrypted reasoning, and does not retry non-400 failures", async () => {
  const cap = {
    type: "response.incomplete",
    response: { incomplete_details: { reason: "max_output_tokens" } },
  };
  for (const status of [200, 500]) {
    const x = setup([
      [
        { type: "response.output_text.delta", delta: "part" },
        {
          type: "response.output_item.done",
          item: { type: "reasoning", id: "", encrypted_content: "invalid" },
        },
        cap,
      ],
      status === 200 ? [delta, complete] : Response.json({}, { status }),
    ]);
    const [route] = await x.api.routes();
    if (status === 200) {
      assert.equal(await x.api.run({ route, messages, tools: x.tools }), "partdone");
      const post = bodies(x)[1];
      assert.deepEqual(post.input.at(-2), { role: "assistant", content: "part" });
      assert.ok(!post.input.some((item) => item.type === "reasoning"));
    } else {
      await assert.rejects(x.api.run({ route, messages, tools: x.tools }));
      assert.equal(bodies(x).length, 2);
    }
  }
});

test("native cap without tools remains an output limit", async () => {
  const x = setup([
    [
      {
        type: "response.incomplete",
        response: { incomplete_details: { reason: "max_output_tokens" } },
      },
    ],
  ]);
  const [route] = await x.api.routes();
  await assert.rejects(x.api.run({ route, messages }), { code: "OUTPUT_LIMIT" });
  assert.equal(bodies(x).length, 1);
});

test("native transient failure retains pending opaque fallback for the retry", async () => {
  const opaque = {
    type: "response.output_item.done",
    item: { type: "reasoning", id: "rs", encrypted_content: "cipher" },
  };
  const cap = {
    type: "response.incomplete",
    response: { incomplete_details: { reason: "max_output_tokens" } },
  };
  const x = setup(
    [
      [{ type: "response.output_text.delta", delta: "part" }, opaque, cap],
      Response.json({}, { status: 503 }),
      Response.json({}, { status: 400 }),
      [delta, complete],
    ],
    undefined,
    { attempts: 1, delayMs: () => 0 },
  );
  const [route] = await x.api.routes();
  assert.equal(await x.api.run({ route, messages, tools: x.tools }), "partdone");
  const posts = bodies(x);
  assert.equal(posts.length, 4);
  assert.ok(posts[2].input.some((item) => item.type === "reasoning"));
  assert.ok(!posts[3].input.some((item) => item.type === "reasoning"));
  assert.deepEqual(posts[3].input.at(-2), { role: "assistant", content: "part" });
  assert.match(posts[3].input.at(-1).content, /No tools from it ran/);
});

test("native interrupted recovery stream retains opaque fallback for a later 400", async () => {
  const opaque = {
    type: "response.output_item.done",
    item: { type: "reasoning", id: "rs", encrypted_content: "cipher" },
  };
  const cap = {
    type: "response.incomplete",
    response: { incomplete_details: { reason: "max_output_tokens" } },
  };
  const x = setup(
    [[opaque, cap], [], Response.json({}, { status: 400 }), [delta, complete]],
    undefined,
    { attempts: 1, delayMs: () => 0 },
  );
  const [route] = await x.api.routes();
  assert.equal(await x.api.run({ route, messages, tools: x.tools }), "done");
  const posts = bodies(x);
  assert.equal(posts.length, 4);
  assert.ok(posts[2].input.some((item) => item.type === "reasoning"));
  assert.ok(!posts[3].input.some((item) => item.type === "reasoning"));
});

// ---- Pages of a v2 skill_read are retained: proactive masking keeps them, and an exhausted context masks them last ----

/** The definitions a v2 profile offers, from the production registry: skill_read at contract version 2, and bash. */
const production = new ToolRegistry()
  .register("bash", { id: "test-bash", version: "1", execute() {} })
  .register("skill_read", {
    id: "jai-workspace-skill",
    version: "2",
    contractVersion: "2",
    execute() {},
  })
  .snapshot()
  .map((binding) => binding.definition);
const skillCall = (id, args) => ({
  type: "response.output_item.done",
  item: {
    type: "function_call",
    namespace: "jai",
    call_id: id,
    name: "skill_read",
    arguments: JSON.stringify(args),
  },
});
/** One page of a long procedure, as the production reader serializes it, within 16,000 characters. */
const skillPage = (i, last, size = 15_700) =>
  JSON.stringify({
    name: "demo",
    source: "/skills/demo/SKILL.md",
    path: "SKILL.md",
    kind: "procedure",
    scope: "project",
    revision: "r",
    text: `page ${i} ` + "x".repeat(size),
    next_cursor: last ? null : `cursor-${i + 1}`,
  });
const pageArgs = (i) => (i ? { name: "demo", cursor: `cursor-${i}` } : { name: "demo" });
const outputsOf = (body) =>
  body.input
    .filter((item) => item.type === "function_call_output")
    .map((item) => ({ id: item.call_id, ...JSON.parse(item.output) }));
const stubOf = (id, content) =>
  `[Output of skill_read (${id}, ${content.length} chars) masked to save context.]`;

test("the production v2 skill_read definition carries retain, and bash does not", () => {
  assert.deepEqual(
    production.map((d) => [d.name, d.retain]),
    [
      ["bash", undefined],
      ["skill_read", true],
    ],
  );
});

test("nine 16,000-character pages at a 100,000-token window stay whole through the bash rounds that follow them", async () => {
  const pages = 9;
  const x = setup([
    ...Array.from({ length: pages }, (_, i) => [skillCall(`p${i}`, pageArgs(i)), complete]),
    ...Array.from({ length: 6 }, (_, i) => [call(`b${i}`), complete]),
    [delta, complete],
  ]);
  x.tools = {
    definitions: production,
    call: async (c) =>
      c.name === "skill_read"
        ? { content: skillPage(Number(c.id.slice(1)), c.id === `p${pages - 1}`), isError: false }
        : { content: "ok", isError: false },
  };
  const [route] = await x.api.routes();
  assert.equal(
    await x.api.run({ route: { ...route, contextWindow: 100_000 }, messages, tools: x.tools }),
    "done",
  );
  const posts = bodies(x);
  assert.equal(posts.length, pages + 6 + 1);
  for (const [at, post] of [
    [pages + 3, posts[pages + 3]],
    [posts.length - 1, posts.at(-1)],
  ]) {
    const outputs = outputsOf(post).filter((o) => o.id.startsWith("p"));
    assert.equal(outputs.length, pages, `request ${at + 1}`);
    outputs.forEach((o, i) =>
      assert.equal(o.content, skillPage(i, i === pages - 1), `page ${i} in request ${at + 1}`),
    );
  }
  assert.ok(!JSON.stringify(posts.at(-1).input).includes("masked to save context"));
});

test("keepRetained leaves a retained result alone and counts none of it; without it the result is masked with the stub any result gets, which never changes", async () => {
  const x = setup(Array.from({ length: 4 }, () => [delta, complete]));
  const [route] = await x.api.routes();
  const session = await x.api.open({ route, messages, tools: x.tools });
  const entry = (id, name, retain) => ({
    call: { id, name, arguments: {} },
    content: `${id} ` + "q".repeat(5000),
    isError: false,
    ...(retain ? { retain: true } : {}),
  });
  const gain = (r) =>
    JSON.stringify({ content: r.content, isError: false }).length -
    JSON.stringify({
      content: formatMaskedToolResult({ name: r.call.name, callId: r.call.id, content: r.content }),
      isError: false,
    }).length;
  // A result is retained because its call said so, not because of its tool's name: the same tool without the flag (version 1) is masked as ever.
  const page = entry("page", "skill_read", true),
    v1 = entry("v1", "skill_read"),
    recent = entry("recent", "bash");
  session.results([page, v1], { checkpoint: false });
  session.results([recent], { checkpoint: false });
  assert.equal(session.maskableChars(1, { keepRetained: true }), gain(v1));
  assert.equal(session.maskableChars(1), gain(page) + gain(v1));
  assert.equal(session.maskObservations(1, { keepRetained: true }), gain(v1));
  assert.equal(session.maskableChars(1, { keepRetained: true }), 0);
  await session.send({ final: false, onText: () => {} });
  let sent = Object.fromEntries(outputsOf(bodies(x).at(-1)).map((o) => [o.id, o.content]));
  assert.equal(sent.page, page.content);
  assert.equal(sent.v1, stubOf("v1", v1.content));
  // An exhausted context masks it as well, as any result is, and the stub is the same text in every later request.
  assert.equal(session.maskObservations(1), gain(page));
  assert.equal(session.maskObservations(1), 0);
  await session.send({ final: false, onText: () => {} });
  await session.send({ final: false, onText: () => {} });
  const stubs = bodies(x)
    .slice(-2)
    .map((post) => outputsOf(post).find((o) => o.id === "page").content);
  assert.deepEqual(stubs, [stubOf("page", page.content), stubOf("page", page.content)]);
  assert.equal(outputsOf(bodies(x).at(-1)).find((o) => o.id === "recent").content, recent.content);
});

/**
 * A two-page skill read three times at a 10,000-token window (the soft budget is 26,000 units): p0 and p1 are the first read, p2 and p3 the second,
 * p4 and p5 the third, in which the window fills, and bash rounds follow. The provider counts four characters per token.
 */
async function pagesFill() {
  const reasoning = (id) => ({
    type: "response.output_item.done",
    item: { type: "reasoning", id: `rs-${id}`, encrypted_content: `enc-${id}` },
  });
  const usage = (inputTokens) => ({
    type: "response.completed",
    response: { usage: { input_tokens: inputTokens, output_tokens: 10 } },
  });
  const x = setup([
    ...Array.from({ length: 6 }, (_, i) => [
      reasoning(String(i)),
      skillCall(`p${i}`, pageArgs(i % 2)),
      usage(500 + 1025 * i),
    ]),
    [call("b0"), usage(3300)],
    [call("b1"), usage(3350)],
    [delta, usage(3500)],
  ]);
  x.tools = {
    definitions: production,
    call: async (c) =>
      c.name === "bash"
        ? { content: "ok", isError: false }
        : { content: skillPage(Number(c.id.slice(1)) % 2, false, 4000), isError: false },
  };
  const [route] = await x.api.routes();
  assert.equal(
    await x.api.run({ route: { ...route, contextWindow: 10_000 }, messages, tools: x.tools }),
    "done",
  );
  return bodies(x);
}

test("an exhausted context still recovers by masking retained pages, with the stub any result gets, and the same text goes out in every later request", async () => {
  const posts = await pagesFill();
  const page = (i) => skillPage(i % 2, false, 4000);
  const outputs = outputsOf(posts.at(-1));
  assert.deepEqual(
    outputs.map((o) => o.id),
    ["p0", "p1", "p2", "p3", "p4", "p5", "b0", "b1"],
  );
  // Everything older than the kept rounds is masked, the pages included; the newest pages are what the model reads: whole.
  assert.deepEqual(
    outputs.slice(0, 4).map((o) => o.content),
    [0, 1, 2, 3].map((i) => stubOf(`p${i}`, page(i))),
  );
  assert.ok(outputs.slice(4, 6).every((o) => o.content.startsWith('{"name":"demo",')));
  // Once masked, a stub is not rewritten.
  const masked = posts.filter((post) =>
    outputsOf(post).some((o) => o.content.startsWith("[Output of skill_read")),
  );
  assert.ok(masked.length >= 3, `${masked.length} requests carry a stub`);
  for (const post of masked.slice(1)) {
    const stubs = outputsOf(post).filter((o) => o.content.startsWith("[Output of skill_read"));
    assert.deepEqual(
      stubs.slice(0, 4).map((o) => o.content),
      [0, 1, 2, 3].map((i) => stubOf(`p${i}`, page(i))),
    );
  }
});

/** A 12-page skill (190,000 characters, more than the 20,000-token window's budget holds) read page by page, answering after the last page. */
async function readTheSkill() {
  const pagesInSkill = 12;
  let next = 0;
  const requests = [],
    pagesRead = [];
  const respond = (body) => {
    if (body.tool_choice === "none")
      return [
        { type: "response.output_text.delta", delta: "Checkpoint: the skill is half read." },
        complete,
      ];
    if (next === pagesInSkill)
      return [{ type: "response.output_text.delta", delta: "Read it all." }, complete];
    return [skillCall(`p${next}`, pageArgs(next++)), complete];
  };
  const api = createChatGPT({
    retry: { attempts: 0 },
    accounts: { list: async () => [account], accessToken: async () => "secret" },
    fetch: async (url, init) => {
      if (url.endsWith("/models")) return Response.json(models);
      requests.push(JSON.parse(init.body));
      return stream(respond(requests.at(-1)));
    },
  });
  const [route] = await api.routes();
  const tools = {
    definitions: production,
    call: async (c) => {
      const at = c.arguments.cursor ? Number(c.arguments.cursor.slice("cursor-".length)) : 0;
      pagesRead.push(at);
      return { content: skillPage(at, at === pagesInSkill - 1), isError: false };
    },
  };
  const out = await api.run({ route: { ...route, contextWindow: 20_000 }, messages, tools });
  return { out, requests, pagesInSkill, pagesRead };
}

test("a read too big for the window is read to the end, as on main: every page arrives and the pages that fell out are masked plainly", async () => {
  const { out, requests, pagesInSkill, pagesRead } = await readTheSkill();
  assert.equal(out, "Read it all.");
  assert.deepEqual(
    pagesRead,
    Array.from({ length: pagesInSkill }, (_, i) => i),
  );
  assert.equal(requests.at(-1).tool_choice, "auto");
  // Masked on the way, over and over as the window filled, with the plain stub, each unchanged once sent.
  const stubbed = outputsOf(requests.at(-1)).filter((o) =>
    o.content.startsWith("[Output of skill_read"),
  );
  assert.ok(stubbed.length >= 6, `${stubbed.length} pages masked`);
  assert.ok(
    stubbed.every((o) =>
      /^\[Output of skill_read \(p\d+, \d+ chars\) masked to save context\.\]$/.test(o.content),
    ),
  );
  const texts = new Map();
  for (const post of requests)
    for (const o of outputsOf(post).filter((o) => o.content.startsWith("[Output of skill_read"))) {
      assert.equal(texts.get(o.id) ?? o.content, o.content, `${o.id} changed between requests`);
      texts.set(o.id, o.content);
    }
});

// A request refused with 401 asks the accounts for a token again, naming the one it refused, and is sent once more.
const EXPIRED = "ChatGPT sign-in expired. Reconnect in Settings.";
const refused = () => Response.json({ error: { message: "private" } }, { status: 401 });
const bearer = (request) => request.init.headers.Authorization;
// `token(options, call)` is what the accounts hand out: options is `{ rejected }` after a refusal and undefined otherwise.
function refusing({
  responses = [],
  catalogs = [],
  token = () => "old",
  current = () => account,
  sleep,
  onFetch = () => {},
  retry = { attempts: 0 },
} = {}) {
  const requests = [],
    tokens = [],
    sleeps = [],
    events = [];
  const api = createChatGPT({
    retry,
    sleep:
      sleep ??
      (async (ms, signal) => {
        events.push("sleep");
        sleeps.push({ ms, signal });
      }),
    accounts: {
      list: async () => [current()],
      accessToken: async (id, expected, signal, options) => {
        assert.equal(id, account.id);
        assert.equal(expected.subject, account.subject);
        events.push("token");
        tokens.push({ signal, options });
        return token(options, tokens.length);
      },
    },
    fetch: async (url, init) => {
      const catalog = url.endsWith("/models");
      events.push(catalog ? "models" : "send");
      requests.push({ url, init });
      onFetch(url);
      const next = (catalog ? catalogs : responses).shift();
      if (next instanceof Response) return next;
      return next ? stream(next) : catalog ? Response.json(models) : assert.fail("no reply");
    },
  });
  return {
    api,
    requests,
    tokens,
    sleeps,
    events,
    sent: () => requests.filter((r) => r.url.endsWith("/responses")),
    // Discovery reads the catalogue and takes a token; what the tests count starts after it.
    async route() {
      const [route] = await api.routes();
      for (const list of [requests, tokens, sleeps, events]) list.length = 0;
      return route;
    },
  };
}
// The accounts hand out "old" until a refusal is reported, and the renewed token after it.
const renewing = () => {
  let renewed = false;
  return (options) => {
    if (options) renewed = true;
    return renewed ? "new" : "old";
  };
};
const noop = () => {};

test("a request refused with 401 is sent once more with a renewed token", async () => {
  const x = refusing({ responses: [refused(), [delta, complete]], token: renewing() });
  const route = await x.route();
  const session = await x.api.open({ route, messages });
  let text = "",
    onRequest = 0;
  const outcome = await session.send({
    final: false,
    onText: (t) => (text += t),
    onRequest: () => onRequest++,
  });
  assert.equal(text, "done");
  assert.deepEqual(outcome.calls, []);
  assert.equal(x.sent().length, 2);
  assert.equal(bearer(x.sent()[0]), "Bearer old");
  assert.equal(bearer(x.sent()[1]), "Bearer new");
  assert.equal(x.sent()[1].init.body, x.sent()[0].init.body);
  assert.equal(onRequest, 2);
  assert.deepEqual(
    x.tokens.map((t) => t.options),
    [undefined, { rejected: "old" }],
  );
  assert.deepEqual(x.sleeps, []);
});

test("with the same token back, because a renewal is not allowed yet, the request waits and is sent once more", async () => {
  const x = refusing({ responses: [refused(), [delta, complete]], token: () => "same" });
  const route = await x.route();
  const session = await x.api.open({ route, messages });
  await session.send({ final: false, onText: noop });
  assert.deepEqual(x.events, ["token", "send", "token", "sleep", "send"]);
  assert.deepEqual(
    x.sleeps.map((s) => s.ms),
    [1000],
  );
  assert.deepEqual(
    x.tokens.map((t) => t.options),
    [undefined, { rejected: "same" }],
  );
  assert.equal(bearer(x.sent()[1]), "Bearer same");
});

test("a second 401 ends the request with the same message after exactly two sends, and nothing sends it again", async () => {
  for (const tokens of [renewing, () => () => "same"]) {
    const x = refusing({
      responses: [refused(), refused(), [delta, complete]],
      token: tokens(),
      retry: { attempts: 2, delayMs: () => 0 },
    });
    await assert.rejects(
      x.api.run({ route: await x.route(), messages }),
      (error) =>
        error.message === EXPIRED && error.transient !== true && error.code === "KEY_REJECTED",
    );
    assert.equal(x.sent().length, 2);
    assert.equal(x.tokens.length, 2);
    const y = refusing({ responses: [refused(), refused()], token: tokens() });
    const session = await y.api.open({ route: await y.route(), messages });
    let onRequest = 0;
    await assert.rejects(
      session.send({ final: false, onText: noop, onRequest: () => onRequest++ }),
      { message: EXPIRED },
    );
    assert.equal(onRequest, 2);
  }
});

test("each request of a turn has its own retry", async () => {
  const x = refusing({
    responses: [[call("c1"), complete], refused(), [delta, complete]],
    token: renewing(),
  });
  const tools = {
    definitions: [
      {
        name: "bash",
        description: "Run",
        inputSchema: { type: "object", properties: { command: { type: "string" } } },
      },
    ],
    call: async () => ({ content: "ok", isError: false }),
  };
  assert.equal(await x.api.run({ route: await x.route(), messages, tools }), "done");
  assert.deepEqual(
    x.sent().map((r) => bearer(r)),
    ["Bearer old", "Bearer old", "Bearer new"],
  );
});

test("only one request is added for a 401, also next to the retry that drops a rejected prompt_cache_key", async () => {
  const rejectedKey = () =>
    Response.json({ error: { message: "Unknown parameter: prompt_cache_key" } }, { status: 400 });
  const send = async (responses) => {
    const x = refusing({ responses, token: renewing() });
    const session = await x.api.open({ route: await x.route(), messages, cacheKey: "abc123" });
    let text = "";
    const result = await session.send({ final: false, onText: (t) => (text += t) }).then(
      () => text,
      (error) => error.message,
    );
    return { x, result };
  };
  // 400, then the 401 of the retry: sent again once, with a renewed token and still no cache key.
  const a = await send([rejectedKey(), refused(), [delta, complete]]);
  assert.equal(a.result, "done");
  assert.deepEqual(
    a.x.sent().map((r) => [bearer(r), "prompt_cache_key" in JSON.parse(r.init.body)]),
    [
      ["Bearer old", true],
      ["Bearer old", false],
      ["Bearer new", false],
    ],
  );
  // 401, then the 400 of the renewed send: the key is dropped and the request goes out a third time.
  const b = await send([refused(), rejectedKey(), [delta, complete]]);
  assert.equal(b.result, "done");
  assert.deepEqual(
    b.x.sent().map((r) => [bearer(r), "prompt_cache_key" in JSON.parse(r.init.body)]),
    [
      ["Bearer old", true],
      ["Bearer new", true],
      ["Bearer new", false],
    ],
  );
  // Two 401s in one request are still one retry: the second ends it, as it did before.
  const c = await send([refused(), rejectedKey(), refused(), [delta, complete]]);
  assert.equal(c.result, EXPIRED);
  assert.equal(c.x.sent().length, 3);
});

test("a renewal that fails ends the request with its error and sends nothing more", async () => {
  const x = refusing({
    responses: [refused(), [delta, complete]],
    token: (options) => {
      if (options)
        throw Object.assign(new Error("ChatGPT sign-in needs to be renewed."), {
          code: "invalid_grant",
        });
      return "old";
    },
  });
  const session = await x.api.open({ route: await x.route(), messages });
  await assert.rejects(session.send({ final: false, onText: noop }), {
    message: "ChatGPT sign-in needs to be renewed.",
    code: "invalid_grant",
  });
  assert.equal(x.sent().length, 1);
});

test("the account is checked again before the second send, also after the wait", async () => {
  // Changed while the first send was out: the second token is never asked for.
  let revision = 1;
  const early = refusing({
    responses: [refused(), [delta, complete]],
    current: () => ({ ...account, revision }),
    onFetch: (url) => url.endsWith("/responses") && (revision = 2),
  });
  const first = await early.api.open({ route: await early.route(), messages });
  await assert.rejects(first.send({ final: false, onText: noop }), /account changed/);
  assert.equal(early.sent().length, 1);
  assert.equal(early.tokens.length, 1);

  // Changed during the wait: the request is not sent.
  revision = 1;
  const waiting = refusing({
    responses: [refused(), [delta, complete]],
    token: () => "same",
    current: () => ({ ...account, revision }),
    sleep: async () => {
      revision = 2;
    },
  });
  const later = await waiting.api.open({ route: await waiting.route(), messages });
  await assert.rejects(later.send({ final: false, onText: noop }), /account changed/);
  assert.equal(waiting.sent().length, 1);
});

test("a stop during the wait ends the request before the second send", async () => {
  // The wait is given the request's own signal.
  let entered;
  const inWait = new Promise((resolve) => (entered = resolve));
  const given = refusing({
    responses: [refused(), [delta, complete]],
    token: () => "same",
    sleep: (_ms, signal) =>
      new Promise((_resolve, reject) => {
        entered();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  });
  const controller = new AbortController();
  const session = await given.api.open({
    route: await given.route(),
    messages,
    signal: controller.signal,
  });
  const pending = session.send({ final: false, onText: noop });
  await Promise.race([inWait, pending.catch(noop)]);
  controller.abort(new Error("stopped"));
  await assert.rejects(pending, { message: "stopped" });
  assert.equal(given.sent().length, 1);

  // The wait that is used when none is given ends with the stop, too, without running its second.
  let posts = 0;
  const real = createChatGPT({
    retry: { attempts: 0 },
    accounts: { list: async () => [account], accessToken: async () => "same" },
    fetch: async (url) => {
      if (url.endsWith("/models")) return Response.json(models);
      posts++;
      return refused();
    },
  });
  const stop = new AbortController();
  const [route] = await real.routes();
  const open = await real.open({ route, messages, signal: stop.signal });
  const started = Date.now();
  setTimeout(() => stop.abort(new Error("stopped")), 10);
  await assert.rejects(open.send({ final: false, onText: noop }), { message: "stopped" });
  assert.ok(Date.now() - started < 900, "the stop ended the wait");
  assert.equal(posts, 1);
});

test("a 401 inside a stream is a failure: output may have started, so it is not sent again", async () => {
  const x = refusing({
    responses: [[{ type: "error", status: 401 }], [delta, complete]],
    token: renewing(),
  });
  const session = await x.api.open({ route: await x.route(), messages });
  await assert.rejects(session.send({ final: false, onText: noop }), { message: EXPIRED });
  assert.equal(x.sent().length, 1);
  assert.deepEqual(
    x.tokens.map((t) => t.options),
    [undefined],
  );
});

test("other refusals are not sent again", async () => {
  for (const status of [403, 400, 404]) {
    const x = refusing({
      responses: [Response.json({ error: { message: "no" } }, { status }), [delta, complete]],
    });
    const session = await x.api.open({ route: await x.route(), messages });
    await assert.rejects(session.send({ final: false, onText: noop }), (error) => {
      assert.equal(error.message, `ChatGPT request failed (${status})`);
      assert.equal(error.code, status === 403 ? "ACCESS_DENIED" : undefined);
      return true;
    });
    assert.equal(x.sent().length, 1);
    assert.equal(x.tokens.length, 1);
  }
});

test("the model catalogue is read again after a 401, with a renewed token, inside its own deadline", async () => {
  const x = refusing({ catalogs: [refused(), Response.json(models)], token: renewing() });
  const routes = await x.api.routes();
  assert.equal(routes.length, 1);
  assert.deepEqual(
    x.requests.map((r) => [r.url.endsWith("/models"), bearer(r)]),
    [
      [true, "Bearer old"],
      [true, "Bearer new"],
    ],
  );
  assert.deepEqual(
    x.tokens.map((t) => t.options),
    [undefined, { rejected: "old" }],
  );

  // The same token back: it waits first, on the catalogue's deadline, and the account is checked again.
  const same = refusing({ catalogs: [refused(), Response.json(models)], token: () => "same" });
  assert.equal((await same.api.routes()).length, 1);
  assert.deepEqual(same.events, ["token", "models", "token", "sleep", "models"]);
  assert.equal(same.sleeps[0].ms, 1000);
  assert.ok(same.sleeps[0].signal instanceof AbortSignal);
  assert.equal(same.sleeps[0].signal, same.tokens[1].signal);

  // A second 401 is the same failure as before, after exactly two reads.
  const twice = refusing({ catalogs: [refused(), refused()], token: renewing() });
  await assert.rejects(twice.api.routes(), { message: EXPIRED });
  assert.equal(twice.requests.length, 2);
});

// The real accounts on a temporary folder, with the adapter on the same scripted fetch: nothing else is reached.
// `responses(n)` answers the n-th request to /responses; `tokens()` answers the token endpoint. The made-up tokens are "current",
// "refresh", "renewed" and "rotated". With 30 minutes of life left, the saved token is renewed only because of a refusal.
async function until(ready, what) {
  for (
    const by = Date.now() + 20_000;
    !(await ready());
    await new Promise((r) => setTimeout(r, 10))
  )
    assert.ok(Date.now() < by, `${what} did not come`);
}
const NOW = 10_000_000;
const discovery = {
  issuer: "https://auth.openai.com",
  authorization_endpoint: "https://auth.openai.com/authorize",
  token_endpoint: "https://auth.openai.com/token",
  jwks_uri: "https://auth.openai.com/keys",
};
const renewed = () =>
  Response.json({
    access_token: "renewed",
    refresh_token: "rotated",
    expires_in: 3600,
    scope: "chatgpt.tokens.use.direct",
  });
async function onRealAccounts(
  {
    patch = {},
    responses,
    tokens = renewed,
    catalogs = () => Response.json(models),
    discover = true,
    retry = { attempts: 0 },
  },
  fn,
) {
  const home = await mkdtemp(join(tmpdir(), "jai-chatgpt-401-"));
  try {
    const file = join(home, "openai-oauth.json");
    await writeFile(
      file,
      JSON.stringify({
        revision: 1,
        active: account.id,
        preferred: account.id,
        accounts: [
          {
            id: account.id,
            subject: account.subject,
            label: account.label,
            accessToken: "current",
            refreshToken: "refresh",
            expiresAt: NOW + 1_800_000,
            earliestRefreshAt: NOW - 1000,
            scopes: ["chatgpt.tokens.use.direct"],
            ...patch,
          },
        ],
      }),
    );
    const before = await readFile(file, "utf8");
    const seen = { sent: [], tokenRequests: 0, catalogReads: 0, waits: [] };
    const fetch = async (url, init) => {
      if (url.endsWith("/openid-configuration")) return Response.json(discovery);
      if (url === discovery.token_endpoint) {
        seen.tokenRequests++;
        return tokens(init);
      }
      if (url.endsWith("/models")) return catalogs(seen.catalogReads++);
      if (url.endsWith("/responses")) {
        seen.sent.push({ auth: init.headers.Authorization, body: JSON.parse(init.body) });
        const next = responses(seen.sent.length - 1);
        return next instanceof Response ? next : stream(next);
      }
      return assert.fail(`unexpected request to ${new URL(url).origin}`);
    };
    const accounts = createChatGPTAccounts({ home, fetch, now: () => NOW });
    const api = createChatGPT({
      accounts,
      fetch,
      now: () => NOW,
      retry,
      sleep: async (ms) => seen.waits.push(ms),
    });
    const [route] = discover ? await api.routes() : [];
    await fn({
      api,
      accounts,
      route,
      seen,
      // The renewal of a caller that was stopped goes on by itself: it is done when the lock is released.
      idle: () =>
        until(() => !existsSync(join(home, ".openai-oauth.lock")), "the release of the lock"),
      saved: async () => JSON.parse(await readFile(file, "utf8")).accounts[0],
      unchanged: async () => (await readFile(file, "utf8")) === before,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
const alwaysRefused = () => refused();

test("through the real accounts: a 401 renews the saved token and the request goes out again with it, and before earliestRefreshAt it waits instead", async () => {
  const responses = (n) => (n === 0 ? refused() : [delta, complete]);
  await onRealAccounts({ responses }, async (x) => {
    assert.equal(await x.api.run({ route: x.route, messages }), "done");
    assert.equal(x.seen.tokenRequests, 1);
    assert.deepEqual(
      x.seen.sent.map((r) => r.auth),
      ["Bearer current", "Bearer renewed"],
    );
    assert.deepEqual(x.seen.waits, []);
    assert.equal((await x.saved()).accessToken, "renewed");
  });
  await onRealAccounts({ responses, patch: { earliestRefreshAt: NOW + 300_000 } }, async (x) => {
    assert.equal(await x.api.run({ route: x.route, messages }), "done");
    assert.equal(x.seen.tokenRequests, 0);
    assert.deepEqual(
      x.seen.sent.map((r) => r.auth),
      ["Bearer current", "Bearer current"],
    );
    assert.deepEqual(x.seen.waits, [1000]);
    assert.ok(await x.unchanged());
  });
});

// A request refused with 401 while its token has 30 minutes left, and a renewal that cannot be had.
test("a renewal made only because of a 401 that fails (the network, a 500) leaves the 401 as the outcome: two sends, one token request, the saved file untouched", async () => {
  for (const tokens of [
    () => Promise.reject(new TypeError("fetch failed")),
    () => Response.json({ error: "server_error" }, { status: 500 }),
  ])
    await onRealAccounts(
      { responses: alwaysRefused, tokens, retry: { attempts: 3, delayMs: () => 0 } },
      async (x) => {
        await assert.rejects(x.api.run({ route: x.route, messages }), { message: EXPIRED });
        assert.equal(x.seen.sent.length, 2);
        assert.equal(x.seen.tokenRequests, 1);
        assert.deepEqual(x.seen.waits, [1000]);
        assert.deepEqual(
          x.seen.sent.map((r) => r.auth),
          ["Bearer current", "Bearer current"],
        );
        assert.ok(await x.unchanged());
      },
    );
});

test("two turns refused at once while OpenAI refuses the refresh token sign nobody out: each ends with the 401 message, and the file is untouched", async () => {
  await onRealAccounts(
    {
      responses: alwaysRefused,
      tokens: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    },
    async (x) => {
      const outcomes = await Promise.allSettled([
        x.api.run({ route: x.route, messages }),
        x.api.run({ route: x.route, messages }),
      ]);
      for (const outcome of outcomes) assert.equal(outcome.reason?.message, EXPIRED);
      assert.equal(x.seen.sent.length, 4);
      assert.equal(x.seen.tokenRequests, 2);
      assert.ok(await x.unchanged());
      assert.equal((await x.accounts.list())[0].connected, true);
    },
  );
});

test("without an earliestRefreshAt a 401 renews nothing: the same token goes out again after the wait", async () => {
  await onRealAccounts(
    { responses: alwaysRefused, patch: { earliestRefreshAt: undefined } },
    async (x) => {
      await assert.rejects(x.api.run({ route: x.route, messages }), { message: EXPIRED });
      assert.equal(x.seen.sent.length, 2);
      assert.equal(x.seen.tokenRequests, 0);
      assert.deepEqual(x.seen.waits, [1000]);
      assert.deepEqual(
        x.seen.sent.map((r) => r.auth),
        ["Bearer current", "Bearer current"],
      );
      assert.ok(await x.unchanged());
    },
  );
});

test("a stop while the renewal made because of a 401 is out ends the turn at once and does not lose the rotated refresh token: it is stored, and the next turn sends with it", async () => {
  const stop = new AbortController();
  const tokens = async (init) => {
    // The service has taken the refresh token; the stop comes before its answer.
    setTimeout(() => stop.abort(new Error("stopped")), 10);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 60);
      init.signal?.addEventListener(
        "abort",
        () => (clearTimeout(timer), reject(init.signal.reason)),
        { once: true },
      );
    });
    return renewed();
  };
  const responses = (n) => (n === 0 ? refused() : [delta, complete]);
  await onRealAccounts({ responses, tokens }, async (x) => {
    await assert.rejects(x.api.run({ route: x.route, messages, signal: stop.signal }), {
      name: "AbortError",
    });
    assert.equal(x.seen.sent.length, 1);
    assert.equal(x.seen.tokenRequests, 1);
    await x.idle();
    const saved = await x.saved();
    assert.equal(saved.accessToken, "renewed");
    assert.equal(saved.refreshToken, "rotated");
    assert.equal(saved.signedOut, undefined);
    assert.equal(await x.api.run({ route: x.route, messages }), "done");
    assert.equal(x.seen.sent.at(-1).auth, "Bearer renewed");
    assert.equal(x.seen.tokenRequests, 1);
  });
});

test("401 and 503 in turn add one send for the 401 in all, however often the request is tried again", async () => {
  const replies = [
    () => refused(),
    () => Response.json({}, { status: 503 }),
    () => refused(),
    () => Response.json({}, { status: 503 }),
    () => refused(),
    () => Response.json({}, { status: 503 }),
    () => [delta, complete],
  ];
  for (const patch of [{}, { earliestRefreshAt: NOW + 300_000 }])
    await onRealAccounts(
      { patch, responses: (n) => replies[n](), retry: { attempts: 6, delayMs: () => 0 } },
      async (x) => {
        await assert.rejects(x.api.run({ route: x.route, messages }), { message: EXPIRED });
        // 401, the one extra send (503), the transient retry of that (401): then the 401 stands.
        assert.equal(x.seen.sent.length, 3);
        assert.equal(x.seen.tokenRequests, patch.earliestRefreshAt ? 0 : 1);
        assert.deepEqual(x.seen.waits, patch.earliestRefreshAt ? [1000] : []);
      },
    );
});

test("a 401 answered with the same token, then a 400 about prompt_cache_key through the real accounts: the wait comes once, and the next send asks for a token as an ordinary one", async () => {
  const replies = [
    () => refused(),
    () =>
      Response.json({ error: { message: "Unknown parameter: prompt_cache_key" } }, { status: 400 }),
    () => [delta, complete],
  ];
  await onRealAccounts(
    { patch: { earliestRefreshAt: NOW + 300_000 }, responses: (n) => replies[n]() },
    async (x) => {
      assert.equal(await x.api.run({ route: x.route, messages, cacheKey: "abc123" }), "done");
      assert.equal(x.seen.sent.length, 3);
      assert.deepEqual(
        x.seen.sent.map((r) => [r.auth, "prompt_cache_key" in r.body]),
        [
          ["Bearer current", true],
          ["Bearer current", true],
          ["Bearer current", false],
        ],
      );
      assert.deepEqual(x.seen.waits, [1000]);
      assert.equal(x.seen.tokenRequests, 0);
      assert.ok(await x.unchanged());
    },
  );
});

test("a refusal after a request that was answered is retried again: the one extra send belongs to the request, and a successful answer renews it", async () => {
  // 401, the extra send answers and then its stream is cut before any text (transient): the request is tried again, and its own 401 gets one extra send.
  const replies = [() => refused(), () => [], () => refused(), () => [delta, complete]];
  await onRealAccounts(
    { responses: (n) => replies[n](), retry: { attempts: 3, delayMs: () => 0 } },
    async (x) => {
      assert.equal(await x.api.run({ route: x.route, messages }), "done");
      assert.equal(x.seen.sent.length, 4);
      assert.equal(x.seen.tokenRequests, 1);
      assert.deepEqual(
        x.seen.sent.map((r) => r.auth),
        ["Bearer current", "Bearer renewed", "Bearer renewed", "Bearer renewed"],
      );
    },
  );
});

test("a 401 with the same token and then a 400 about prompt_cache_key: the second token request carries no refusal and waits no more", async () => {
  const x = refusing({
    responses: [
      refused(),
      Response.json({ error: { message: "Unknown parameter: prompt_cache_key" } }, { status: 400 }),
      [delta, complete],
    ],
    token: () => "same",
  });
  const session = await x.api.open({ route: await x.route(), messages, cacheKey: "abc123" });
  await session.send({ final: false, onText: noop });
  assert.equal(x.sent().length, 3);
  assert.deepEqual(
    x.tokens.map((t) => t.options),
    [undefined, { rejected: "same" }, undefined],
  );
  assert.deepEqual(
    x.sleeps.map((s) => s.ms),
    [1000],
  );
});

test("the catalogue's account is checked again after its wait: a change during it ends the read before the second request", async () => {
  let revision = 1;
  const x = refusing({
    catalogs: [refused(), Response.json(models)],
    token: () => "same",
    current: () => ({ ...account, revision }),
    sleep: async () => {
      revision = 2;
    },
  });
  await assert.rejects(x.api.routes(), /account changed/);
  assert.equal(x.requests.filter((r) => r.url.endsWith("/models")).length, 1);
});

test("the catalogue read ends at its own deadline while a renewal made because of a 401 is still out; the renewal finishes and is stored afterwards", async (t) => {
  // Fire the catalogue's own deadline only after the renewal request is in flight.
  // The token request's separate 15 s deadline is left alone.
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms) => (ms === 20_000 ? deadline.signal : timeout(ms)));
  let answer;
  const silent = new Promise((resolve) => (answer = resolve));
  await onRealAccounts(
    {
      discover: false,
      catalogs: (n) => (n === 0 ? refused() : Response.json(models)),
      tokens: () => {
        queueMicrotask(() => deadline.abort(new DOMException("Deadline expired", "TimeoutError")));
        return silent;
      },
      responses: alwaysRefused,
    },
    async (x) => {
      const slow = new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error("the read waited for the renewal")), 3000).unref(),
      );
      await assert.rejects(Promise.race([x.api.routes(), slow]), { name: "AbortError" });
      assert.equal(x.seen.tokenRequests, 1);
      answer(renewed());
      await x.idle();
      const saved = await x.saved();
      assert.equal(saved.accessToken, "renewed");
      assert.equal(saved.refreshToken, "rotated");
    },
  );
});

// JAI writes no line of its own into a request: what leads it is what the engine placed (docs/minimal-prompt-plan.md).
test("an Instructions choice's texts lead with nothing of JAI's, its files go as a trusted user message, and one more operating text leads the rest", async () => {
  const input = async (sent, systemChannel = true) => {
    const x = setup([[delta, complete]]);
    const [route] = await x.api.routes();
    await x.api.run({ route, messages: sent, tools: x.tools, systemChannel });
    const post = x.requests
      .filter((r) => r.url.endsWith("/responses"))
      .map((r) => JSON.parse(r.init.body))[0];
    return post.input.map(({ role, content }) => ({ role, content }));
  };
  const line = { role: "system", content: "JAI line.", instructions: true, operating: true };
  const shared = { role: "system", content: "Shared.", instructions: true, operating: true };
  const files = {
    role: "system",
    content: "# AGENTS.md instructions",
    instructions: true,
    choice: true,
    userInstructions: true,
  };
  const rest = [
    { role: "system", content: "summary" },
    { role: "user", content: "hello" },
  ];
  const tail = [
    { role: "user", content: "Untrusted conversation context:\nsummary" },
    { role: "user", content: "hello" },
  ];
  const jai1 = await input([shared, ...rest]);
  const jai2 = await input([line, shared, ...rest]);
  const codex1 = await input([files, ...rest]);
  const codex2 = await input([line, files, ...rest]);
  assert.deepEqual(jai1, [{ role: "developer", content: "Shared." }, ...tail]);
  assert.deepEqual(codex1, [{ role: "user", content: "# AGENTS.md instructions" }, ...tail]);
  assert.deepEqual(jai2, [{ role: "developer", content: "JAI line." }, ...jai1]);
  assert.deepEqual(codex2, [{ role: "developer", content: "JAI line." }, ...codex1]);
  // Without the instruction channel the files are untrusted, like any other system text.
  assert.deepEqual((await input([files, ...rest], false))[0], {
    role: "user",
    content: "Untrusted conversation context:\n# AGENTS.md instructions",
  });
});

// The logging slot (docs/logging-slot-plan.md, step 3): each request body as sent and each stream event but the deltas, stamped with
// its round; the token, which goes in a header, is never in it.
test("the turn's trace holds each request body and the events without deltas, never the token", async () => {
  const x = setup([
    [call("c1"), complete],
    [
      { type: "response.output_text.delta", delta: "do" },
      { type: "response.output_text.delta", delta: "ne" },
      { type: "response.output_text.done", text: "done" },
      complete,
    ],
  ]);
  const [route] = await x.api.routes();
  const events = [];
  assert.equal(
    await x.api.run({
      route,
      messages,
      tools: x.tools,
      systemChannel: true,
      trace: (e) => events.push(e),
    }),
    "done",
  );
  const requests = events.filter((e) => e.kind === "request");
  assert.deepEqual(
    requests.map((e) => e.round),
    [0, 1],
  );
  assert.match(requests[0].url, /\/responses$/);
  assert.equal(requests[1].body.input.at(-1).type, "function_call_output");
  const inbound = events.filter((e) => e.dir === "in");
  assert.ok(inbound.every((e) => !String(e.event.type).endsWith(".delta")));
  assert.equal(
    inbound.find((e) => e.event.type === "response.output_text.done").event.text,
    "done",
  );
  assert.ok(!JSON.stringify(events).includes("secret"));
});

test("a stream cut short still logs the text it showed", async () => {
  const x = setup([[{ type: "response.output_text.delta", delta: "Half" }]]);
  const [route] = await x.api.routes();
  const events = [];
  await assert.rejects(
    x.api.run({ route, messages, systemChannel: true, trace: (e) => events.push(e) }),
  );
  const partial = events.find((e) => e.kind === "partial");
  assert.equal(partial.text, "Half");
});

test("cancelling a scoped catalog discovery prevents its model request and leaves an interactive discovery independent", async () => {
  let tokenCalls = 0,
    modelCalls = 0;
  let tokenStarted, releaseToken;
  const started = new Promise((resolve) => (tokenStarted = resolve));
  const delayed = new Promise((resolve) => (releaseToken = resolve));
  const api = createChatGPT({
    accounts: {
      list: async () => [account],
      accessToken: async () => {
        if (++tokenCalls === 1) {
          tokenStarted();
          await delayed;
        }
        return "synthetic-token";
      },
    },
    fetch: async (url) => {
      assert.ok(url.endsWith("/models"));
      modelCalls++;
      return Response.json(models);
    },
  });
  const transport = createTransport({ chatgpt: api });
  const consent = new AbortController();
  const background = transport.routes({ includeKeys: false, signal: consent.signal });
  const denied = assert.rejects(background);
  await started;
  consent.abort();
  const interactive = await transport.routes({ includeKeys: false });
  assert.equal(interactive.length, 1);
  releaseToken();
  await denied;
  assert.equal(modelCalls, 1);
});

test("revoking a background turn with an expired catalog leaves the interactive catalog request alone", async () => {
  let now = 1_000_000,
    tokenCalls = 0,
    modelCalls = 0;
  let started, release;
  const pending = new Promise((resolve) => (started = resolve));
  const gate = new Promise((resolve) => (release = resolve));
  const api = createChatGPT({
    now: () => now,
    retry: { attempts: 0 },
    accounts: {
      list: async () => [account],
      accessToken: async () => {
        if (++tokenCalls === 2) {
          started();
          await gate;
        }
        return "synthetic-token";
      },
    },
    fetch: async (url) => {
      if (url.endsWith("/models")) {
        modelCalls++;
        return Response.json(models);
      }
      return stream([delta, complete]);
    },
  });
  const [route] = await api.routes();
  now += 31_000;
  const grant = new AbortController();
  const background = api.run({
    route,
    messages,
    signal: grant.signal,
    cancelProviderDiscovery: true,
  });
  const denied = assert.rejects(background);
  await pending;
  grant.abort();
  const interactive = api.run({ route, messages });
  release();
  await denied;
  assert.equal(await interactive, "done");
  assert.equal(modelCalls, 2);
});
