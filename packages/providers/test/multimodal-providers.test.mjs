import test from "node:test";
import assert from "node:assert/strict";
import { createChatGPT } from "../src/chatgpt.ts";
import { createKeyedRouters } from "../src/keyed-routers.ts";
import { createTransport } from "../src/index.ts";
import { formatTextFilePart } from "@jai/plugin-api/media";

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 64,
  0, 0, 0, 64,
]);
const PDF_BYTES = Buffer.from("%PDF-1.7\n%fixture\n1 0 obj\n<<>>\nendobj\n");
const LARGE_PNG_B64 = Buffer.alloc(12_000, 0x41).toString("base64");
const PNG_B64 = PNG_BYTES.toString("base64");
const PDF_B64 = PDF_BYTES.toString("base64");

const chatgptAccount = {
  id: "acc-1",
  subject: "sub",
  connected: true,
  label: "ChatGPT",
  revision: 1,
};
const sse = (frames, sep = "\n\n") =>
  new Response(
    frames.map((f) => `data: ${typeof f === "string" ? f : JSON.stringify(f)}${sep}`).join(""),
    {
      headers: { "Content-Type": "text/event-stream" },
    },
  );

const chatgptFinal = (text = "ok") =>
  sse([
    { type: "response.output_text.delta", delta: text },
    { type: "response.completed", response: { usage: { input_tokens: 20, output_tokens: 4 } } },
  ]);

const keyedFinal = (text = "ok") =>
  sse([
    {
      choices: [{ delta: { content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 4 },
    },
  ]);

test("capability advertisement for ChatGPT and keyed routers respects catalog metadata and defaults", async () => {
  const chatgpt = createChatGPT({
    accounts: { list: async () => [chatgptAccount], accessToken: async () => "tok" },
    fetch: async () =>
      Response.json({
        models: [
          {
            slug: "gpt-default",
            display_name: "GPT Default",
            visibility: "list",
            context_window: 128000,
          },
          {
            slug: "gpt-img-only",
            display_name: "GPT Img",
            visibility: "list",
            input_modalities: ["text", "image"],
          },
          {
            slug: "gpt-text-only",
            display_name: "GPT Text",
            visibility: "list",
            input_modalities: ["text"],
          },
          {
            slug: "gpt-cap-obj",
            display_name: "GPT Cap",
            visibility: "list",
            capabilities: { images: true, pdf: false },
          },
          {
            slug: "gpt-vision-false",
            display_name: "GPT Vision False",
            visibility: "list",
            capabilities: { vision: false },
          },
          {
            slug: "gpt-multi",
            display_name: "GPT Multi",
            visibility: "list",
            input_modalities: ["text", "image", "file"],
          },
        ],
      }),
  });
  const gptRoutes = await chatgpt.routes();
  assert.equal(gptRoutes[0].supportsImages, false);
  assert.equal(gptRoutes[0].supportedImageFormats, undefined);
  assert.equal(gptRoutes[0].supportsPdf, false);
  assert.equal(gptRoutes[1].supportsImages, true);
  assert.equal(gptRoutes[1].supportsPdf, false);
  assert.equal(gptRoutes[2].supportsImages, false);
  assert.equal(gptRoutes[2].supportedImageFormats, undefined);
  assert.equal(gptRoutes[2].supportsPdf, false);
  assert.equal(gptRoutes[3].supportsImages, true);
  assert.equal(gptRoutes[3].supportsPdf, false);
  assert.equal(gptRoutes[4].supportsImages, false);
  assert.equal(gptRoutes[4].supportedImageFormats, undefined);
  assert.equal(gptRoutes[4].supportsPdf, false);
  assert.equal(gptRoutes[5].supportsImages, true);
  assert.deepEqual(gptRoutes[5].supportedImageFormats, [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
  ]);
  assert.equal(gptRoutes[5].supportsPdf, true);

  const routers = createKeyedRouters({
    getKey: async (id) => (id === "openrouter" ? "or-key" : null),
    fetch: async (url) => {
      if (url.endsWith("/key")) return Response.json({ data: { label: "k" } });
      return Response.json({
        data: [
          { id: "lab/text", name: "Text Only" },
          {
            id: "lab/vision",
            name: "Vision",
            architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
          },
          {
            id: "lab/multi",
            name: "Multi",
            architecture: {
              input_modalities: ["text", "image", "file"],
              output_modalities: ["text"],
            },
          },
        ],
      });
    },
  });
  const keyedRoutes = await routers.routes({ provider: "openrouter" });
  assert.equal(keyedRoutes[0].supportsImages, false);
  assert.equal(keyedRoutes[0].supportsPdf, false);
  assert.equal(keyedRoutes[0].supportedImageFormats, undefined);
  assert.equal(keyedRoutes[1].supportsImages, true);
  assert.equal(keyedRoutes[1].supportsPdf, false);
  assert.deepEqual(keyedRoutes[1].supportedImageFormats, [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
  ]);
  assert.equal(keyedRoutes[2].supportsImages, true);
  assert.equal(keyedRoutes[2].supportsPdf, true);
  assert.deepEqual(keyedRoutes[2].supportedImageFormats, [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
  ]);
});

test("wire formats for text+image, image-only (no empty text blocks), PDF, and text_file for ChatGPT and keyed routers", async () => {
  const textPart = {
    type: "text_file",
    filename: "notes.ts",
    mimeType: "text/typescript",
    text: "export const x = 1;",
  };
  const imgPart = {
    type: "image",
    mimeType: "image/png",
    filename: "shot.png",
    width: 64,
    height: 64,
    data: PNG_B64,
  };
  const pdfPart = {
    type: "pdf",
    mimeType: "application/pdf",
    filename: "doc.pdf",
    pageCount: 2,
    data: PDF_B64,
  };
  const expectedTextFile = formatTextFilePart(textPart);

  // ChatGPT
  {
    const bodies = [];
    const api = createChatGPT({
      retry: { attempts: 0 },
      accounts: { list: async () => [chatgptAccount], accessToken: async () => "tok" },
      fetch: async (url, init) => {
        if (url.endsWith("/models"))
          return Response.json({
            models: [
              {
                slug: "gpt-5",
                display_name: "GPT-5",
                visibility: "list",
                context_window: 128000,
                input_modalities: ["text", "image", "file"],
              },
            ],
          });
        bodies.push(JSON.parse(init.body));
        return chatgptFinal();
      },
    });
    const [route] = await api.routes();
    await api.run({
      route,
      messages: [{ role: "user", content: "Look", parts: [imgPart, pdfPart, textPart] }],
    });
    await api.run({ route, messages: [{ role: "user", content: "   ", parts: [imgPart] }] });
    assert.deepEqual(bodies[0].input.at(-1), {
      role: "user",
      content: [
        { type: "input_text", text: "Look" },
        { type: "input_image", image_url: `data:image/png;base64,${PNG_B64}` },
        {
          type: "input_file",
          filename: "doc.pdf",
          file_data: `data:application/pdf;base64,${PDF_B64}`,
        },
        { type: "input_text", text: expectedTextFile },
      ],
    });
    assert.deepEqual(bodies[1].input.at(-1), {
      role: "user",
      content: [{ type: "input_image", image_url: `data:image/png;base64,${PNG_B64}` }],
    });
  }

  // Keyed routers
  {
    const bodies = [];
    const routers = createKeyedRouters({
      retry: { attempts: 0 },
      getKey: async (id) => (id === "openrouter" ? "or-key" : null),
      fetch: async (url, init) => {
        if (url.endsWith("/key")) return Response.json({ data: { label: "k" } });
        if (url.endsWith("/models/user")) {
          return Response.json({
            data: [
              {
                id: "lab/multi",
                name: "Multi",
                architecture: {
                  input_modalities: ["text", "image", "file"],
                  output_modalities: ["text"],
                },
              },
            ],
          });
        }
        bodies.push(JSON.parse(init.body));
        return keyedFinal();
      },
    });
    const [route] = await routers.routes({ provider: "openrouter" });
    await routers.run({
      route,
      messages: [{ role: "user", content: "Look", parts: [imgPart, pdfPart, textPart] }],
    });
    await routers.run({ route, messages: [{ role: "user", content: "", parts: [imgPart] }] });
    await routers.run({ route, messages: [{ role: "user", content: "Plain text" }] });
    assert.deepEqual(bodies[0].messages, [
      {
        role: "user",
        content: [
          { type: "text", text: "Look" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_B64}` } },
          {
            type: "file",
            file: { filename: "doc.pdf", file_data: `data:application/pdf;base64,${PDF_B64}` },
          },
          { type: "text", text: expectedTextFile },
        ],
      },
    ]);
    assert.deepEqual(bodies[1].messages, [
      {
        role: "user",
        content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_B64}` } }],
      },
    ]);
    assert.deepEqual(bodies[2].messages, [{ role: "user", content: "Plain text" }]);
  }
});

test("text-only session.size equals JSON.stringify(body).length bit-for-bit for ChatGPT and keyed routers", async () => {
  const msgs = [
    { role: "system", content: "Be brief", instructions: true },
    { role: "user", content: "Hello café" },
  ];

  // ChatGPT
  {
    let wireBody = "";
    const rounds = [];
    const api = createChatGPT({
      retry: { attempts: 0 },
      accounts: { list: async () => [chatgptAccount], accessToken: async () => "tok" },
      fetch: async (url, init) => {
        if (url.endsWith("/models"))
          return Response.json({
            models: [
              {
                slug: "gpt-5",
                display_name: "GPT-5",
                visibility: "list",
                context_window: 128000,
                input_modalities: ["text", "image", "file"],
              },
            ],
          });
        wireBody = init.body;
        return chatgptFinal();
      },
    });
    const [route] = await api.routes();
    const session = await api.open({ route, messages: msgs, systemChannel: true });
    assert.equal(session.size, wireBody ? wireBody.length : session.size);
    await api.run({ route, messages: msgs, systemChannel: true, onRound: (r) => rounds.push(r) });
    assert.equal(session.size, wireBody.length);
    assert.equal(rounds[0].requestChars, wireBody.length);
    assert.equal(rounds[0].requestBytes, Buffer.byteLength(wireBody, "utf8"));
  }

  // Keyed routers
  {
    let wireBody = "";
    const rounds = [];
    const routers = createKeyedRouters({
      retry: { attempts: 0 },
      getKey: async (id) => (id === "openrouter" ? "or-key" : null),
      fetch: async (url, init) => {
        if (url.endsWith("/key")) return Response.json({ data: { label: "k" } });
        if (url.endsWith("/models/user"))
          return Response.json({ data: [{ id: "lab/text", name: "Text" }] });
        wireBody = init.body;
        return keyedFinal();
      },
    });
    const [route] = await routers.routes({ provider: "openrouter" });
    const session = await routers.open({ route, messages: msgs, systemChannel: true });
    await routers.run({
      route,
      messages: msgs,
      systemChannel: true,
      onRound: (r) => rounds.push(r),
    });
    assert.equal(session.size, wireBody.length);
    assert.equal(rounds[0].requestChars, wireBody.length);
    assert.equal(rounds[0].requestBytes, Buffer.byteLength(wireBody, "utf8"));
  }
});

test("multimodal session.size excludes base64 bloat, RoundReport.requestBytes captures wire bytes, and multi-round tool calls preserve initial media", async () => {
  const bigImg = {
    type: "image",
    mimeType: "image/png",
    filename: "big.png",
    width: 512,
    height: 512,
    data: LARGE_PNG_B64,
  };
  const msgs = [{ role: "user", content: "Inspect image", parts: [bigImg] }];
  const tools = {
    definitions: [
      {
        name: "ping",
        description: "Ping",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
    ],
    call: async () => ({ content: "pong", isError: false }),
  };

  // ChatGPT
  {
    const bodies = [];
    const rounds = [];
    let callTurn = 0;
    const api = createChatGPT({
      retry: { attempts: 0 },
      accounts: { list: async () => [chatgptAccount], accessToken: async () => "tok" },
      fetch: async (url, init) => {
        if (url.endsWith("/models"))
          return Response.json({
            models: [
              {
                slug: "gpt-5",
                display_name: "GPT-5",
                visibility: "list",
                context_window: 128000,
                input_modalities: ["text", "image", "file"],
              },
            ],
          });
        bodies.push(init.body);
        if (++callTurn === 1) {
          return sse([
            {
              type: "response.output_item.done",
              item: {
                type: "function_call",
                namespace: "jai",
                call_id: "c1",
                name: "ping",
                arguments: "{}",
              },
            },
            {
              type: "response.completed",
              response: { usage: { input_tokens: 500, output_tokens: 5 } },
            },
          ]);
        }
        return chatgptFinal("done");
      },
    });
    const [route] = await api.routes();
    const session = await api.open({ route, messages: msgs, tools });
    assert.ok(session.size < LARGE_PNG_B64.length);
    assert.equal(
      await api.run({ route, messages: msgs, tools, onRound: (r) => rounds.push(r) }),
      "done",
    );
    assert.equal(rounds.length, 2);
    assert.equal(rounds[0].requestChars, session.size);
    assert.equal(rounds[0].requestBytes, Buffer.byteLength(bodies[0], "utf8"));
    assert.equal(rounds[1].requestBytes, Buffer.byteLength(bodies[1], "utf8"));
    assert.deepEqual(JSON.parse(bodies[1]).input[0], JSON.parse(bodies[0]).input[0]);
  }

  // Keyed routers
  {
    const bodies = [];
    const rounds = [];
    let callTurn = 0;
    const routers = createKeyedRouters({
      retry: { attempts: 0 },
      getKey: async (id) => (id === "openrouter" ? "or-key" : null),
      fetch: async (url, init) => {
        if (url.endsWith("/key")) return Response.json({ data: { label: "k" } });
        if (url.endsWith("/models/user"))
          return Response.json({
            data: [
              {
                id: "lab/multi",
                name: "Multi",
                architecture: {
                  input_modalities: ["text", "image", "file"],
                  output_modalities: ["text"],
                },
              },
            ],
          });
        bodies.push(init.body);
        if (++callTurn === 1) {
          return sse([
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      { index: 0, id: "c1", function: { name: "ping", arguments: "{}" } },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 500, completion_tokens: 5 },
            },
          ]);
        }
        return keyedFinal("done");
      },
    });
    const [route] = await routers.routes({ provider: "openrouter" });
    const session = await routers.open({ route, messages: msgs, tools });
    assert.ok(session.size < LARGE_PNG_B64.length);
    assert.equal(
      await routers.run({ route, messages: msgs, tools, onRound: (r) => rounds.push(r) }),
      "done",
    );
    assert.equal(rounds.length, 2);
    assert.equal(rounds[0].requestChars, session.size);
    assert.equal(rounds[0].requestBytes, Buffer.byteLength(bodies[0], "utf8"));
    assert.equal(rounds[1].requestBytes, Buffer.byteLength(bodies[1], "utf8"));
    assert.deepEqual(JSON.parse(bodies[1]).messages[0], JSON.parse(bodies[0]).messages[0]);
  }
});

test("open() rejects unsupported media on text-only keyed routes before any fetch", async () => {
  let fetchCount = 0;
  const routers = createKeyedRouters({
    retry: { attempts: 0 },
    getKey: async (id) => (id === "openrouter" ? "or-key" : null),
    fetch: async (url) => {
      fetchCount++;
      if (url.endsWith("/key")) return Response.json({ data: { label: "k" } });
      return Response.json({
        data: [
          { id: "lab/text", name: "Text Only" },
          {
            id: "lab/vision",
            name: "Vision",
            architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
          },
        ],
      });
    },
  });
  const [textRoute, visionRoute] = await routers.routes({ provider: "openrouter" });
  const before = fetchCount;

  await assert.rejects(
    routers.open({
      route: textRoute,
      messages: [
        {
          role: "user",
          content: "",
          parts: [{ type: "image", mimeType: "image/png", data: PNG_B64 }],
        },
      ],
    }),
    /does not support image/,
  );
  await assert.rejects(
    routers.open({
      route: textRoute,
      messages: [
        {
          role: "user",
          content: "",
          parts: [{ type: "pdf", mimeType: "application/pdf", filename: "a.pdf", data: PDF_B64 }],
        },
      ],
    }),
    /does not support PDF/,
  );
  await assert.rejects(
    routers.open({
      route: visionRoute,
      messages: [
        {
          role: "user",
          content: "",
          parts: [{ type: "pdf", mimeType: "application/pdf", filename: "a.pdf", data: PDF_B64 }],
        },
      ],
    }),
    /does not support PDF/,
  );
  assert.equal(fetchCount, before, "must not call fetch on unsupported media rejection");

  // Also test fresh router instance without prior routes() call using explicit textRoute
  let freshFetches = 0;
  const freshRouters = createKeyedRouters({
    getKey: async () => "or-key",
    fetch: async () => {
      freshFetches++;
      return new Response("unexpected", { status: 500 });
    },
  });
  await assert.rejects(
    freshRouters.open({
      route: textRoute,
      messages: [
        {
          role: "user",
          content: "",
          parts: [{ type: "image", mimeType: "image/png", data: PNG_B64 }],
        },
      ],
    }),
    /does not support image/,
  );
  assert.equal(freshFetches, 0);
});

test("UTF-8 wire-byte guard rejects multi-byte non-ASCII boundary and oversized second tool round before POST", async () => {
  // Second tool round crossing maxRequestBytes rejected before second POST across adapters
  const tools = {
    definitions: [
      {
        name: "big",
        description: "Big",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
    ],
    call: async () => ({ content: "x".repeat(600), isError: false }),
  };

  // Keyed routers 2nd round guard
  {
    let postCount = 0;
    const routers = createKeyedRouters({
      retry: { attempts: 0 },
      maxRequestBytes: 900,
      getKey: async (id) => (id === "openrouter" ? "or-key" : null),
      fetch: async (url) => {
        if (url.endsWith("/key")) return Response.json({ data: { label: "k" } });
        if (url.endsWith("/models/user"))
          return Response.json({ data: [{ id: "lab/text", name: "Text" }] });
        postCount++;
        return sse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: "c1", function: { name: "big", arguments: "{}" } }],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
        ]);
      },
    });
    const [route] = await routers.routes({ provider: "openrouter" });
    await assert.rejects(
      routers.run({ route, messages: [{ role: "user", content: "go" }], tools }),
      /exceeds the 900-byte wire limit/,
    );
    assert.equal(postCount, 1);
  }

  // ChatGPT 2nd round guard
  {
    let postCount = 0;
    const gpt = createChatGPT({
      retry: { attempts: 0 },
      maxRequestBytes: 900,
      accounts: { list: async () => [chatgptAccount], accessToken: async () => "tok" },
      fetch: async (url) => {
        if (url.endsWith("/models"))
          return Response.json({
            models: [
              {
                slug: "gpt-5",
                display_name: "GPT-5",
                visibility: "list",
                context_window: 128000,
                input_modalities: ["text", "image", "file"],
              },
            ],
          });
        postCount++;
        return sse([
          {
            type: "response.output_item.done",
            item: {
              type: "function_call",
              namespace: "jai",
              call_id: "c1",
              name: "big",
              arguments: "{}",
            },
          },
          {
            type: "response.completed",
            response: { usage: { input_tokens: 10, output_tokens: 5 } },
          },
        ]);
      },
    });
    const [route] = await gpt.routes();
    await assert.rejects(
      gpt.run({ route, messages: [{ role: "user", content: "go" }], tools }),
      /exceeds the 900-byte wire limit/,
    );
    assert.equal(postCount, 1);
  }
});

test("cooldowns() propagates contextWindow, supportsImages, supportedImageFormats, and supportsPdf", async () => {
  let clock = 1_700_000_000_000;
  const geminiRoute = {
    id: "antigravity:default:id1:gemini-3.8-flash",
    provider: "antigravity",
    model: "gemini-3.8-flash",
    displayName: "Gemini 3.8 Flash",
    account: "g@example.invalid",
    contextWindow: 131_072,
    supportsImages: true,
    supportedImageFormats: ["image/png", "image/jpeg", "image/webp"],
    supportsPdf: true,
  };
  const transport = createTransport({
    now: () => clock,
    antigravity: {
      routes: async () => [geminiRoute],
      run: async () => {
        throw Object.assign(new Error("quota"), {
          code: "QUOTA_EXHAUSTED",
          resetSeconds: clock / 1000 + 120,
        });
      },
    },
  });
  await transport.routes();
  await assert.rejects(
    transport.run({ route: geminiRoute, messages: [{ role: "user", content: "hi" }] }),
    /quota/,
  );
  const cooldowns = transport.cooldowns();
  assert.equal(cooldowns.length, 1);
  assert.equal(cooldowns[0].contextWindow, 131_072);
  assert.equal(cooldowns[0].supportsImages, true);
  assert.deepEqual(cooldowns[0].supportedImageFormats, ["image/png", "image/jpeg", "image/webp"]);
  assert.equal(cooldowns[0].supportsPdf, true);
});
