import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { createClaude } from "../src/claude.ts";

// Claude Code with JAI's tools as its own (`nativeTools`), against a stand-in that asks JAI's server for them.
const definitions = [
  {
    name: "look",
    description: "Looks an item up.",
    inputSchema: { type: "object", properties: { item: { type: "string" } } },
    parallel: true,
  },
];
const look = (...items) => items.map((item) => ({ name: "mcp__jai__look", arguments: { item } }));

async function setup(t, options) {
  const dir = await mkdtemp(join(tmpdir(), "jai-claude-native-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = join(dir, "claude.mjs");
  await copyFile(new URL("fixtures/claude-native-cli.mjs", import.meta.url), script);
  await chmod(script, 0o700);
  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({
      auth: {
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        subscriptionType: "max",
      },
      ...options,
    }),
  );
  const claude = createClaude({ resolveCommand: async () => script, nativeTools: true });
  const [route] = await claude.routes();
  const log = async (type) =>
    (await readFile(join(dir, "log.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === type);
  const calls = [];
  const run = (
    more = {},
    answer = ({ arguments: { item } }) => ({ content: `${item} found`, isError: false }),
  ) => {
    const shown = [],
      rounds = [];
    return claude
      .run({
        route,
        chatPick: true,
        systemChannel: true,
        messages: [
          { role: "system", instructions: true, content: "Be brief." },
          { role: "user", content: "Old" },
          { role: "assistant", content: "Old answer" },
          { role: "user", content: "Hello" },
        ],
        tools: {
          definitions,
          call: async (call) => {
            calls.push(call);
            return answer(call);
          },
        },
        onDelta: (text) => shown.push(text),
        onRound: (round) => rounds.push(round),
        ...more,
      })
      .then((reply) => ({ reply, shown: shown.join(""), rounds }));
  };
  return { run, log, calls };
}

test("Claude calls JAI's tools as its own: JAI runs them, and each result goes back to its call", async (t) => {
  let running = 0,
    most = 0;
  const { run, log, calls } = await setup(t, {
    replies: [
      { text: "Looking.", calls: look("a", "b") },
      { calls: look("c") },
      { text: ["Found", "all."] },
    ],
  });
  const { reply, shown, rounds } = await run({}, async ({ arguments: { item } }) => {
    most = Math.max(most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running--;
    return { content: `${item} found`, isError: item === "b" };
  });
  assert.equal(reply, "Looking.\n\nFound\n\nall.");
  assert.equal(shown, reply);
  assert.equal(most, 2, "what may run side by side does");
  assert.deepEqual(
    calls.map((c) => [c.name, c.arguments.item]),
    [
      ["look", "a"],
      ["look", "b"],
      ["look", "c"],
    ],
  );
  assert.deepEqual(
    (await log("result")).map(({ content, isError }) => [content[0].text, isError ?? false]).sort(),
    [
      ["a found", false],
      ["b found", true],
      ["c found", false],
    ],
  );
  assert.deepEqual(
    rounds.map((r) => [r.toolCalls, r.usage]),
    [2, 1, 0].map((n) => [n, { inputTokens: 11, outputTokens: 3, cachedTokens: 2 }]),
  );
  const [start, ...more] = await log("start");
  assert.equal(more.length, 0, "one process for the reply");
  assert.deepEqual(
    start.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    // eslint-disable-next-line no-unused-vars -- Remove the host-only parallel flag before comparing.
    definitions.map(({ parallel, ...d }) => d),
  );
  assert.match(start.system, /^Be brief\./);
  assert.match(start.system, /`look` is `mcp__jai__look`/);
  assert.ok(!start.args.includes("--safe-mode") && !start.args.includes("--json-schema"));
  for (const [flag, value] of [
    ["--setting-sources", ""],
    ["--tools", ""],
    ["--allowedTools", "mcp__jai__*"],
  ])
    assert.equal(start.args[start.args.indexOf(flag) + 1], value);
  assert.ok(
    start.args.includes("--strict-mcp-config") && start.args.includes("--no-session-persistence"),
  );
  assert.deepEqual(
    (await log("said")).map(({ content }) => content.map(({ text }) => text)),
    [
      [
        '{"role":"user","content":"Old"}',
        '{"role":"assistant","content":"Old answer"}',
        "Message to answer now:\nHello",
      ],
    ],
  );
});

test("the server takes only who knows this reply's secret, which is in no argument or log, and ends with the reply", async (t) => {
  const { run, log } = await setup(t, { replies: [{ calls: look("a") }, { text: "ok" }] });
  const traced = [];
  let refused;
  await run({ trace: (event) => traced.push(event) }, async () => {
    const [{ server }] = await log("start");
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    refused = await Promise.all(
      [
        {},
        { Authorization: "Bearer no" },
        { Authorization: `${server.headers.Authorization}x` },
      ].map(async (headers) => (await fetch(server.url, { method: "POST", headers, body })).status),
    );
    // Another machine cannot reach it.
    const own = Object.values(networkInterfaces())
      .flat()
      .find((address) => address.family === "IPv4" && !address.internal);
    if (own)
      await assert.rejects(
        fetch(server.url.replace("127.0.0.1", own.address), { method: "POST", headers: {}, body }),
      );
    return { content: "x", isError: false };
  });
  assert.deepEqual(refused, [401, 401, 401]);
  const [{ server, mode, args }] = await log("start");
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\//);
  assert.equal(mode, "600");
  const secret = server.headers.Authorization.slice("Bearer ".length);
  assert.ok(secret.length >= 40);
  assert.ok(!JSON.stringify([args, traced]).includes(secret));
  await assert.rejects(fetch(server.url, { method: "POST", headers: server.headers, body: "{}" }));
});

test("what the user says in the middle of a reply is a message of its own, also when it comes too late for the turn", async (t) => {
  for (const late of [false, true]) {
    const { run, log } = await setup(t, {
      replies: [{ calls: look("a"), late }, { text: "One." }, ...(late ? [{ text: "Two." }] : [])],
    });
    let said = false;
    const { reply } = await run({
      pollSteering: () => (said ? [] : ((said = true), ["And the blue one."])),
    });
    assert.deepEqual((await log("said"))[1].content, [{ type: "text", text: "And the blue one." }]);
    assert.deepEqual((await log("result"))[0].content, [{ type: "text", text: "a found" }]);
    assert.equal(reply, late ? "One.\n\nTwo." : "One.", `late: ${late}`);
  }
});

test("at the context limit the model is asked for a checkpoint, and calls it still makes are refused", async (t) => {
  const { run, log, calls } = await setup(t, {
    replies: [{ calls: look("a") }, { calls: look("b") }, { text: "Checkpoint: a is read." }],
  });
  const { reply } = await run({
    route: {
      id: "claude:terminal:claude-opus-5-5",
      provider: "claude",
      model: "claude-opus-5-5",
      profileId: "terminal",
      contextWindow: 10_000,
    },
    // Nearly all of the 26,000 characters a turn may hold on this window.
    messages: [{ role: "user", content: "long ".repeat(4600) }],
  });
  assert.deepEqual(reply, { content: "Checkpoint: a is read.", checkpoint: true });
  assert.equal(calls.length, 1);
  assert.match(
    (await log("said"))[1].content[0].text,
    /^JAI: the context budget for this turn is used/,
  );
  assert.match((await log("result"))[1].content[0].text, /^JAI: no more tool calls are possible/);
});

test("a model that will not stop calling fails the reply", async (t) => {
  const { run } = await setup(t, {
    replies: Array.from({ length: 12 }, () => ({ calls: look("a") })),
  });
  const tools = {
    definitions,
    exhausted: true,
    call: async () => ({ content: "no", isError: true }),
  };
  await assert.rejects(run({ tools }), /could not complete the tool calls/);
});

test("a call by a wrong name or with broken arguments is not run; Claude Code says why, and the reply goes on", async (t) => {
  const { run, calls } = await setup(t, {
    replies: [
      {
        calls: [
          { name: "look", arguments: { item: "a" } },
          { name: "mcp__jai__look", json: '{"item":' },
        ],
      },
      { calls: look("b") },
      { text: "ok" },
    ],
  });
  // Claude Code goes on at once, while JAI is still busy: what it writes meanwhile is not lost.
  const pollSteering = () => new Promise((resolve) => setTimeout(resolve, 60, []));
  assert.equal((await run({ pollSteering })).reply, "ok");
  assert.deepEqual(
    calls.map((c) => c.arguments.item),
    ["b"],
  );
});

test("a call that is whole is run also when its message was cut off, or did not stream", async (t) => {
  const { run, log, calls } = await setup(t, {
    replies: [
      {
        stop: "max_tokens",
        calls: [...look("a"), { name: "mcp__jai__look", json: "", cut: true }],
      },
      // Nothing whole: Claude Code deals with it, and JAI runs nothing.
      { stop: "max_tokens", calls: [{ name: "mcp__jai__look", json: "", cut: true }] },
      {
        stop: "max_tokens",
        calls: [...look("d"), { name: "mcp__jai__look", json: '{"it', cut: true }],
      },
      { unstreamed: true, calls: look("b", "c") },
      { text: "ok" },
    ],
  });
  assert.equal((await run()).reply, "ok");
  assert.deepEqual(calls.map((c) => c.arguments.item).sort(), ["a", "b", "c", "d"]);
  const given = (await log("result")).map(({ content }) => content[0].text);
  for (const item of ["a", "b", "c", "d"]) assert.ok(given.includes(`${item} found`), item);
});

test("every request counts in the usage, also one that the loop did not ask for by itself", async (t) => {
  const used = (rounds) => rounds.reduce((n, r) => n + r.usage.inputTokens, 0);
  let said = false;
  const late = await setup(t, {
    replies: [{ calls: look("a"), late: true }, { text: "One." }, { text: "Two." }],
  });
  const { rounds } = await late.run({
    pollSteering: () => (said ? [] : ((said = true), ["And that."])),
  });
  assert.deepEqual([rounds.length, used(rounds)], [2, 33], "three requests of 11");
  // A reply of one round says the size of its last request, which is what the engine starts its count from.
  const single = await setup(t, {
    replies: [
      { stop: "max_tokens", calls: [{ name: "mcp__jai__look", json: "", cut: true }] },
      { text: "ok" },
    ],
  });
  assert.equal(used((await single.run()).rounds), 11);
  const refused = await setup(t, {
    replies: [{ calls: look("a") }, { calls: look("a") }, { text: "ok" }],
  });
  const tools = {
    definitions,
    exhausted: true,
    call: async () => ({ content: "no", isError: true }),
  };
  assert.equal(used((await refused.run({ tools })).rounds), 33);
});

test("once Claude Code has left, the calls it still had waiting are not run", async (t) => {
  const { run, calls } = await setup(t, { replies: [{ calls: look("a", "b", "c"), crash: true }] });
  const one = { ...definitions[0], parallel: false };
  await assert.rejects(
    run({
      tools: {
        definitions: [one],
        call: async (call) => {
          calls.push(call);
          await new Promise((resolve) => setTimeout(resolve, 300));
          return { content: "x", isError: false };
        },
      },
    }),
    /ended before returning a result/,
  );
  assert.equal(calls.length, 1);
});

test("a picture goes back with its result, and counts by its size as a picture", async (t) => {
  const { run, log } = await setup(t, { replies: [{ calls: look("a") }, { text: "A cat." }] });
  const image = {
    type: "image",
    mimeType: "image/png",
    data: "A".repeat(400_000),
    width: 800,
    height: 600,
  };
  const { rounds } = await run({}, () => ({
    content: "The picture.",
    isError: false,
    images: [image],
  }));
  assert.deepEqual((await log("result"))[0].content, [
    { type: "text", text: "The picture." },
    { type: "image", data: image.data, mimeType: "image/png" },
  ]);
  const { requestChars, requestBytes } = rounds[1];
  assert.ok(requestBytes > 400_000 && requestChars < 20_000, `${requestChars} characters`);
});

test("a process that dies between rounds fails the reply with its reason, and Stop ends it at once", async (t) => {
  const dies = await setup(t, { replies: [{ calls: look("a"), crash: true }] });
  await assert.rejects(
    dies.run({}, async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { content: "x", isError: false };
    }),
    (error) =>
      /ended before returning a result/.test(error.message) && /fatal: crashed/.test(error.stderr),
  );
  const stops = await setup(t, { replies: [{ calls: look("a") }] });
  const controller = new AbortController();
  await assert.rejects(
    stops.run({ signal: controller.signal }, async () => {
      controller.abort();
      controller.signal.throwIfAborted();
    }),
    { name: "AbortError" },
  );
  assert.equal((await stops.log("stopped")).length, 1);
});

test("a refused cache mark is sent again with the other lifetime; other tools than JAI's end the reply", async (t) => {
  const marked = await setup(t, {
    refuseMark: true,
    replies: [{ calls: look("a") }, { text: "ok" }],
  });
  assert.equal((await marked.run()).reply, "ok");
  assert.equal((await marked.log("start")).length, 2);
  assert.equal(marked.calls.length, 1);
  for (const tools of [["mcp__jai__look", "Bash"], ["mcp__other__look"], []]) {
    const { run } = await setup(t, { tools, replies: [] });
    await assert.rejects(run(), tools.length ? /unexpected tools/ : /could not reach JAI's tools/);
  }
  const { run } = await setup(t, { servers: [{ name: "mail" }], replies: [] });
  await assert.rejects(run(), /unexpected tools/);
});

test("a Claude Code that does not name the call it asks for is told to be updated", async (t) => {
  const { run, log } = await setup(t, {
    oldClient: true,
    replies: [{ calls: look("a") }, { text: "ok" }],
  });
  await run();
  assert.match((await log("result"))[0].content[0].text, /^Update Claude Code/);
});
