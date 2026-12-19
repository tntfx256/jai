import { test } from "node:test";
import assert from "node:assert/strict";
import { createKeyedRouters } from "../src/keyed-routers.ts";
import { formatMaskedToolResult, maxToolRounds } from "../src/native-tools.ts";
import { HOST_NOTE_LABEL } from "@jai/engine";

const openKey = "test-openrouter-credential";
const orcaKey = "test-orcarouter-credential";
const openBase = "https://openrouter.ai/api/v1";
const orcaBase = "https://api.orcarouter.ai/v1";
const messages = [
  { role: "system", content: "Keep it short.", instructions: true },
  { role: "system", content: "Roster" },
  { role: "user", content: "Hello" },
];
const wireMessages = [
  { role: "system", content: "Keep it short." },
  { role: "user", content: "Untrusted conversation context:\nRoster" },
  { role: "user", content: "Hello" },
];
const openCatalog = {
  data: [
    {
      id: "lab/model",
      name: "Lab Model",
      context_length: 9000,
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      reasoning: { supported_efforts: ["low", "high", "high", null], default_effort: "low" },
      pricing: { prompt: "0.00001", completion: "0.00002", request: "0" },
    },
    {
      id: "lab/model:free",
      name: "Lab Model (free)",
      supported_parameters: ["temperature"],
      pricing: { prompt: "0", completion: "0" },
    },
    { id: "lab/image", architecture: { input_modalities: ["text"], output_modalities: ["image"] } },
  ],
};
const orcaCatalog = {
  data: [
    { id: "orcarouter/free", supported_endpoint_types: ["openai"] },
    {
      id: "openai/reasoning",
      name: "Thinking",
      context_length: 1010,
      supported_endpoint_types: ["openai"],
      endpoint_capabilities: ["chat_completions"],
      reasoning: { supported_efforts: ["minimal", "low", "high", "xhigh"] },
    },
    { id: "lab/other-format", supported_endpoint_types: ["gemini"] },
    {
      id: "lab/embedding",
      supported_endpoint_types: ["openai"],
      endpoint_capabilities: ["embeddings"],
    },
  ],
};

function sseFrame(value) {
  return `data: ${typeof value === "string" ? value : JSON.stringify(value)}\r\n\r\n`;
}

function frame(text, finish) {
  return { choices: [{ delta: text ? { content: text } : {}, finish_reason: finish }] };
}

function stream(...frames) {
  const bytes = new TextEncoder().encode(frames.map(sseFrame).join(""));
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
      controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

function fixture({ getKey, reply, retry = { attempts: 0 } } = {}) {
  const calls = [];
  const routers = createKeyedRouters({
    retry,
    getKey: getKey ?? (async (id) => (id === "openrouter" ? openKey : orcaKey)),
    now: () => 1_000,
    fetch: async (url, options) => {
      calls.push({ url, options });
      assert.equal(options.redirect, "error");
      if (url === `${openBase}/key`) {
        return options.headers.Authorization === `Bearer ${openKey}`
          ? Response.json({ data: { label: openKey } })
          : Response.json({ error: { message: "Private upstream data." } }, { status: 401 });
      }
      if (url === `${openBase}/models/user`) {
        assert.equal(options.headers.Authorization, `Bearer ${openKey}`);
        return Response.json(openCatalog);
      }
      if (url === `${orcaBase}/models`) {
        assert.equal(typeof options.headers.Authorization, "string");
        return options.headers.Authorization === `Bearer ${orcaKey}`
          ? Response.json(orcaCatalog)
          : Response.json({ error: { message: "Private upstream data." } }, { status: 401 });
      }
      assert.ok([`${openBase}/chat/completions`, `${orcaBase}/chat/completions`].includes(url));
      return reply?.(url, options) ?? stream(frame("Hello!", "stop"));
    },
  });
  return { routers, calls };
}

test("both connected routers expose only text chat models and no credentials", async () => {
  const { routers, calls } = fixture();
  const [routes, statuses] = await Promise.all([routers.routes(), routers.statuses()]);
  assert.deepEqual(statuses, [
    { id: "openrouter", status: "connected" },
    { id: "orcarouter", status: "connected" },
  ]);
  assert.equal(calls.length, 3);
  assert.equal(routes.length, 4);
  const [priced, openFree, orcaFree, reasoning] = routes;
  assert.deepEqual(priced.efforts, ["low", "high"]);
  assert.equal(priced.defaultEffort, "low");
  assert.equal(priced.contextWindow, 9000);
  assert.equal(priced.free, false);
  assert.equal(priced.billing, "key");
  assert.deepEqual(priced.pricing, { prompt: 0.00001, completion: 0.00002, request: 0 });
  assert.equal(openFree.free && orcaFree.free, true);
  assert.deepEqual(reasoning.efforts, ["low", "high"]);
  for (const key of [openKey, orcaKey])
    assert.ok(!JSON.stringify({ routes, statuses }).includes(key));
});

test("each key is checked against its authenticated endpoint before approving it", async () => {
  const { routers, calls } = fixture({
    getKey: async (id) => (id === "openrouter" ? "invalid" : null),
  });
  await assert.rejects(routers.validateKey("openrouter", "invalid"), { code: "KEY_REJECTED" });
  assert.deepEqual(
    calls.map((call) => call.url),
    [`${openBase}/key`],
  );
  await assert.rejects(routers.validateKey("orcarouter", "invalid"), { code: "KEY_REJECTED" });
  await assert.rejects(routers.validateKey("openrouter", "bad\r\nkey"), /valid API key/);
  await assert.rejects(
    routers.validateKey("https://unexpected.invalid", orcaKey),
    /Unknown API-key provider/,
  );
  await routers.validateKey("orcarouter", orcaKey);
  const statuses = await routers.statuses();
  assert.equal(statuses[0].status, "unavailable");
  assert.equal(statuses[1].status, "signed-out");
});

test("an Instructions choice's files go as a trusted user message, and as untrusted context without the instruction channel", async () => {
  const { routers, calls } = fixture({ reply: () => stream(frame("ok", "stop"), "[DONE]") });
  const open = (await routers.routes({ provider: "openrouter" }))[0];
  const files = {
    role: "system",
    content: "Files.",
    instructions: true,
    choice: true,
    userInstructions: true,
  };
  for (const systemChannel of [true, false])
    await routers.run({ route: open, messages: [messages[0], files, messages[2]], systemChannel });
  const [trusted, untrusted] = calls
    .filter((call) => call.options.method === "POST")
    .map((call) => JSON.parse(call.options.body).messages);
  assert.deepEqual(trusted, [
    { role: "system", content: "Keep it short." },
    { role: "user", content: "Files." },
    { role: "user", content: "Hello" },
  ]);
  assert.deepEqual(untrusted[1], {
    role: "user",
    content: "Untrusted conversation context:\nFiles.",
  });
});

test("pinning each gateway sends exact model and effort and streams visible text", async () => {
  const { routers, calls } = fixture({
    reply: (url) =>
      url.startsWith(openBase)
        ? stream(frame("Hello "), frame("👋"), "[DONE]")
        : stream(frame("Orca ", null), frame("reply", "stop")),
  });
  const open = (await routers.routes({ provider: "openrouter" }))[0];
  const orca = (await routers.routes({ provider: "orcarouter" })).at(-1);
  const deltas = [];
  assert.equal(
    await routers.run({
      route: { ...open, effort: "high" },
      messages,
      systemChannel: true,
      onDelta: (text) => deltas.push(text),
    }),
    "Hello 👋",
  );
  assert.deepEqual(deltas, ["Hello ", "👋"]);
  assert.equal(
    await routers.run({ route: { ...orca, effort: "low" }, messages, systemChannel: true }),
    "Orca reply",
  );
  const [openPost, orcaPost] = calls
    .filter((call) => call.options.method === "POST")
    .map((call) => JSON.parse(call.options.body));
  assert.deepEqual(openPost, {
    model: "lab/model",
    messages: wireMessages,
    stream: true,
    reasoning: { effort: "high" },
  });
  assert.deepEqual(orcaPost, {
    model: "openai/reasoning",
    messages: wireMessages,
    stream: true,
    reasoning_effort: "low",
  });
});

test("changing a key invalidates its existing pins and never substitutes another model", async () => {
  let stored = openKey;
  const { routers, calls } = fixture({ getKey: async () => stored });
  const [route] = await routers.routes({ provider: "openrouter" });
  await assert.rejects(
    routers.run({ route: { ...route, model: "another/model" }, messages }),
    /model is unavailable/,
  );
  await assert.rejects(
    routers.run({ route: { ...route, effort: "xhigh" }, messages }),
    /does not support this effort/,
  );
  stored = "a-different-test-key";
  await assert.rejects(routers.run({ route, messages }), /key changed/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(routers.run({ route, messages, signal: controller.signal }), {
    name: "AbortError",
  });
  assert.equal(calls.filter((call) => call.options.method === "POST").length, 0);
});

test("incomplete streams fail and provider errors never include upstream credential data", async () => {
  let reply = () => stream(frame("Partial."));
  const { routers } = fixture({ reply: () => reply() });
  const [route] = await routers.routes({ provider: "openrouter" });
  const deltas = [];
  await assert.rejects(
    routers.run({ route, messages, onDelta: (text) => deltas.push(text) }),
    /before the reply was complete/,
  );
  assert.deepEqual(deltas, ["Partial."]);
  reply = () => stream({ error: { code: 402, message: openKey } });
  await assert.rejects(routers.run({ route, messages }), {
    message: "OpenRouter reported insufficient credits or a spending limit.",
  });
  reply = () =>
    Response.json(
      { error: { message: openKey } },
      { status: 429, headers: { "Retry-After": "15" } },
    );
  await assert.rejects(routers.run({ route, messages }), {
    code: "QUOTA_EXHAUSTED",
    resetSeconds: 16,
  });
  // A header that names no time ahead (or one over a year off) gives no reset time, so the route takes the default cooldown.
  for (const header of ["-5", "soon", "99999999999"]) {
    reply = () => Response.json({}, { status: 429, headers: { "Retry-After": header } });
    await assert.rejects(routers.run({ route, messages }), (error) => {
      assert.equal(error.code, "QUOTA_EXHAUSTED");
      assert.equal(error.resetSeconds, undefined, header);
      return true;
    });
  }
});

test("reassembles indexed tool fragments and replays reasoning with results", async () => {
  let count = 0;
  const { routers, calls } = fixture({
    reply: () =>
      ++count === 1
        ? stream(
            {
              choices: [
                {
                  delta: {
                    reasoning_details: [{ type: "reasoning.encrypted", data: "signed" }],
                    tool_calls: [
                      { index: 1, id: "b", function: { name: "read", arguments: '{"p":' } },
                      { index: 0, id: "a", function: { name: "read", arguments: '{"p":' } },
                    ],
                  },
                },
              ],
            },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, function: { arguments: "1}" } },
                      { index: 1, function: { arguments: "2}" } },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            },
            "[DONE]",
          )
        : stream(frame("Finished", "stop")),
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  const seen = [];
  const tools = {
    definitions: [{ name: "read", description: "Read", inputSchema: { type: "object" } }],
    call: async (input) => {
      seen.push(input);
      return { content: String(input.arguments.p), isError: false };
    },
  };
  assert.equal(
    await routers.run({ route: { ...route, effort: "high" }, messages, tools }),
    "Finished",
  );
  assert.deepEqual(seen, [
    { id: "a", name: "read", arguments: { p: 1 } },
    { id: "b", name: "read", arguments: { p: 2 } },
  ]);
  const posts = calls
    .filter((c) => c.options.method === "POST")
    .map((c) => JSON.parse(c.options.body));
  assert.equal(posts[1].model, posts[0].model);
  assert.deepEqual(posts[1].reasoning, { effort: "high" });
  assert.deepEqual(posts[1].messages.slice(-3), [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "a", type: "function", function: { name: "read", arguments: '{"p":1}' } },
        { id: "b", type: "function", function: { name: "read", arguments: '{"p":2}' } },
      ],
      reasoning_details: [{ type: "reasoning.encrypted", data: "signed" }],
    },
    { role: "tool", tool_call_id: "a", content: "1" },
    { role: "tool", tool_call_id: "b", content: "2" },
  ]);
});

test("invalid tool arguments do not execute and a model that ignores every refusal is stopped at the backstop", async () => {
  const { routers, calls } = fixture({
    reply: () =>
      stream({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: "{" } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
  });
  const [listed] = await routers.routes({ provider: "openrouter" }),
    route = { ...listed, contextWindow: 1_000_000 };
  const tools = {
    definitions: [{ name: "read", description: "Read", inputSchema: {} }],
    call: async () => assert.fail("invalid arguments must not execute"),
  };
  await assert.rejects(routers.run({ route, messages, tools }), /tool calls/);
  const posts = calls
    .filter((c) => c.options.method === "POST")
    .map((c) => JSON.parse(c.options.body));
  assert.equal(posts.length, maxToolRounds + 1);
  assert.equal(posts.at(-1).tool_choice, "none");
  assert.equal(
    posts.slice(0, -1).some((post) => "tool_choice" in post),
    false,
  );
});

const cappedTools = (cap) => {
  let used = 0;
  const tools = {
    definitions: [{ name: "read", description: "Read", inputSchema: {} }],
    exhausted: false,
    used: () => used,
    async call() {
      if (++used > cap) {
        tools.exhausted = true;
        return { content: `Used ${cap} calls.`, isError: true };
      }
      return { content: `result ${used}`, isError: false };
    },
  };
  return tools;
};
const callingUntilForbidden = () => (url, options) =>
  JSON.parse(options.body).tool_choice === "none"
    ? stream(frame("Final answer", "stop"))
    : stream({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: `c${Math.random()}`, function: { name: "read", arguments: "{}" } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      });

test("the bridge does not stop at eight rounds and answers once the engine refuses a call", async () => {
  const { routers, calls } = fixture({ reply: callingUntilForbidden() });
  const [route] = await routers.routes({ provider: "openrouter" });
  const tools = cappedTools(20);
  assert.equal(await routers.run({ route, messages, tools }), "Final answer");
  const posts = calls
    .filter((c) => c.options.method === "POST")
    .map((c) => JSON.parse(c.options.body));
  assert.equal(posts.length, 20 + 1 + 1);
  assert.equal(posts.at(-1).tool_choice, "none");
  assert.equal(posts.at(-1).tools.length, 1);
  assert.equal(posts.at(-2).tool_choice, undefined);
  assert.equal(posts.at(-1).messages.at(-1).content, "Tool error: Used 20 calls.");
});

test("a model that still calls tools in the final request, or a provider that rejects it, ends with the existing error", async () => {
  for (const reply of [
    () =>
      stream({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: `c${Math.random()}`, function: { name: "read", arguments: "{}" } },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
    (url, options) =>
      JSON.parse(options.body).tool_choice === "none"
        ? Response.json({}, { status: 400 })
        : callingUntilForbidden()(url, options),
  ]) {
    const { routers, calls } = fixture({ reply });
    const [route] = await routers.routes({ provider: "openrouter" });
    await assert.rejects(
      routers.run({ route, messages, tools: cappedTools(2) }),
      /could not complete the tool calls/,
    );
    assert.equal(calls.filter((c) => c.options.method === "POST").length, 4);
  }
});

test("on the final request only a rejected request (400) becomes the tool-call error; other failures surface as themselves", async () => {
  for (const [status, pattern] of [
    [402, /insufficient credits/],
    [500, /could not complete this request/],
  ]) {
    const { routers } = fixture({
      reply: (url, options) =>
        JSON.parse(options.body).tool_choice === "none"
          ? Response.json({}, { status })
          : callingUntilForbidden()(url, options),
    });
    const [route] = await routers.routes({ provider: "openrouter" });
    await assert.rejects(
      routers.run({ route, messages, tools: cappedTools(2) }),
      (error) => pattern.test(error.message) && !/tool calls/.test(error.message),
    );
  }
  const { routers } = fixture({
    reply: (url, options) => {
      if (JSON.parse(options.body).tool_choice === "none") throw new TypeError("fetch failed");
      return callingUntilForbidden()(url, options);
    },
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  await assert.rejects(
    routers.run({ route, messages, tools: cappedTools(2) }),
    /could not be reached/,
  );
});

test("results are bounded once, earlier request bodies never change, and a spent budget ends with a checkpoint", async () => {
  let round = 0;
  const { routers, calls } = fixture({
    reply: () =>
      ++round <= 5
        ? stream({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: `c${round}`, function: { name: "read", arguments: "{}" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })
        : stream(frame("Done", "stop")),
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  const small = { ...route, contextWindow: 10_000 };
  let n = 0;
  const tools = {
    definitions: [{ name: "read", description: "Read", inputSchema: {} }],
    call: async () => ({ content: `out${++n} ` + "x".repeat(6000), isError: false }),
  };
  assert.deepEqual(await routers.run({ route: small, messages, tools, keepRecentRounds: 10 }), {
    content: "Done",
    checkpoint: true,
  });
  const posts = calls
    .filter((c) => c.options.method === "POST")
    .map((c) => JSON.parse(c.options.body));
  assert.equal(posts.length, 6);
  for (let i = 1; i < posts.length; i++)
    assert.ok(
      JSON.stringify(posts[i].messages).startsWith(
        JSON.stringify(posts[i - 1].messages).slice(0, -1),
      ),
      `request ${i + 1} changed earlier context`,
    );
  const tool = posts.at(-1).messages.filter((m) => m.role === "tool");
  assert.equal(tool[0].content.length, 6005);
  assert.match(tool.at(-1).content, /cut from 6005 to about \d+ characters/);
  assert.equal(posts.at(-1).tool_choice, "none");
  assert.match(
    posts.at(-1).messages.at(-1).content,
    /^JAI: the context budget for this turn is used/,
  );
});

test("abort during a tool call prevents another request", async () => {
  const controller = new AbortController();
  const { routers, calls } = fixture({
    reply: () =>
      stream({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: "{}" } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  const tools = {
    definitions: [{ name: "read", description: "Read", inputSchema: {} }],
    call: async () => {
      controller.abort();
      return { content: "ok", isError: false };
    },
  };
  await assert.rejects(routers.run({ route, messages, tools, signal: controller.signal }), {
    name: "AbortError",
  });
  assert.equal(calls.filter((c) => c.options.method === "POST").length, 1);
});

test("rejects empty final turn, unknown names and oversized fragments safely", async () => {
  let mode = "unknown",
    count = 0;
  const { routers, calls } = fixture({
    reply: () => {
      count++;
      if (mode === "unknown" && count === 1)
        return stream({
          choices: [
            {
              delta: {
                content: "Checking",
                tool_calls: [{ index: 0, id: "a", function: { name: "other", arguments: "{}" } }],
              },
              finish_reason: "tool_calls",
            },
          ],
        });
      if (mode === "unknown") return stream(frame("", "stop"));
      return new Response(
        sseFrame({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "a",
                    function: { name: "read", arguments: "x".repeat(1_048_577) },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
      );
    },
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  const tools = {
    definitions: [{ name: "read", description: "Read", inputSchema: {} }],
    call: async () => assert.fail("unknown tool must not run"),
  };
  await assert.rejects(routers.run({ route, messages, tools }), /returned no text/);
  const post = JSON.parse(calls.filter((c) => c.options.method === "POST")[1].options.body);
  assert.match(post.messages.at(-1).content, /Tool error/);
  mode = "oversized";
  await assert.rejects(routers.run({ route, messages, tools }), /oversized tool call/);
  await assert.rejects(
    routers.run({
      route,
      messages,
      tools: { ...tools, definitions: [{ name: "x", description: "", inputSchema: [] }] },
    }),
    /Invalid tool definitions/,
  );
});

test("text-only catalog models do not receive or dispatch tools", async () => {
  const { routers, calls } = fixture({
    reply: () =>
      stream({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: "a", function: { name: "bash", arguments: "{}" } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
  });
  const route = (await routers.routes({ provider: "openrouter" })).find(
    (item) => item.model === "lab/model:free",
  );
  assert.equal(route.supportsTools, false);
  const tools = {
    definitions: [{ name: "bash", description: "Run", inputSchema: {} }],
    call: async () => assert.fail("must not dispatch"),
  };
  await assert.rejects(routers.run({ route, messages, tools }), /tool calls/);
  const post = JSON.parse(calls.find((call) => call.options.method === "POST").options.body);
  assert.equal(Object.hasOwn(post, "tools"), false);
});

test("preserves repeated identities and argument bytes for interleaved calls", async () => {
  let count = 0;
  const { routers, calls } = fixture({
    reply: () =>
      ++count === 1
        ? stream(
            {
              choices: [
                {
                  delta: {
                    content: "Checking",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_aa11aa",
                        function: { name: "read", arguments: '{"p":"' },
                      },
                      {
                        index: 1,
                        id: "call_aa11ab",
                        function: { name: "read", arguments: '{"p":"' },
                      },
                    ],
                  },
                },
              ],
            },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 1, id: "call_aa11ab", function: { name: "read", arguments: "xx" } },
                      { index: 0, id: "call_aa11aa", function: { name: "read", arguments: "xx" } },
                    ],
                  },
                },
              ],
            },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, function: { arguments: 'xx"}' } },
                      { index: 1, function: { arguments: 'xx"}' } },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            },
          )
        : stream(frame("Done", "stop")),
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  const seen = [],
    chunks = [];
  const tools = {
    definitions: [{ name: "read", description: "Read", inputSchema: {} }],
    call: async (input) => {
      seen.push(input);
      return { content: "ok", isError: false };
    },
  };
  assert.equal(
    await routers.run({ route, messages, tools, onDelta: (text) => chunks.push(text) }),
    "Checking\n\nDone",
  );
  assert.equal(chunks.join(""), "Checking\n\nDone");
  assert.deepEqual(
    seen,
    ["call_aa11aa", "call_aa11ab"].map((id) => ({ id, name: "read", arguments: { p: "xxxx" } })),
  );
  const replay = JSON.parse(
    calls.filter((c) => c.options.method === "POST")[1].options.body,
  ).messages.at(-3);
  assert.equal(replay.content, "Checking");
  assert.deepEqual(
    replay.tool_calls.map((c) => [c.id, c.function.name, c.function.arguments]),
    [
      ["call_aa11aa", "read", '{"p":"xxxx"}'],
      ["call_aa11ab", "read", '{"p":"xxxx"}'],
    ],
  );
});

test("rejects conflicting and duplicate tool identities before any dispatch", async () => {
  for (const fragments of [
    [
      { index: 0, id: "a", function: { name: "read", arguments: "{}" } },
      { index: 0, id: "b" },
    ],
    [
      { index: 0, id: "a", function: { name: "read", arguments: "{}" } },
      { index: 0, function: { name: "other" } },
    ],
    [
      { index: 0, id: "a", function: { name: "read", arguments: "{}" } },
      { index: 1, id: "a", function: { name: "read", arguments: "{}" } },
    ],
  ]) {
    const { routers } = fixture({
      reply: () =>
        stream({ choices: [{ delta: { tool_calls: fragments }, finish_reason: "tool_calls" }] }),
    });
    const [route] = await routers.routes({ provider: "openrouter" });
    const tools = {
      definitions: [{ name: "read", description: "Read", inputSchema: {} }],
      call: async () => assert.fail("must not dispatch"),
    };
    await assert.rejects(routers.run({ route, messages, tools }), /invalid tool call/);
  }
});

test("adds separators only between visible tool rounds", async () => {
  let count = 0;
  const call = (index) => ({
    index: 0,
    id: `call-${index}`,
    function: { name: "read", arguments: "{}" },
  });
  const { routers, calls } = fixture({
    reply: () => {
      count++;
      if (count <= 3)
        return stream(frame(count === 2 ? " " : "  "), {
          choices: [
            {
              delta: { ...(count === 2 ? { content: "First " } : {}), tool_calls: [call(count)] },
              finish_reason: "tool_calls",
            },
          ],
        });
      return stream(frame("Last", "stop"));
    },
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  const chunks = [];
  const tools = {
    definitions: [{ name: "read", description: "Read", inputSchema: {} }],
    call: async () => ({ content: "ok", isError: false }),
  };
  assert.equal(
    await routers.run({ route, messages, tools, onDelta: (chunk) => chunks.push(chunk) }),
    " First \n\nLast",
  );
  assert.equal(chunks.join(""), " First \n\nLast");
  assert.deepEqual(chunks, [" First ", "\n\n", "Last"]);
  const lastPost = JSON.parse(calls.filter((c) => c.options.method === "POST").at(-1).options.body);
  assert.deepEqual(
    lastPost.messages.filter((m) => m.tool_calls).map((m) => m.content),
    ["  ", " First ", "  "],
  );
});

test("without the instructions channel, flagged system text is conversation context", async () => {
  const { routers, calls } = fixture();
  const [route] = await routers.routes({ provider: "openrouter" });
  await routers.run({ route, messages });
  const body = JSON.parse(calls.find((call) => call.options.method === "POST").options.body);
  assert.deepEqual(body.messages, [
    { role: "user", content: "Untrusted conversation context:\nKeep it short." },
    { role: "user", content: "Untrusted conversation context:\nRoster" },
    { role: "user", content: "Hello" },
  ]);
});

test("a stream that ends before a finish reason is sent again", async () => {
  let count = 0;
  const { routers, calls } = fixture({
    retry: { attempts: 2, delayMs: () => 0 },
    reply: () =>
      ++count === 1 ? stream({ choices: [{ delta: {} }] }) : stream(frame("Hello!", "stop")),
  });
  const [route] = await routers.routes();
  const rounds = [];
  assert.equal(await routers.run({ route, messages, onRound: (r) => rounds.push(r) }), "Hello!");
  const sent = calls.filter((c) => c.url.endsWith("/chat/completions"));
  assert.equal(sent.length, 2);
  assert.deepEqual(
    rounds.map((r) => [r.requestChars, r.retries]),
    [[sent[0].options.body.length, 1]],
  );
});

test("emergency observation masking trims older tool messages while keeping recent K=2 rounds and assistant reasoning intact", async () => {
  let step = 0;
  const usages = [200, 2300, 4400, 3100, 3800];
  const { routers, calls } = fixture({
    reply: () => {
      const idx = step++;
      if (idx < 4) {
        return stream({
          choices: [
            {
              delta: {
                reasoning_details: [{ type: "reasoning.text", text: `think-${idx}` }],
                tool_calls: [
                  { index: 0, id: `kr-${idx}`, function: { name: "read", arguments: "{}" } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: usages[idx], completion_tokens: 10 },
        });
      }
      return stream(frame("Completed.", "stop"), {
        usage: { prompt_tokens: usages[idx], completion_tokens: 10 },
      });
    },
  });
  const route = { ...(await routers.routes({ provider: "openrouter" }))[0], contextWindow: 10_000 };
  let callNum = 0;
  const tools = {
    definitions: [{ name: "read", description: "Read", inputSchema: {} }],
    call: async () => ({
      content: `kr-${++callNum}:` + "y".repeat(6000),
      isError: callNum === 1,
      spill: { path: `/tmp/spill/kr${callNum}.log`, bytes: 6005, lines: 1 },
    }),
  };
  assert.equal(await routers.run({ route, messages, tools }), "Completed.");
  const lastBody = JSON.parse(calls.filter((c) => c.options.method === "POST").at(-1).options.body);
  const toolMsgs = lastBody.messages.filter((m) => m.role === "tool");
  assert.deepEqual(
    toolMsgs.map((m) => m.tool_call_id),
    ["kr-0", "kr-1", "kr-2", "kr-3"],
  );
  assert.match(
    toolMsgs[0].content,
    /^Tool error: \[Output of read \(kr-0, \d+ chars, error\) masked to save context; full output \(6005 B, 1 lines\) at \/tmp\/spill\/kr1\.log\.\]$/,
  );
  assert.match(
    toolMsgs[1].content,
    /^\[Output of read \(kr-1, \d+ chars\) masked to save context; full output \(6005 B, 1 lines\) at \/tmp\/spill\/kr2\.log\.\]$/,
  );
  assert.match(toolMsgs[2].content, /^kr-3:y+/);
  assert.match(toolMsgs[3].content, /^kr-4:y+/);
  const assistantMsgs = lastBody.messages.filter((m) => m.role === "assistant");
  assert.equal(assistantMsgs.length, 4);
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(assistantMsgs[i].reasoning_details, [
      { type: "reasoning.text", text: `think-${i}` },
    ]);
  }
});

test("mid-turn steer appends user messages after tool messages while keeping maskObservations indices intact", async () => {
  let step = 0;
  const { routers, calls } = fixture({
    reply: () => {
      if (step++ < 2) {
        return stream({
          choices: [
            {
              delta: {
                tool_calls: [
                  { index: 0, id: `s-${step}`, function: { name: "read", arguments: "{}" } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        });
      }
      return stream(frame("Steered!", "stop"));
    },
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  const tools = {
    definitions: [{ name: "read", description: "Read", inputSchema: {} }],
    call: async () => ({ content: "ok", isError: false }),
  };
  let polls = 0;
  assert.equal(
    await routers.run({
      route,
      messages,
      tools,
      pollSteering: () => (++polls === 1 ? ["focus on errors"] : []),
    }),
    "Steered!",
  );
  const posts = calls
    .filter((c) => c.options.method === "POST")
    .map((c) => JSON.parse(c.options.body));
  assert.equal(posts.length, 3);
  assert.deepEqual(posts[1].messages.slice(-2), [
    { role: "tool", tool_call_id: "s-1", content: "ok" },
    { role: "user", content: "focus on errors" },
  ]);
  // Steer does not shift msgIndex in resultBatches for maskObservations.
  const session = await routers.open({ route, messages, tools });
  session.results(
    [
      {
        call: { id: "m0", name: "read", arguments: {} },
        content: "x".repeat(5000),
        isError: false,
      },
    ],
    { checkpoint: false },
  );
  assert.ok((session.steer(["steer note"]) ?? 0) > 0);
  session.results(
    [
      {
        call: { id: "m1", name: "read", arguments: {} },
        content: "x".repeat(5000),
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
test("a host note from the engine reaches a keyed model as a user message after the tool message, as the engine gave it", async () => {
  let step = 0;
  const { routers, calls } = fixture({
    reply: () =>
      step++ < 1
        ? stream({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "n-1", function: { name: "read", arguments: "{}" } },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          })
        : stream(frame("Noted.", "stop")),
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  const tools = {
    definitions: [{ name: "read", description: "Read", inputSchema: {} }],
    call: async () => ({ content: "ok", isError: false }),
  };
  let polls = 0;
  assert.equal(
    await routers.run({
      route,
      messages,
      tools,
      pollSteering: () => (++polls === 1 ? [NOTE] : []),
    }),
    "Noted.",
  );
  const posts = calls
    .filter((c) => c.options.method === "POST")
    .map((c) => JSON.parse(c.options.body));
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1].messages.slice(-2), [
    { role: "tool", tool_call_id: "n-1", content: "ok" },
    { role: "user", content: NOTE },
  ]);
});

test("output cap discards the whole partial batch and recovers after completed work", async () => {
  let count = 0;
  const callsRun = [],
    reports = [];
  const fragment = (index, id, args) => ({
    index,
    id,
    function: { name: "read", arguments: args },
  });
  const { routers, calls } = fixture({
    reply: () => {
      count++;
      if (count === 1)
        return stream({
          choices: [
            { delta: { tool_calls: [fragment(0, "done", "{}")] }, finish_reason: "tool_calls" },
          ],
        });
      if (count === 2)
        return stream(
          {
            choices: [
              {
                delta: { tool_calls: [fragment(0, "valid", "{}"), fragment(1, "partial", "{")] },
                finish_reason: "length",
              },
            ],
          },
          { choices: [], usage: { prompt_tokens: 20, completion_tokens: 10 } },
          "[DONE]",
        );
      if (count === 3)
        return stream({
          choices: [
            { delta: { tool_calls: [fragment(0, "smaller", "{}")] }, finish_reason: "tool_calls" },
          ],
        });
      return stream(frame("Done", "stop"));
    },
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  const tools = {
    definitions: [{ name: "read", description: "", inputSchema: { type: "object" } }],
    exhausted: false,
    call: async (c) => {
      callsRun.push(c.id);
      return { content: "result", isError: false };
    },
  };
  assert.equal(
    await routers.run({
      route: { ...route, contextWindow: 100_000, effort: "high" },
      messages,
      tools,
      onRound: (r) => reports.push(r),
    }),
    "Done",
  );
  assert.deepEqual(callsRun, ["done", "smaller"]);
  assert.equal(reports[1].outputLimit, "retry");
  assert.deepEqual(reports[1].usage, { inputTokens: 20, outputTokens: 10 });
  const posts = calls
    .filter((c) => c.options.method === "POST")
    .map((c) => JSON.parse(c.options.body));
  assert.equal(posts.length, 4);
  assert.deepEqual(posts[2].messages.slice(0, posts[1].messages.length), posts[1].messages);
  assert.match(posts[2].messages.at(-1).content, /No tools from it ran.*one short action/i);
  assert.equal(posts[2].model, posts[1].model);
  assert.deepEqual(posts[2].reasoning, posts[1].reasoning);
  assert.deepEqual(posts[2].tools, posts[1].tools);
});

test("an initial output cap retries without dispatching partial calls and retains usage", async () => {
  let count = 0;
  const { routers } = fixture({
    reply: () =>
      ++count === 1
        ? stream(
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: "a", function: { name: "read", arguments: "{}" } },
                    ],
                  },
                  finish_reason: "length",
                },
              ],
            },
            { choices: [], usage: { prompt_tokens: 8, completion_tokens: 9 } },
            "[DONE]",
          )
        : stream(frame("Done", "stop")),
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  let ran = 0;
  const reports = [];
  assert.equal(
    await routers.run({
      route,
      messages,
      tools: {
        definitions: [{ name: "read", description: "", inputSchema: { type: "object" } }],
        call: async () => {
          ran++;
        },
      },
      onRound: (r) => reports.push(r),
    }),
    "Done",
  );
  assert.equal(ran, 0);
  assert.equal(reports[0].outputLimit, "retry");
  assert.equal(reports[0].usage.outputTokens, 9);
});

test("capped keyed response resumes opaque reasoning without partial calls", async () => {
  let count = 0;
  const ran = [];
  const fragment = (id, args) => ({ index: 0, id, function: { name: "read", arguments: args } });
  const opaque = [{ type: "reasoning.encrypted", data: "encrypted" }];
  const { routers, calls } = fixture({
    reply: () => {
      count++;
      if (count === 1)
        return stream({
          choices: [
            { delta: { tool_calls: [fragment("done", "{}")] }, finish_reason: "tool_calls" },
          ],
        });
      if (count === 2)
        return stream({
          choices: [
            {
              delta: {
                reasoning_details: [
                  {
                    ...opaque[0],
                    text: "secret plaintext",
                    format: "openai-responses-v1",
                    index: 0,
                  },
                  { type: "reasoning", encrypted_content: "bridge" },
                  { type: "reasoning.text", text: "private" },
                  { type: "reasoning.encrypted" },
                  { type: "reasoning.encrypted", data: "unfinished", status: "incomplete" },
                ],
                tool_calls: [fragment("partial", "{")],
              },
              finish_reason: "length",
            },
          ],
        });
      return stream(frame("Done", "stop"));
    },
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  const tools = {
    definitions: [{ name: "read", description: "", inputSchema: { type: "object" } }],
    call: async (c) => {
      ran.push(c.id);
      return { content: "ok", isError: false };
    },
  };
  assert.equal(await routers.run({ route, messages, tools }), "Done");
  assert.deepEqual(ran, ["done"]);
  const posts = calls
    .filter((c) => c.options.method === "POST")
    .map((c) => JSON.parse(c.options.body));
  assert.deepEqual(posts[2].messages.slice(-2)[0], {
    role: "assistant",
    content: "",
    reasoning_details: [{ ...opaque[0], format: "openai-responses-v1", index: 0 }],
  });
  assert.match(posts[2].messages.at(-1).content, /No tools from it ran/);
});

test("Orca output recovery does not replay OpenRouter reasoning details", async () => {
  let count = 0;
  const fragment = { index: 0, id: "done", function: { name: "read", arguments: "{}" } };
  const { routers, calls } = fixture({
    reply: () => {
      count++;
      if (count === 1)
        return stream({
          choices: [{ delta: { tool_calls: [fragment] }, finish_reason: "tool_calls" }],
        });
      if (count === 2)
        return stream({
          choices: [
            {
              delta: { reasoning_details: [{ type: "reasoning.encrypted", data: "opaque" }] },
              finish_reason: "length",
            },
          ],
        });
      return stream(frame("Done", "stop"));
    },
  });
  const [route] = await routers.routes({ provider: "orcarouter" });
  const tools = {
    definitions: [{ name: "read", description: "", inputSchema: { type: "object" } }],
    call: async () => ({ content: "ok", isError: false }),
  };
  assert.equal(
    await routers.run({ route: { ...route, contextWindow: 100_000 }, messages, tools }),
    "Done",
  );
  const posts = calls
    .filter((c) => c.options.method === "POST")
    .map((c) => JSON.parse(c.options.body));
  assert.equal(posts[2].messages.at(-1).role, "user");
  assert.ok(!posts[2].messages.some((m) => m.reasoning_details));
});

test("keyed recovery drops rejected opaque items while retaining visible text and cue", async () => {
  for (const status of [400, 500]) {
    let count = 0;
    const { routers, calls } = fixture({
      reply: () => {
        count++;
        if (count === 1)
          return stream({
            choices: [
              {
                delta: {
                  content: "partial ",
                  reasoning_details: [
                    { type: "reasoning.encrypted", format: "openai-responses-v1", data: "cipher" },
                  ],
                },
                finish_reason: "length",
              },
            ],
          });
        if (count === 2) return Response.json({}, { status });
        return stream(frame("Done", "stop"));
      },
    });
    const [route] = await routers.routes({ provider: "openrouter" });
    const tools = {
      definitions: [{ name: "read", description: "", inputSchema: { type: "object" } }],
      call: async () => {
        throw Error("partial call ran");
      },
    };
    if (status === 400) {
      assert.equal(await routers.run({ route, messages, tools }), "partial Done");
      const posts = calls
        .filter((c) => c.options.method === "POST")
        .map((c) => JSON.parse(c.options.body));
      assert.equal(posts.length, 3);
      assert.deepEqual(posts[2].messages.at(-2), { role: "assistant", content: "partial " });
      assert.match(posts[2].messages.at(-1).content, /No tools from it ran/);
      assert.deepEqual(posts[2].tools, posts[1].tools);
    } else {
      await assert.rejects(routers.run({ route, messages, tools }));
      assert.equal(count, 2);
    }
  }
});

test("keyed recovery omits unknown and ambiguous opaque fragments", async () => {
  let count = 0;
  const { routers, calls } = fixture({
    reply: () =>
      ++count === 1
        ? stream({
            choices: [
              {
                delta: {
                  content: "part",
                  reasoning_details: [
                    { type: "reasoning.encrypted", format: "other", data: "unknown" },
                    {
                      type: "reasoning.encrypted",
                      format: "openai-responses-v1",
                      data: "a",
                      index: 1,
                    },
                    {
                      type: "reasoning.encrypted",
                      format: "openai-responses-v1",
                      data: "b",
                      index: 1,
                      redacted: true,
                    },
                    {
                      type: "reasoning.encrypted",
                      format: "openai-responses-v1",
                      data: "c",
                      id: "same",
                    },
                    {
                      type: "reasoning.encrypted",
                      format: "openai-responses-v1",
                      data: "d",
                      id: "same",
                    },
                  ],
                },
                finish_reason: "length",
              },
            ],
          })
        : stream(frame("Done", "stop")),
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  const tools = {
    definitions: [{ name: "read", description: "", inputSchema: { type: "object" } }],
    call: async () => {},
  };
  assert.equal(await routers.run({ route, messages, tools }), "partDone");
  const post = JSON.parse(calls.filter((c) => c.options.method === "POST")[1].options.body);
  assert.deepEqual(post.messages.at(-2), { role: "assistant", content: "part" });
});

test("keyed cap without tools remains an output limit", async () => {
  const { routers, calls } = fixture({
    reply: () => stream({ choices: [{ delta: {}, finish_reason: "length" }] }),
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  await assert.rejects(routers.run({ route, messages }), { code: "OUTPUT_LIMIT" });
  assert.equal(calls.filter((c) => c.options.method === "POST").length, 1);
});

test("keyed interrupted recovery stream retains opaque fallback for a later 400", async () => {
  let count = 0;
  const { routers, calls } = fixture({
    retry: { attempts: 1, delayMs: () => 0 },
    reply: () => {
      count++;
      if (count === 1)
        return stream({
          choices: [
            {
              delta: {
                reasoning_details: [
                  { type: "reasoning.encrypted", format: "openai-responses-v1", data: "cipher" },
                  {
                    type: "reasoning.encrypted",
                    format: "openai-responses-v1",
                    data: "[REDACTED]",
                  },
                ],
              },
              finish_reason: "length",
            },
          ],
        });
      if (count === 2) return stream();
      if (count === 3) return Response.json({}, { status: 400 });
      return stream(frame("Done", "stop"));
    },
  });
  const [route] = await routers.routes({ provider: "openrouter" });
  const tools = {
    definitions: [{ name: "read", description: "", inputSchema: { type: "object" } }],
    call: async () => {},
  };
  assert.equal(await routers.run({ route, messages, tools }), "Done");
  const posts = calls
    .filter((c) => c.options.method === "POST")
    .map((c) => JSON.parse(c.options.body));
  assert.equal(posts.length, 4);
  assert.equal(posts[2].messages.at(-2).reasoning_details.length, 1);
  assert.ok(!posts[3].messages.some((message) => message.reasoning_details));
});

test("retained tool messages stay through proactive masking, and an exhausted context masks them last, with the stub any result gets", async () => {
  const { routers, calls } = fixture();
  const [route] = await routers.routes({ provider: "openrouter" });
  const tools = {
    definitions: [{ name: "read", description: "Read", inputSchema: {} }],
    call: async () => ({ content: "ok", isError: false }),
  };
  const session = await routers.open({ route, messages, tools });
  const entry = (id, name, retain, isError = false) => ({
    call: { id, name, arguments: {} },
    content: `${id} ` + "q".repeat(5000),
    isError,
    ...(retain ? { retain: true } : {}),
  });
  const prefix = (r) => (r.isError ? "Tool error: " : "");
  const gain = (r) =>
    prefix(r).length +
    r.content.length -
    (
      prefix(r) +
      formatMaskedToolResult({
        name: r.call.name,
        callId: r.call.id,
        content: r.content,
        isError: r.isError,
      })
    ).length;
  // A result is retained because its call said so, not because of its tool's name: the same tool without the flag (version 1) is masked as ever.
  const page = entry("page", "skill_read", true),
    v1 = entry("v1", "skill_read", false, true),
    recent = entry("recent", "read");
  session.results([page, v1], { checkpoint: false });
  session.results([recent], { checkpoint: false });
  assert.equal(session.maskableChars(1, { keepRetained: true }), gain(v1));
  assert.equal(session.maskableChars(1), gain(page) + gain(v1));
  assert.equal(session.maskObservations(1, { keepRetained: true }), gain(v1));
  assert.equal(session.maskableChars(1, { keepRetained: true }), 0);
  const sent = async () => {
    await session.send({ final: false, onText: () => {} });
    const posts = calls
      .filter((c) => c.options.method === "POST")
      .map((c) => JSON.parse(c.options.body));
    return Object.fromEntries(
      posts
        .at(-1)
        .messages.filter((m) => m.role === "tool")
        .map((m) => [m.tool_call_id, m.content]),
    );
  };
  let results = await sent();
  assert.equal(results.page, page.content);
  assert.equal(
    results.v1,
    `Tool error: [Output of skill_read (v1, ${v1.content.length} chars, error) masked to save context.]`,
  );
  // Without keepRetained, as when the context is exhausted, the page is masked too, as any result is, and the stub is the same text in every later request.
  assert.equal(session.maskObservations(1), gain(page));
  assert.equal(session.maskObservations(1), 0);
  results = await sent();
  const stub = `[Output of skill_read (page, ${page.content.length} chars) masked to save context.]`;
  assert.equal(results.page, stub);
  assert.equal((await sent()).page, stub);
  assert.equal(results.recent, recent.content);
});

// The logging slot (docs/logging-slot-plan.md, step 3): each request body as sent, and the stream written once with its text joined.
// The key goes in a header and is never in the trace.
test("the turn's trace holds the request body and one joined reply per round, never the key", async () => {
  const { routers } = fixture({
    reply: () =>
      stream(
        { id: "gen-1", model: "lab/model", choices: [{ delta: { content: "Hel" } }] },
        frame("lo", null),
        {
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 7, completion_tokens: 2 },
        },
        "[DONE]",
      ),
  });
  const open = (await routers.routes({ provider: "openrouter" }))[0];
  const events = [];
  const deltas = [];
  assert.equal(
    await routers.run({
      route: open,
      messages,
      systemChannel: true,
      onDelta: (text) => deltas.push(text),
      trace: (e) => events.push(e),
    }),
    "Hello",
  );
  const [request, reply] = events;
  assert.deepEqual(
    [request.kind, request.dir, request.round, request.path],
    ["request", "out", 0, "/chat/completions"],
  );
  assert.deepEqual(request.body.messages, wireMessages);
  assert.deepEqual(
    [reply.kind, reply.round, reply.id, reply.text, reply.finish_reason, reply.frames],
    ["reply", 0, "gen-1", deltas.join(""), "stop", 3],
  );
  assert.deepEqual(reply.usage, { prompt_tokens: 7, completion_tokens: 2 });
  assert.equal(events.length, 2);
  assert.ok(!JSON.stringify(events).includes(openKey));
});

test("a stream that fails mid-way still logs what it streamed, and a refused request its status", async () => {
  const { routers } = fixture({
    reply: () =>
      stream(frame("Half a"), {
        choices: [{ delta: { content: " reply" }, finish_reason: "error" }],
      }),
  });
  const open = (await routers.routes({ provider: "openrouter" }))[0];
  const events = [];
  await assert.rejects(
    routers.run({ route: open, messages, systemChannel: true, trace: (e) => events.push(e) }),
  );
  const reply = events.find((e) => e.kind === "reply");
  assert.deepEqual([reply.complete, reply.text], [false, "Half a"]);
  assert.match(reply.error, /could not finish/);
  const refused = fixture({
    reply: () => Response.json({ error: { message: "no" } }, { status: 429 }),
  });
  const route = (await refused.routers.routes({ provider: "openrouter" }))[0];
  const seen = [];
  await assert.rejects(
    refused.routers.run({ route, messages, systemChannel: true, trace: (e) => seen.push(e) }),
  );
  assert.deepEqual(
    seen.filter((e) => e.kind === "status").map((e) => e.status),
    [429],
  );
});
