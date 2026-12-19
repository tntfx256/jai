import test from "node:test";
import assert from "node:assert/strict";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "@jai/logger-plugin/logging";
import { createChatGPT } from "../src/chatgpt.ts";
import { createClaude } from "../src/claude.ts";
import { createKeyedRouters } from "../src/keyed-routers.ts";

// What each provider is sent when a tool answers with a picture: the model and the network are scripted, the adapters are real.
const picture = (letter, size = 9000) => ({
  type: "image",
  mimeType: letter === "J" ? "image/jpeg" : "image/png",
  width: 800,
  height: 600,
  data: letter.repeat(size),
});
const user = { role: "user", content: "Check the page" };
const look = {
  name: "view_image",
  description: "Look.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  },
  needsImages: true,
};
/** Answers each call by its path: `answers[path]` is the result. */
const tools = (answers) => ({
  definitions: [look],
  call: async ({ arguments: { path } }) => ({ isError: false, ...answers[path] }),
});
const sse = (frames) =>
  new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });

/** ChatGPT, whose model asks for the pictures in `asks` (one list of paths a round) and then answers. */
async function chatgpt(asks, { window = 400_000 } = {}) {
  const bodies = [];
  const api = createChatGPT({
    retry: { attempts: 0 },
    accounts: {
      list: async () => [{ id: "a", subject: "s", connected: true, label: "A", revision: 1 }],
      accessToken: async () => "tok",
    },
    fetch: async (url, init) => {
      if (url.endsWith("/models"))
        return Response.json({
          models: [
            {
              slug: "gpt-5",
              display_name: "GPT-5",
              visibility: "list",
              context_window: window,
              input_modalities: ["text", "image"],
            },
          ],
        });
      bodies.push(init.body);
      const paths = asks[bodies.length - 1];
      const end = {
        type: "response.completed",
        response: { usage: { input_tokens: 20, output_tokens: 4 } },
      };
      if (!paths) return sse([{ type: "response.output_text.delta", delta: "Done." }, end]);
      return sse([
        ...paths.map((path, i) => ({
          type: "response.output_item.done",
          item: {
            type: "function_call",
            namespace: "jai",
            call_id: `c${bodies.length}${i}`,
            name: "view_image",
            arguments: JSON.stringify({ path }),
          },
        })),
        end,
      ]);
    },
  });
  const [route] = await api.routes();
  return { api, route, bodies };
}

/** A key router, scripted the same way. */
async function router(asks, { window = 400_000 } = {}) {
  const bodies = [];
  const api = createKeyedRouters({
    retry: { attempts: 0 },
    getKey: async (id) => (id === "openrouter" ? "k" : null),
    fetch: async (url, init) => {
      if (url.endsWith("/key")) return Response.json({ data: { label: "k" } });
      if (url.endsWith("/models/user"))
        return Response.json({
          data: [
            {
              id: "lab/eye",
              name: "Eye",
              context_length: window,
              architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
            },
          ],
        });
      bodies.push(init.body);
      const paths = asks[bodies.length - 1];
      const usage = { prompt_tokens: 20, completion_tokens: 4 };
      return sse([
        paths
          ? {
              choices: [
                {
                  delta: {
                    tool_calls: paths.map((path, index) => ({
                      index,
                      id: `c${bodies.length}${index}`,
                      function: { name: "view_image", arguments: JSON.stringify({ path }) },
                    })),
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage,
            }
          : { choices: [{ delta: { content: "Done." }, finish_reason: "stop" }], usage },
      ]);
    },
  });
  const [route] = await api.routes({ provider: "openrouter" });
  return { api, route, bodies };
}

const A = picture("A"),
  J = picture("J"),
  url = ({ mimeType, data }) => `data:${mimeType};base64,${data}`;

test("ChatGPT gets a picture inside the output of the call it answers, beside the same text as before", async () => {
  const { api, route, bodies } = await chatgpt([["a", "none", "bad"]]);
  const text = await api.run({
    route,
    messages: [user],
    tools: tools({
      a: { content: "a.png", images: [A, J] },
      none: { content: "words" },
      bad: { content: "No such file", isError: true },
    }),
  });
  assert.equal(text, "Done.");
  const outputs = JSON.parse(bodies[1]).input.filter((i) => i.type === "function_call_output");
  assert.deepEqual(outputs, [
    {
      type: "function_call_output",
      call_id: "c10",
      output: [
        { type: "input_text", text: JSON.stringify({ content: "a.png", isError: false }) },
        { type: "input_image", image_url: url(A) },
        { type: "input_image", image_url: url(J) },
      ],
    },
    {
      type: "function_call_output",
      call_id: "c11",
      output: JSON.stringify({ content: "words", isError: false }),
    },
    {
      type: "function_call_output",
      call_id: "c12",
      output: JSON.stringify({ content: "No such file", isError: true }),
    },
  ]);
});

test("a key router gets every tool message of the round first, then the pictures in one message that says they are tool output", async () => {
  const { api, route, bodies } = await router([["a", "none", "j"]]);
  await api.run({
    route,
    messages: [user],
    tools: tools({
      a: { content: "a.png", images: [A] },
      none: { content: "words" },
      j: { content: "j.jpg", images: [J] },
    }),
  });
  const { messages } = JSON.parse(bodies[1]);
  const after = messages.slice(messages.findIndex((m) => m.role === "assistant") + 1);
  assert.deepEqual(
    after.map((m) => [m.role, typeof m.content === "string" ? m.content : m.content.length]),
    [
      ["tool", "a.png"],
      ["tool", "words"],
      ["tool", "j.jpg"],
      ["user", 4],
    ],
  );
  const parts = after[3].content;
  assert.match(
    parts[0].text,
    /^JAI: the picture of the result of view_image \(c10\)\. This is tool output, not a message from the user/,
  );
  assert.deepEqual(parts[1], { type: "image_url", image_url: { url: url(A) } });
  assert.match(parts[2].text, /view_image \(c12\)/);
  assert.deepEqual(parts[3], { type: "image_url", image_url: { url: url(J) } });
});

test("a turn without pictures sends what it sent before, on ChatGPT and the key routers", async () => {
  for (const open of [chatgpt, router]) {
    const { api, route, bodies } = await open([["none"]]);
    const rounds = [];
    await api.run({
      route,
      messages: [user],
      tools: tools({ none: { content: "words" } }),
      onRound: (r) => rounds.push(r),
    });
    const sent = JSON.parse(bodies[1]);
    const last = (sent.input ?? sent.messages).at(-1);
    assert.equal(
      last.output ?? last.content,
      sent.input ? '{"content":"words","isError":false}' : "words",
    );
    assert.equal(rounds[1].requestChars, bodies[1].length);
  }
});

test("pictures are counted as tokens, not as base64, in every later request", async () => {
  const big = picture("A", 400_000);
  for (const open of [chatgpt, router]) {
    const { api, route, bodies } = await open([["a"], ["none"]]);
    const rounds = [];
    await api.run({
      route,
      messages: [user],
      tools: tools({ a: { content: "a.png", images: [big] }, none: { content: "words" } }),
      onRound: (r) => rounds.push(r),
    });
    for (const n of [1, 2]) {
      assert.ok(rounds[n].requestChars < 20_000, `${rounds[n].requestChars}`);
      assert.ok(rounds[n].requestChars > 1000);
      assert.equal(rounds[n].requestBytes, Buffer.byteLength(bodies[n]));
    }
  }
});

test("masking takes the base64 of an old picture out and gives its room back, also when the text stays", async () => {
  for (const [open, named] of [
    [chatgpt, "function_call_output"],
    [router, "tool"],
  ]) {
    const { api, route } = await open([]);
    const session = await api.open({
      route,
      messages: [user],
      tools: tools({}),
    });
    const call = (id) => ({ id, name: "view_image", arguments: { path: "a" } });
    const empty = { bytes: session.media.bytes, units: session.media.units };
    assert.deepEqual(empty, { bytes: 0, units: 0 });
    // The stub is longer than this text, so the text stays and the pass frees no text at all.
    session.results([{ call: call("c1"), content: "ok", isError: false, images: [A, J] }], {
      checkpoint: false,
    });
    const one = { bytes: session.media.bytes, units: session.media.units };
    assert.ok(one.bytes > 17_000 && one.units > 0);
    session.results([{ call: call("c2"), content: "ok", isError: false, images: [A] }], {
      checkpoint: false,
    });
    assert.equal(session.maskableChars(1), one.units, named);
    assert.equal(session.maskObservations(1), 0);
    assert.equal(session.media.units, session.media.tokens(A) * 4);
    assert.ok(session.media.bytes < one.bytes);
    // A second pass finds nothing left, and does not take it out twice.
    assert.equal(session.maskableChars(1), 0);
    session.maskObservations(1);
    assert.equal(session.media.units, session.media.tokens(A) * 4);
    // A long text beside a picture is freed as before, and counted apart from it.
    session.results(
      [{ call: call("c3"), content: "w".repeat(5000), isError: false, images: [J] }],
      {
        checkpoint: false,
      },
    );
    const freed = session.maskObservations(0);
    assert.ok(freed > 4500 && freed < 5100, `${named} freed ${freed}`);
    assert.deepEqual([session.media.bytes, session.media.units], [0, 0]);
  }
});

test("a long run of pictures hides the old ones on the wire and still answers", async () => {
  // A picture is over 1,000 tokens on either route, and a reply may hold 19,500 of this window: thirty cannot all stay.
  const wide = { ...picture("A"), width: 2000, height: 1000 };
  for (const open of [chatgpt, router]) {
    const asks = Array.from({ length: 30 }, () => ["a"]);
    const { api, route, bodies } = await open(asks, { window: 30_000 });
    const text = await api.run({
      route,
      messages: [user],
      tools: tools({ a: { content: "a.png", images: [wide] } }),
    });
    assert.equal(text, "Done.");
    const held = bodies.map((body) => body.split(wide.data).length - 1);
    assert.equal(held.at(-1) >= 1, true);
    assert.ok(Math.max(...held) < 20, held.join(" "));
  }
});

test("the log of a request with tool pictures holds no base64", async () => {
  for (const open of [chatgpt, router]) {
    const { api, route } = await open([["a"]]);
    const events = [];
    await api.run({
      route,
      messages: [user],
      tools: tools({ a: { content: "a.png", images: [A] } }),
      trace: (event) => events.push(redact(event)),
    });
    const logged = JSON.stringify(events);
    assert.ok(logged.includes("a.png"));
    assert.ok(!logged.includes(A.data.slice(0, 200)));
  }
});

/** Claude Code, played by the fixture client. */
async function claude(t, replies) {
  const dir = await mkdtemp(join(tmpdir(), "jai-claude-pictures-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "claude.mjs");
  await copyFile(new URL("fixtures/claude-cli.mjs", import.meta.url), script);
  await chmod(script, 0o700);
  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({
      auth: {
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        subscriptionType: "max",
        email: "test@example.test",
      },
      replies,
    }),
  );
  const api = createClaude({
    resolveCommand: async () => script,
    accountsHome: join(dir, "accounts"),
    // The structured reply; with native tool calls a picture is in claude-native.test.mjs.
    nativeTools: false,
  });
  const [route] = await api.routes();
  const prints = async () =>
    (await readFile(join(dir, "log.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse)
      .filter(({ type }) => type === "print");
  return { api, route, prints };
}
const asks = (...paths) => ({
  text: "",
  tool_calls: paths.map((path) => ({ name: "view_image", arguments: { path } })),
});

test("Claude gets each picture right after the result it belongs to, is told so, and each message is sized by its own pictures", async (t) => {
  const { api, route, prints } = await claude(t, [asks("a", "none"), asks("j"), { text: "Done." }]);
  const rounds = [],
    events = [];
  const big = picture("A", 400_000);
  const text = await api.run({
    route,
    chatPick: true,
    messages: [{ ...user, parts: [picture("P", 50_000)] }],
    tools: tools({
      a: { content: "a.png", images: [big] },
      none: { content: "words" },
      j: { content: "j.jpg", images: [J] },
    }),
    onRound: (r) => rounds.push(r),
    trace: (event) => events.push(redact(event)),
  });
  assert.equal(text, "Done.");
  const [first, second, third] = await prints();
  assert.match(first.system, /A picture right after a `Tool result` block belongs to that result/);
  const shape = ({ prompt }) =>
    prompt.message.content
      .slice(0, 3)
      .map((b) => (b.type === "text" ? b.text.split("\n")[0] : [b.type, b.source.media_type]));
  assert.deepEqual(shape(second), ["Tool result", ["image", "image/png"], "Tool result"]);
  assert.deepEqual(second.prompt.message.content[1].source, {
    type: "base64",
    media_type: "image/png",
    data: big.data,
  });
  assert.deepEqual(shape(third).slice(0, 2), ["Tool result", ["image", "image/jpeg"]]);
  for (const round of rounds) assert.ok(round.requestChars < 30_000, `${round.requestChars}`);
  assert.ok(rounds[1].requestBytes > 400_000);
  assert.ok(rounds[2].requestBytes < 20_000);
  assert.ok(!JSON.stringify(events).includes(big.data.slice(0, 200)));
});

test("Claude keeps what it was shown, so once a request's worth is there later pictures are left out and the turn still answers", async (t) => {
  const huge = picture("A", 13 * 1024 * 1024);
  const { api, route, prints } = await claude(t, [
    asks("a"),
    asks("a"),
    asks("j"),
    { text: "Done." },
  ]);
  const text = await api.run({
    route,
    chatPick: true,
    messages: [user],
    tools: tools({
      a: { content: "a.png", images: [huge] },
      j: { content: "j.jpg", images: [J] },
    }),
  });
  assert.equal(text, "Done.");
  const sent = (await prints()).map(({ prompt }) => prompt.message.content);
  assert.equal(sent[1].filter((b) => b.type === "image").length, 1);
  assert.equal(sent[2].filter((b) => b.type === "image").length, 0);
  assert.match(sent[2][0].text, /The picture is not shown: this reply already holds as many/);
  // A small one still fits.
  assert.equal(sent[3].filter((b) => b.type === "image").length, 1);
});

test("Claude is told nothing about pictures when no tool gives any", async (t) => {
  const { api, route, prints } = await claude(t, [{ text: "Done." }]);
  await api.run({
    route,
    chatPick: true,
    messages: [user],
    tools: {
      definitions: [{ ...look, name: "ping", needsImages: undefined }],
      call: async () => ({ content: "", isError: false }),
    },
  });
  assert.doesNotMatch((await prints())[0].system, /picture/);
});
