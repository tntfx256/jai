import test from "node:test";
import assert from "node:assert/strict";
import {
  ContextExhaustedError,
  createContextBudget,
  createToolBudget,
  invalidCall,
  maxToolCalls,
  maxToolRounds,
  sseEvents,
  streamTimeout,
} from "../src/native-tools.ts";

// A bridge bounds each result once, before it is sent, and reports what it appends.
const send = (budget, name, size) => budget.bound(name, "x".repeat(size));

test("a result under half the room is sent whole, and nothing is ever handed back for rewriting", () => {
  const budget = createContextBudget({ contextWindow: 100_000 });
  const out = send(budget, "bash", 10_000);
  assert.equal(out.length, 10_000);
  assert.equal(budget.size, 10_000);
  assert.equal(typeof budget.add, "undefined");
  assert.equal(typeof budget.fit, "undefined");
});

test("an oversized result is cut once to an excerpt with a note on how to read more, per tool", () => {
  const budget = createContextBudget({ contextWindow: 100_000 });
  const text = "a".repeat(12_000) + "b".repeat(6000);
  const out = budget.bound("bash", text);
  assert.ok(out.length <= 16_000);
  assert.match(
    out,
    /^a+\n\[Output of bash cut from 18000 to about 16000 characters to fit the context\. Run a narrower command .*nextCursor\.\]\n[ab]+$/s,
  );
  assert.match(
    createContextBudget({ contextWindow: 100_000 }).bound("web_fetch", text),
    /Next cursor header/,
  );
  assert.match(
    createContextBudget({ contextWindow: 100_000 }).bound("web_search", text),
    /narrower query/,
  );
  assert.match(
    createContextBudget({ contextWindow: 100_000 }).bound("read", text),
    /smaller range/,
  );
});

test("each result may take at most half the room left, so a round of parallel results shrinks geometrically and stays under the soft budget", () => {
  const budget = createContextBudget({ contextWindow: 10_000 }, 0, { trigger: 0.5 });
  assert.equal(budget.soft, 20_000);
  const sizes = Array.from({ length: 8 }, () => send(budget, "bash", 16_000).length);
  assert.ok(sizes[0] <= 10_000 && sizes[1] < sizes[0]);
  assert.ok(sizes.every((n) => n >= 100));
  assert.ok(budget.size <= budget.soft + 8 * 1000, String(budget.size));
});

test("exhausted needs a finished tool round and under 3,000 characters of room", () => {
  const budget = createContextBudget({ contextWindow: 10_000 }, 25_000);
  assert.equal(budget.exhausted, false);
  budget.endRound();
  assert.equal(budget.exhausted, true);
  const roomy = createContextBudget({ contextWindow: 100_000 }, 10_000);
  roomy.endRound();
  assert.equal(roomy.exhausted, false);
});

test("a result that the hard limit leaves no room for is withheld at first send, and check() throws only above the hard limit", () => {
  const budget = createContextBudget({ contextWindow: 10_000 });
  assert.equal(budget.hard, 32_000);
  budget.note(31_000);
  const out = send(budget, "bash", 5000);
  assert.equal(out, "[withheld: context full]");
  assert.doesNotThrow(() => budget.check());
  budget.note(3000);
  assert.throws(
    () => budget.check(),
    (error) =>
      error instanceof ContextExhaustedError &&
      !error.code &&
      /Start a new chat/.test(error.message),
  );
});

test("never throws when the context window is unknown, and uses the default soft budget", () => {
  const budget = createContextBudget({});
  assert.equal(budget.hard, Infinity);
  assert.equal(budget.soft, 83_200);
  budget.note(5_000_000);
  assert.doesNotThrow(() => budget.check());
  assert.doesNotThrow(() => createContextBudget(undefined).check());
});

test("does not split a surrogate pair at either end of an excerpt", () => {
  const budget = createContextBudget({ contextWindow: 10_000 });
  const out = budget.bound("bash", "😀".repeat(20_000));
  assert.doesNotMatch(
    out,
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
  );
});

test("the tool budget refuses calls past the backstop and reports when it is spent", async () => {
  const seen = [];
  const tools = {
    definitions: [{ name: "a" }],
    exhausted: false,
    call: async (call) => {
      seen.push(call.id);
      return { content: "ok", isError: false };
    },
  };
  const budget = createToolBudget(tools);
  assert.equal(budget.spent, false);
  tools.exhausted = true;
  assert.equal(budget.spent, true);
  tools.exhausted = false;
  for (let i = 0; i < maxToolCalls; i++)
    assert.equal((await budget.call({ id: `c${i}`, name: "a", arguments: {} })).isError, false);
  assert.equal(budget.spent, true);
  const refused = await budget.call({ id: "late", name: "a", arguments: {} });
  assert.equal(refused.isError, true);
  assert.equal(seen.length, maxToolCalls);
  const rounded = createToolBudget(tools);
  for (let i = 0; i < maxToolRounds; i++) rounded.endRound();
  assert.equal(rounded.spent, true);
});

test("a stream deadline is for the first answer and for silence, never for the length of the reply", async () => {
  // A stream that sends part of an answer every 20 ms for a second outlives 400 ms deadlines, because each part resets them.
  const watch = streamTimeout(undefined, { connectMs: 400, idleMs: 400, stallMs: 60_000 });
  const started = Date.now();
  while (Date.now() - started < 1000) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    watch.touch();
    watch.progress();
  }
  assert.equal(watch.signal.aborted, false);
  await new Promise((resolve) => watch.signal.addEventListener("abort", resolve, { once: true }));
  assert.equal(watch.signal.reason.name, "TimeoutError");
  assert.equal(watch.signal.reason.transient, true);
  assert.match(watch.signal.reason.message, /sent nothing/);
  const slow = streamTimeout(undefined, { connectMs: 20, idleMs: 60_000 });
  await new Promise((resolve) => slow.signal.addEventListener("abort", resolve, { once: true }));
  assert.match(slow.signal.reason.message, /did not answer/);
  const done = streamTimeout(undefined, { connectMs: 20 });
  done.done();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(done.signal.aborted, false);
  const controller = new AbortController();
  const linked = streamTimeout(controller.signal);
  controller.abort(new Error("stopped"));
  assert.equal(linked.signal.reason.message, "stopped");
  linked.done();
});

test("the shared event reader joins data lines, handles a split chunk and a missing final blank line, and bounds one event", async () => {
  const body = (parts) =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const p of parts) c.enqueue(new TextEncoder().encode(p));
          c.close();
        },
      }),
    ).body;
  const read = async (parts, options) => {
    const out = [];
    for await (const data of sseEvents(body(parts), options)) out.push(data);
    return out;
  };
  let chunks = 0;
  assert.deepEqual(
    await read(['event: a\r\ndata: {"x"', ":1}\r\n\r\ndata: one\ndata: two\n\ndata: last"], {
      onChunk: () => chunks++,
    }),
    ['{"x":1}', "one\ntwo", "last"],
  );
  assert.equal(chunks, 2);
  await assert.rejects(
    read(["data: " + "x".repeat(200)], { maxEventBytes: 100, tooLarge: "Too large." }),
    /Too large/,
  );
  const none = [];
  for await (const data of sseEvents(null)) none.push(data);
  assert.deepEqual(none, []);
  await assert.rejects(
    (async () => {
      for await (const _ of sseEvents(null, { missing: "No stream" }));
    })(),
    /No stream/,
  );
});

test("a call the model got wrong is described so it can correct it", () => {
  const tools = {
    definitions: [
      {
        name: "bash",
        description: "",
        inputSchema: {
          type: "object",
          properties: { command: { type: "string", maxLength: 5 } },
          required: ["command"],
          additionalProperties: false,
        },
      },
    ],
    call: async () => ({ content: "" }),
  };
  assert.equal(invalidCall(tools, "bash", { command: "ls" }), undefined);
  assert.match(
    invalidCall(tools, "bash", {}),
    /^Invalid arguments for bash\. Call it again with arguments that match: \{"type":"object"/,
  );
  assert.match(invalidCall(tools, "bash", { command: "too long" }), /Invalid arguments/);
  assert.match(invalidCall(tools, "bash", { command: "ls", extra: 1 }), /Invalid arguments/);
  assert.match(invalidCall(tools, "bash", {}, false), /not valid JSON/);
  assert.match(invalidCall(tools, "rm", {}), /Unknown or unavailable tool: rm/);
  // Every type the tool contracts use is understood: a boolean and a bounded integer are checked, not refused.
  const typed = {
    definitions: [
      {
        name: "edit",
        description: "",
        inputSchema: {
          type: "object",
          properties: { all: { type: "boolean" }, n: { type: "integer", minimum: 1, maximum: 5 } },
          additionalProperties: false,
        },
      },
    ],
    call: async () => ({ content: "" }),
  };
  assert.equal(invalidCall(typed, "edit", { all: true, n: 5 }), undefined);
  assert.match(invalidCall(typed, "edit", { all: "yes" }), /Invalid arguments/);
  assert.match(invalidCall(typed, "edit", { n: 6 }), /Invalid arguments/);
});

test("bytes that are not part of an answer keep the connection alive but never count as the model answering", async () => {
  const ended = (watch) =>
    new Promise((resolve) =>
      watch.signal.addEventListener("abort", () => resolve(watch.signal.reason), { once: true }),
    );
  const feed = (watch, ms) => {
    const timer = setInterval(() => watch.touch(), ms);
    watch.signal.addEventListener("abort", () => clearInterval(timer));
    return timer;
  };
  // Only comments arrive: bytes satisfy the connection's deadlines, but the stream still ends because no part of an answer came.
  const comments = streamTimeout(undefined, { connectMs: 50, idleMs: 50, stallMs: 300 });
  const began = Date.now();
  feed(comments, 10);
  const first = await ended(comments);
  assert.match(first.message, /sent no part of an answer/);
  assert.equal(first.transient, true);
  assert.ok(Date.now() - began >= 250);
  // The model answered once and then only keep-alives arrive: the stream may go on for stallMs, far longer than idleMs, and then ends.
  const pings = streamTimeout(undefined, { connectMs: 60_000, idleMs: 60, stallMs: 400 });
  const started = Date.now();
  pings.touch();
  pings.progress();
  feed(pings, 10);
  const stalled = await ended(pings);
  assert.match(stalled.message, /sent no part of an answer/);
  assert.ok(Date.now() - started >= 350);
  // Silence on the wire is still cut after idleMs, even while the model's clock has room.
  const silent = streamTimeout(undefined, { connectMs: 60_000, idleMs: 60, stallMs: 60_000 });
  silent.touch();
  silent.progress();
  assert.match((await ended(silent)).message, /sent nothing/);
  // The stall ceiling is never shorter than the idle deadline a provider asked for.
  const long = streamTimeout(undefined, { connectMs: 60_000, idleMs: 60_000 });
  long.done();
});
