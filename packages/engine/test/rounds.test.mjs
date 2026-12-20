import test from "node:test";
import assert from "node:assert/strict";
import {
  OutputLimitError,
  CHECKPOINT_PROMPT,
  ContextExhaustedError,
  DOOM_LOOP_THRESHOLD,
  canonicalJson,
  createContextBudget,
  doomLoopPrompt,
  formatMaskedToolResult,
  isTransient,
  runRounds,
} from "../src/rounds.ts";

// A scripted session: each step is the text a request streams and the calls it ends with.
function scripted(steps, { size = 100, contextWindow = 100_000 } = {}) {
  const log = { sends: [], results: [], before: [] };
  let n = 0;
  return {
    log,
    size,
    contextWindow,
    async send({ final, onText }) {
      const step = steps[n++];
      log.sends.push({ final });
      if (!step) throw new Error("script ended");
      if (step.throw) throw step.throw;
      for (const part of step.text ?? []) onText(part);
      return { calls: step.calls ?? [], chars: step.chars ?? 10, usage: step.usage };
    },
    async beforeCall(call) {
      log.before.push(call.id);
    },
    results(results, options) {
      log.results.push({ results, ...options });
    },
  };
}
const host = (run = async (call) => ({ content: `ran ${call.name}`, isError: false })) => ({
  definitions: [{ name: "bash", description: "", inputSchema: { type: "object" } }],
  call: run,
  exhausted: false,
});
const call = (id, args = { command: "ls" }) => ({ id, name: "bash", arguments: args });

test("a reply without tool calls returns its text and reports the first request's usage", async () => {
  const usage = [];
  const session = scripted([{ text: ["Hel", "lo"], usage: { inputTokens: 7 } }]);
  assert.equal(await runRounds(session, { onUsage: (u) => usage.push(u) }), "Hello");
  assert.deepEqual(usage, [{ inputTokens: 7 }]);
  assert.deepEqual(session.log.sends, [{ final: false }]);
});

test("tool rounds run in order, results go back in call order, and visible rounds are separated by a blank line", async () => {
  const deltas = [],
    usage = [];
  const session = scripted([
    { text: ["\n", "Looking."], calls: [call("a"), call("b")], usage: { inputTokens: 5 } },
    { text: ["  "], calls: [call("c")], usage: { inputTokens: 50 } },
    { text: ["Done."] },
  ]);
  const out = await runRounds(session, {
    tools: host(),
    onDelta: (d) => deltas.push(d),
    onUsage: (u) => usage.push(u),
  });
  assert.equal(out, "\nLooking.\n\nDone.");
  assert.equal(deltas.join(""), out);
  assert.deepEqual(usage, [{ inputTokens: 5 }]);
  assert.deepEqual(session.log.before, ["a", "b", "c"]);
  assert.deepEqual(
    session.log.results.map((r) => r.results.map((x) => [x.call.id, x.content, x.isError])),
    [
      [
        ["a", "ran bash", false],
        ["b", "ran bash", false],
      ],
      [["c", "ran bash", false]],
    ],
  );
  assert.ok(session.log.results.every((r) => r.checkpoint === false));
});

test("a call the session could not read is answered with its error and never dispatched", async () => {
  const ran = [];
  const session = scripted([
    { calls: [{ ...call("bad"), invalid: "Invalid arguments for bash." }, call("ok")] },
    { text: ["Fixed."] },
  ]);
  await runRounds(session, {
    tools: host(async (c) => {
      ran.push(c.id);
      return { content: "ok", isError: false };
    }),
  });
  assert.deepEqual(ran, ["ok"]);
  assert.deepEqual(
    session.log.results[0].results.map((r) => [r.call.id, r.content, r.isError]),
    [
      ["bad", "Invalid arguments for bash.", true],
      ["ok", "ok", false],
    ],
  );
});

test("once the engine refuses calls the next request is final and forbids them", async () => {
  const tools = host(async () => {
    tools.exhausted = true;
    return { content: "This turn has used its tool calls.", isError: true };
  });
  const session = scripted([{ calls: [call("a")] }, { text: ["Answer."] }]);
  assert.equal(await runRounds(session, { tools }), "Answer.");
  assert.deepEqual(session.log.sends, [{ final: false }, { final: true }]);
  assert.equal(session.log.results[0].checkpoint, false);
});

test("with the context budget used after a tool round, the session is told to place the checkpoint instruction and the reply is a checkpoint", async () => {
  // A 10,000-token window has a 26,000-character soft budget: the request already fills it.
  const session = scripted([{ calls: [call("a")] }, { text: ["Checkpoint: next step X."] }], {
    size: 25_000,
    contextWindow: 10_000,
  });
  const out = await runRounds(session, { tools: host() });
  assert.deepEqual(out, { content: "Checkpoint: next step X.", checkpoint: true });
  assert.deepEqual(session.log.sends, [{ final: false }, { final: true }]);
  assert.equal(session.log.results[0].checkpoint, true);
  assert.match(CHECKPOINT_PROMPT, /Checkpoint:/);
});

test("an aborted signal stops the loop before the next request", async () => {
  const controller = new AbortController();
  const session = scripted([{ calls: [call("a")] }, { text: ["never"] }]);
  await assert.rejects(
    runRounds(session, {
      tools: host(async () => {
        controller.abort(new Error("stopped"));
        return { content: "x", isError: false };
      }),
      signal: controller.signal,
    }),
    /stopped/,
  );
  assert.equal(session.log.sends.length, 1);
});

const failing = (error, then) => {
  let n = 0;
  const session = scripted(then);
  const send = session.send;
  session.send = async (options) => {
    if (n++ === 0) {
      options.onText(error.text ?? "");
      throw error.error;
    }
    return send(options);
  };
  return session;
};
const transientError = () => Object.assign(new Error("Service failed (503)"), { transient: true });
const fast = { attempts: 2, delayMs: () => 0 };

test("a transient failure before any text is shown sends the same request again", async () => {
  const session = failing({ error: transientError() }, [{ text: ["Recovered."] }]);
  assert.equal(await runRounds(session, { retry: fast }), "Recovered.");
});

test("a failed fetch or a stream the peer closed counts as transient", async () => {
  for (const error of [new TypeError("fetch failed"), new TypeError("terminated")]) {
    assert.equal(await runRounds(failing({ error }, [{ text: ["ok"] }]), { retry: fast }), "ok");
    assert.equal(isTransient(error), true);
  }
  assert.equal(isTransient(new TypeError("x is not a function")), false);
});

test("a failure after text was shown, a usage limit and an ordinary error are not retried", async () => {
  await assert.rejects(
    runRounds(failing({ error: transientError(), text: "Partial" }, [{ text: ["never"] }]), {
      retry: fast,
    }),
    /503/,
  );
  await assert.rejects(
    runRounds(
      failing({ error: Object.assign(transientError(), { code: "QUOTA_EXHAUSTED" }) }, [
        { text: ["never"] },
      ]),
      { retry: fast },
    ),
    { code: "QUOTA_EXHAUSTED" },
  );
  await assert.rejects(
    runRounds(failing({ error: new Error("Bad request (400)") }, [{ text: ["never"] }]), {
      retry: fast,
    }),
    /400/,
  );
});

test("retries stop at the attempt limit, wait the configured delay, and end with an abort", async () => {
  const waits = [];
  const always = {
    size: 1,
    send: async () => {
      throw transientError();
    },
    results() {},
  };
  await assert.rejects(
    runRounds(always, {
      retry: {
        attempts: 2,
        delayMs: (n) => {
          waits.push(n);
          return 0;
        },
      },
    }),
    /503/,
  );
  assert.deepEqual(waits, [1, 2]);
  const controller = new AbortController();
  await assert.rejects(
    runRounds(always, {
      signal: controller.signal,
      retry: {
        attempts: 5,
        delayMs: () => {
          controller.abort(new Error("stopped"));
          return 10_000;
        },
      },
    }),
    /stopped/,
  );
});

test("a retried tool round does not repeat a call: tools run only after a complete answer", async () => {
  const ran = [];
  let n = 0;
  const session = scripted([{ calls: [call("a")] }, { text: ["Done."] }]);
  const send = session.send;
  session.send = async (options) => {
    if (n++ === 1) throw transientError();
    return send(options);
  };
  assert.equal(
    await runRounds(session, {
      tools: host(async (c) => {
        ran.push(c.id);
        return { content: "ok", isError: false };
      }),
      retry: fast,
    }),
    "Done.",
  );
  assert.deepEqual(ran, ["a"]);
});

test("consecutive calls to read-only tools run together, others run alone in order, and results go back in call order", async () => {
  const definitions = [
    { name: "read", description: "", inputSchema: { type: "object" }, parallel: true },
    { name: "write", description: "", inputSchema: { type: "object" } },
  ];
  const started = [],
    finished = [];
  let running = 0,
    peak = 0;
  const tools = {
    definitions,
    exhausted: false,
    call: async (c) => {
      started.push(c.id);
      running++;
      peak = Math.max(peak, running);
      // Later calls finish first, so the order of the results cannot come from the order of completion.
      await new Promise((resolve) =>
        setTimeout(resolve, c.name === "read" ? 40 - 10 * Number(c.id.slice(1)) : 5),
      );
      running--;
      finished.push(c.id);
      return { content: `result ${c.id}`, isError: false };
    },
  };
  const c = (id, name) => ({ id, name, arguments: {} });
  const session = scripted([
    {
      calls: [
        c("r1", "read"),
        c("r2", "read"),
        c("r3", "read"),
        c("w4", "write"),
        c("r5", "read"),
        { ...c("r6", "read"), invalid: "bad" },
        c("r7", "read"),
      ],
    },
    { text: ["Done."] },
  ]);
  await runRounds(session, { tools });
  assert.deepEqual(started, ["r1", "r2", "r3", "w4", "r5", "r7"]);
  assert.equal(peak, 3);
  assert.deepEqual(finished.slice(0, 3), ["r3", "r2", "r1"]);
  assert.ok(
    finished.indexOf("w4") > finished.indexOf("r1") &&
      finished.indexOf("r5") > finished.indexOf("w4"),
  );
  assert.deepEqual(
    session.log.results[0].results.map((r) => r.content),
    ["result r1", "result r2", "result r3", "result w4", "result r5", "bad", "result r7"],
  );
  // The account check runs once per group, before its first call starts.
  assert.deepEqual(session.log.before, ["r1", "w4", "r5", "r7"]);
});

test("a request reports the size the session put on the wire, and a request that got no answer is reported as failed", async () => {
  const reports = [];
  let n = 0;
  const session = {
    size: 100,
    contextWindow: 100_000,
    async send({ onRequest }) {
      onRequest(5000 + n);
      if (n++ === 0) return { calls: [call("a")], chars: 10, usage: { inputTokens: 1 } };
      throw Object.assign(new Error("down"), { transient: true });
    },
    results() {},
  };
  await assert.rejects(
    runRounds(session, {
      tools: host(),
      onRound: (r) => reports.push(r),
      retry: { attempts: 1, delayMs: () => 0 },
    }),
    /down/,
  );
  assert.deepEqual(
    reports.map((r) => [r.n, r.requestChars, r.retries, r.failed === true, r.usage?.inputTokens]),
    [
      [0, 5000, 0, false, 1],
      [1, 5002, 1, true, undefined],
    ],
  );
  // A session that does not report a size falls back to the running estimate.
  const estimated = [];
  await runRounds(scripted([{ text: ["hi"] }], { size: 321 }), {
    onRound: (r) => estimated.push(r.requestChars),
  });
  assert.deepEqual(estimated, [321]);
});

test("calls the model could not form count against the backstop, so a model that keeps sending them is stopped", async () => {
  const bad = (id) => ({ id, name: "bash", arguments: null, invalid: "not valid JSON" });
  // Every round holds 50 malformed calls. Without counting them the loop would run to its round limit.
  let sends = 0,
    finals = 0;
  const session = {
    size: 100,
    contextWindow: 10_000_000,
    async send({ final, onText }) {
      sends++;
      if (final) {
        finals++;
        onText("Stopped.");
        return { calls: [], chars: 0 };
      }
      return { calls: Array.from({ length: 50 }, (_, i) => bad(`c${sends}-${i}`)), chars: 10 };
    },
    results() {},
  };
  let ran = 0;
  assert.equal(
    await runRounds(session, {
      tools: host(async () => {
        ran++;
        return { content: "ok", isError: false };
      }),
    }),
    "Stopped.",
  );
  assert.equal(ran, 0);
  // 200 calls are four rounds of 50; the fifth request is the final one.
  assert.equal(sends, 5);
  assert.equal(finals, 1);
});

test("a request the user stopped is reported with what it sent, but not as failed", async () => {
  const controller = new AbortController(),
    reports = [];
  const session = {
    size: 100,
    contextWindow: 100_000,
    async send({ onRequest }) {
      onRequest(900);
      controller.abort(new Error("stopped"));
      throw controller.signal.reason;
    },
    results() {},
  };
  await assert.rejects(
    runRounds(session, { signal: controller.signal, onRound: (r) => reports.push(r) }),
    /stopped/,
  );
  assert.deepEqual(
    reports.map((r) => [r.requestChars, r.failed]),
    [[900, undefined]],
  );
});

test("automatic skips initial rate-limit retries but retains pinned and continuation retries", async () => {
  const rate = () => Object.assign(new Error("429"), { code: "RATE_LIMITED", transient: true });
  await assert.rejects(
    runRounds(failing({ error: rate() }, [{ text: ["unexpected"] }]), {
      retryRateLimits: false,
      retry: fast,
    }),
    { code: "RATE_LIMITED" },
  );
  assert.equal(
    await runRounds(failing({ error: rate() }, [{ text: ["pinned"] }]), { retry: fast }),
    "pinned",
  );
  assert.equal(
    await runRounds(failing({ error: transientError() }, [{ text: ["recovered"] }]), {
      retryRateLimits: false,
      retry: fast,
    }),
    "recovered",
  );
  const session = scripted([
    { calls: [{ id: "1", name: "read", arguments: "{}" }] },
    { text: ["done"] },
  ]);
  const send = session.send.bind(session);
  let n = 0;
  session.send = async (options) => {
    if (n++ === 1) throw rate();
    return send(options);
  };
  assert.equal(
    await runRounds(session, { tools: host(), retryRateLimits: false, retry: fast }),
    "done",
  );
});

// Live calibration (#894). A 10,000-token window has a 6,500-token (26,000-unit) soft budget; a checkpoint comes once under 3,000 units are left.
const dense = (usage) =>
  scripted(
    [
      { calls: [call("a")], usage: { inputTokens: 300 } },
      { calls: [call("b")], usage: usage },
      { text: ["Checkpoint: next step X."] },
    ],
    { size: 1000, contextWindow: 10_000 },
  );

test("a provider count near the soft budget on a later round triggers the checkpoint that chars / 4 would miss", async () => {
  const usage = [];
  const live = dense({ inputTokens: 6000 });
  assert.deepEqual(await runRounds(live, { tools: host(), onUsage: (u) => usage.push(u) }), {
    content: "Checkpoint: next step X.",
    checkpoint: true,
  });
  assert.deepEqual(live.log.sends, [{ final: false }, { final: false }, { final: true }]);
  assert.deepEqual(
    live.log.results.map((r) => r.checkpoint),
    [false, true],
  );
  // Only the first request's usage is forwarded to the caller; every round's usage calibrates the budget.
  assert.deepEqual(usage, [{ inputTokens: 300 }]);
  // The same turn without a reported count stays at about a thousand characters and runs on.
  const blind = scripted([{ calls: [call("a")] }, { calls: [call("b")] }, { text: ["More."] }], {
    size: 1000,
    contextWindow: 10_000,
  });
  assert.equal(await runRounds(blind, { tools: host() }), "More.");
  assert.deepEqual(blind.log.sends, [{ final: false }, { final: false }, { final: false }]);
});

test("a count the provider did not report or reported wrongly leaves the chars / 4 estimate alone", async () => {
  for (const inputTokens of [undefined, NaN, Infinity, 0, -5, "6000"]) {
    const session = dense(inputTokens === undefined ? undefined : { inputTokens });
    session.log.sends.length = 0;
    const out = await runRounds(session, { tools: host() });
    assert.equal(out, "Checkpoint: next step X.", String(inputTokens));
    assert.deepEqual(
      session.log.results.map((r) => r.checkpoint),
      [false, false],
      String(inputTokens),
    );
    assert.deepEqual(
      session.log.sends,
      [{ final: false }, { final: false }, { final: false }],
      String(inputTokens),
    );
    const budget = createContextBudget({ contextWindow: 10_000 }, 1000);
    budget.calibrate(inputTokens);
    assert.equal(budget.size, 1000);
    assert.equal(budget.charsPerToken, 4);
  }
});

test("calibrate takes the provider count as the size, smooths tool-result density and bounds it to one to four characters per token", () => {
  // Fixed provider prompt overhead on the first measurement must not read as dense text.
  const budget = createContextBudget({ contextWindow: 200_000 }, 5800);
  budget.calibrate(13_500, 100);
  assert.equal(budget.size, 54_000);
  assert.equal(budget.charsPerToken, 4);
  // Small samples below minSampleChars (4,000) wait until enough tool-result characters accumulate.
  assert.equal(budget.bound("bash", "x".repeat(1200)).length, 1200);
  budget.calibrate(14_800, 50); // +1,300 tokens - 100 prev output = 1,200 tokens (1 c/t), still < 4,000 chars
  assert.equal(budget.charsPerToken, 4);
  // Plain prose follows (16,000 chars at 4,000 tokens): cumulative 17,200 chars / 5,200 tokens -> ~3.31 observed -> smoothed ~3.65, not 1.
  assert.equal(budget.bound("bash", "x".repeat(16_000)).length, 16_000);
  budget.calibrate(18_850, 50); // +4,050 tokens - 50 prev output = 4,000 result tokens
  assert.ok(budget.charsPerToken > 3.5 && budget.charsPerToken < 3.8, String(budget.charsPerToken));
  // Sustained 1 c/t tool results converge downward toward 1, clamped to [1, 4].
  for (let i = 0; i < 6; i++) {
    budget.bound("bash", "x".repeat(4000));
    budget.calibrate(18_850 + (i + 1) * 4050, 50);
  }
  assert.ok(budget.charsPerToken >= 1 && budget.charsPerToken < 1.1, String(budget.charsPerToken));
  // Sparser than four characters per token is never assumed.
  budget.bound("bash", "x".repeat(10_000));
  budget.calibrate(50_000, 50);
  assert.ok(budget.charsPerToken <= 4);
});

test("a turn may fill 65% of the window, whatever its size, and no more", () => {
  for (const [contextWindow, tokens] of [
    [32_000, 20_800],
    [200_000, 130_000],
    [272_000, 176_800],
    [500_000, 325_000],
    [1_000_000, 650_000],
  ])
    assert.equal(createContextBudget({ contextWindow }).soft, tokens * 4, `${contextWindow}`);
  // A turn well past the old cap of 200,000 tokens still has room for tools.
  const budget = createContextBudget({ contextWindow: 1_000_000 }, 4 * 600_000);
  budget.bound("bash", "x");
  assert.equal(budget.exhausted, false);
});

test("a count that is lower than an earlier one, above the window, or below counted characters cannot corrupt the budget", () => {
  const budget = createContextBudget({ contextWindow: 200_000 }, 100);
  budget.calibrate(6000, 50);
  assert.equal(budget.size, 24_000);
  budget.note(400);
  // Stale lower count is ignored.
  budget.calibrate(15, 50);
  assert.equal(budget.size, 24_400);
  // Bogus count above the model window is ignored and does not lock lastTokens.
  budget.calibrate(500_000, 50);
  assert.equal(budget.size, 24_400);
  assert.doesNotThrow(() => budget.check());
  // Next valid count is accepted.
  budget.calibrate(10_100, 50);
  assert.equal(budget.size, 40_400);
  // Floor at counted characters still protects against chronic under-reporting.
  const floor = createContextBudget({ contextWindow: 200_000 }, 20_000);
  floor.calibrate(15, 10);
  assert.equal(floor.size, 20_000);
});

test("a dense route lets fewer characters of a result in and charges each at its learned density", () => {
  const text = "x".repeat(100_000);
  const dense = createContextBudget({ contextWindow: 100_000 }, 18_000);
  dense.calibrate(43_000, 0);
  for (let i = 0; i < 3; i++) {
    dense.bound("bash", "x".repeat(4000));
    dense.calibrate(43_000 + (i + 1) * 4000, 0);
  }
  assert.ok(dense.charsPerToken < 2, String(dense.charsPerToken));
  const before = dense.size; // 220,000 of 260,000 soft
  const plainAtSame = createContextBudget({ contextWindow: 100_000 }, before);
  const a = plainAtSame.bound("bash", text),
    b = dense.bound("bash", text);
  assert.ok(a.length > b.length * 2, `${a.length} vs ${b.length}`);
  assert.equal(plainAtSame.size, before + a.length);
  assert.equal(dense.size, before + Math.ceil(b.length * (4 / dense.charsPerToken)));
  assert.match(b, /cut from 100000 to about \d+ characters/);
});

test("the hard limit applies to non-final requests, while final requests validate against the model window", () => {
  const budget = createContextBudget({ contextWindow: 10_000 });
  assert.doesNotThrow(() => budget.check());
  budget.calibrate(8100, 0);
  assert.throws(() => budget.check(false), ContextExhaustedError);
  assert.doesNotThrow(() => budget.check(true));
  budget.calibrate(9600, 0);
  assert.throws(() => budget.check(true), ContextExhaustedError);
});

test("an accepted request that crosses the hard limit mid-turn still sends its checkpoint instead of throwing ContextExhaustedError", async () => {
  // 10k window (hard = 8,000 tokens): 300 -> 8,100 tokens still leaves room for the checkpoint.
  const tenK = scripted(
    [
      { calls: [call("a")], usage: { inputTokens: 300, outputTokens: 10 } },
      { calls: [call("b")], usage: { inputTokens: 8100, outputTokens: 10 } },
      { text: ["Checkpoint: done at 8100."] },
    ],
    { size: 1000, contextWindow: 10_000 },
  );
  assert.deepEqual(await runRounds(tenK, { tools: host() }), {
    content: "Checkpoint: done at 8100.",
    checkpoint: true,
  });
  assert.deepEqual(tenK.log.sends, [{ final: false }, { final: false }, { final: true }]);

  // 32k window (hard = 25,600 tokens): accepted at 25,996 tokens checkpoints cleanly.
  const thirtyTwoK = scripted(
    [
      { calls: [call("a")], usage: { inputTokens: 1000, outputTokens: 10 } },
      { calls: [call("b")], usage: { inputTokens: 25_996, outputTokens: 10 } },
      { text: ["Checkpoint: done at 25996."] },
    ],
    { size: 1000, contextWindow: 32_000 },
  );
  assert.deepEqual(await runRounds(thirtyTwoK, { tools: host() }), {
    content: "Checkpoint: done at 25996.",
    checkpoint: true,
  });
  assert.deepEqual(thirtyTwoK.log.sends, [{ final: false }, { final: false }, { final: true }]);
});

test("95 to 120 parallel calls reserve space for every result and checkpoint without overflowing hard", async () => {
  for (const [count, payload] of [
    [95, "ok"],
    [120, "x".repeat(16_000)],
  ]) {
    let n = 0;
    const session = {
      size: 1000,
      contextWindow: 10_000,
      async send({ final, onText }) {
        if (final) {
          onText(`Checkpoint: ${count}.`);
          return { calls: [], chars: 0, usage: { inputTokens: 7800, outputTokens: 10 } };
        }
        const step = n++;
        return {
          calls: step === 0 ? [call("a")] : Array.from({ length: count }, (_, i) => call(`p${i}`)),
          chars: 10,
          usage: { inputTokens: step === 0 ? 250 : 7500, outputTokens: 10 },
        };
      },
      results() {},
    };
    const out = await runRounds(session, {
      tools: host(async () => ({ content: payload, isError: false })),
    });
    assert.deepEqual(out, { content: `Checkpoint: ${count}.`, checkpoint: true }, `${count} calls`);
  }
  // Framing reserve stays constant across a batch: zero mid-batch oscillation and total + framing stays within hard.
  const mid = createContextBudget({ contextWindow: 10_000 }, 15_000);
  const midOut = Array.from({ length: 120 }, (_, i) =>
    mid.bound("bash", "x".repeat(16_000), { size: 120, remaining: 119 - i }),
  );
  assert.ok(
    midOut[0].length > 24 && midOut.slice(1).every((o) => o === "[withheld: context full]"),
  );
  assert.ok(mid.size + 120 * 80 + 300 <= mid.hard, `${mid.size} with framing vs ${mid.hard}`);

  const tight = createContextBudget({ contextWindow: 10_000 }, 20_000);
  const tightOut = Array.from({ length: 120 }, (_, i) =>
    tight.bound("bash", "x".repeat(16_000), { size: 120, remaining: 119 - i }),
  );
  assert.ok(tightOut.every((o) => o === "[withheld: context full]"));
  assert.doesNotThrow(() => tight.check(true));
});

test("replayed reasoning tokens, opaque encrypted payloads and escaped JSON wire bloat do not skew density", async () => {
  // 1) Round 0 has 3,000 thinking tokens and 25,000 chars of opaque encrypted_content; prose results afterward still fit without an early checkpoint.
  let round = 0;
  const session = {
    size: 1000,
    contextWindow: 200_000,
    async send({ onText, onRequest }) {
      const r = round++;
      if (r === 0) {
        onRequest(2000);
        return {
          calls: [call("a")],
          chars: 25_000,
          usage: { inputTokens: 500, outputTokens: 3000 },
        };
      }
      if (r === 1) {
        onRequest(40_000);
        return {
          calls: [call("b")],
          chars: 50,
          usage: { inputTokens: 3500 + 250, outputTokens: 50 },
        };
      }
      if (r === 2) {
        onRequest(52_000);
        return {
          calls: [call("c")],
          chars: 50,
          usage: { inputTokens: 3750 + 50 + 1500, outputTokens: 50 },
        };
      }
      onText("Done.");
      return { calls: [], chars: 0, usage: { inputTokens: 5350, outputTokens: 20 } };
    },
    results() {},
  };
  const out = await runRounds(session, {
    tools: host(async () => ({
      content: round === 1 ? "x".repeat(1000) : "x".repeat(6000),
      isError: false,
    })),
  });
  assert.equal(out, "Done.");

  // 2) Double-escaped JSON on the wire (+10k wire chars for +6k raw JSON = 3k tokens) still learns ~2 c/t and triggers checkpoint on dense results.
  let jr = 0;
  const jsonSession = {
    size: 1000,
    contextWindow: 10_000,
    async send({ final, onText, onRequest }) {
      if (final) {
        onText("Checkpoint: json.");
        return { calls: [], chars: 0, usage: { inputTokens: 6500, outputTokens: 10 } };
      }
      const step = jr++;
      onRequest(1000 + step * 10_000);
      return {
        calls: [call(`j${step}`)],
        chars: 20,
        usage: { inputTokens: 250 + step * 3010, outputTokens: 10 },
      };
    },
    results() {},
  };
  const jsonOut = await runRounds(jsonSession, {
    tools: host(async () => ({ content: '{"k":"v"}'.repeat(666), isError: false })),
  });
  assert.deepEqual(jsonOut, { content: "Checkpoint: json.", checkpoint: true });
});

test("a 40-call round-0 dense burst on a 200k window stays well under the window before a second sample exists", async () => {
  let sends = 0,
    round1RawChars = 0;
  const session = {
    size: 20_000,
    contextWindow: 200_000,
    async send({ final, onText }) {
      sends++;
      if (final) {
        onText("Checkpoint: round 0 burst.");
        return { calls: [], chars: 0 };
      }
      return {
        calls: Array.from({ length: 40 }, (_, i) => call(`b${i}`)),
        chars: 100,
        usage: { inputTokens: 5000, outputTokens: 100 },
      };
    },
    results(res) {
      round1RawChars = res.reduce((n, r) => n + r.content.length, 0);
    },
  };
  const out = await runRounds(session, {
    tools: host(async () => ({ content: "x".repeat(16_000), isError: false })),
  });
  assert.deepEqual(out, { content: "Checkpoint: round 0 burst.", checkpoint: true });
  assert.equal(sends, 2);
  // At 2 chars/token, 5k base + round1RawChars / 2 must remain well inside the 200k window (never ~257k tokens).
  assert.ok(
    5000 + round1RawChars / 2 < 175_000,
    `real tokens at 2 c/t: ${5000 + round1RawChars / 2}`,
  );
});

test("bogus above-window and stale lower counts are ignored through runRounds", async () => {
  const session = scripted(
    [
      { calls: [call("a")], usage: { inputTokens: 300, outputTokens: 10 } },
      { calls: [call("b")], usage: { inputTokens: 500_000, outputTokens: 10 } }, // bogus > 10k window
      { calls: [call("c")], usage: { inputTokens: 15, outputTokens: 10 } }, // stale < 300
      { calls: [call("d")], usage: { inputTokens: 6000, outputTokens: 10 } }, // valid near soft
      { text: ["Checkpoint: recovered."] },
    ],
    { size: 1000, contextWindow: 10_000 },
  );
  const out = await runRounds(session, { tools: host() });
  assert.deepEqual(out, { content: "Checkpoint: recovered.", checkpoint: true });
  assert.deepEqual(session.log.sends, [
    { final: false },
    { final: false },
    { final: false },
    { final: false },
    { final: true },
  ]);
});

test("a result whose remaining hard room cannot even hold the truncation notice is withheld instead of pushing past the hard limit", () => {
  // 10,000-token window -> hard = 32,000. Leave 2,040 units -> hardRoom = 12 chars at density 2.5 (scale 1.6).
  const budget = createContextBudget({ contextWindow: 10_000 }, 2000);
  budget.calibrate(500, 0);
  budget.bound("bash", "x".repeat(4000));
  budget.calibrate(4500, 0); // 18,000 units, density = 2.5
  budget.note(budget.hard - budget.size - 2040); // 2,040 left under hard
  assert.equal(budget.bound("bash", "x".repeat(1000)), "[withheld: context full]");
  assert.doesNotThrow(() => budget.check());
});

test("bound() spills cut tool outputs to disk once, preserves original SpillMeta on re-bound, handles zero-cap spills, and forwards spill to RoundResult", async () => {
  const spills = [];
  const spill = (name, text) => {
    const entry = {
      path: `/tmp/spill/${name}-${spills.length + 1}.log`,
      bytes: Buffer.byteLength(text),
      lines: text.split("\n").length,
    };
    spills.push({ name, text, ...entry });
    return entry;
  };
  // 10k window -> soft = 26,000. Start at 20,000 so room/2 = 3,000.
  const budget = createContextBudget({ contextWindow: 10_000 }, 20_000, { spill });
  let capturedSpill;
  const cut = budget.bound("bash", "A".repeat(4000) + "\n" + "B".repeat(4000), {
    size: 1,
    remaining: 0,
    onSpill: (meta) => {
      capturedSpill = meta;
    },
  });
  assert.equal(spills.length, 1);
  assert.deepEqual(capturedSpill, { path: "/tmp/spill/bash-1.log", bytes: 8001, lines: 2 });
  assert.match(cut, /Full output \(8001 bytes, 2 lines\) spilled to \/tmp\/spill\/bash-1\.log\./);

  // If the tool already spilled the output with larger original metadata, re-bounding preserves the original bytes/lines/capped without re-spilling.
  let reusedSpill;
  const precut = budget.bound("bash", "C".repeat(5000), {
    size: 1,
    remaining: 0,
    spill: { path: "/tmp/spill/existing.log", bytes: 5_000_000, lines: 42_000, capped: true },
    onSpill: (meta) => {
      reusedSpill = meta;
    },
  });
  assert.equal(spills.length, 1);
  assert.deepEqual(reusedSpill, {
    path: "/tmp/spill/existing.log",
    bytes: 5_000_000,
    lines: 42_000,
    capped: true,
  });
  assert.match(
    precut,
    /Full output \(5000000 bytes, 42000 lines, capped\) spilled to \/tmp\/spill\/existing\.log\./,
  );

  // When remaining room under hard cannot hold a preview (cap <= 0 or tiny hardRoom), bound() still spills and emits a compact handle when room allows.
  const tightSpills = [];
  const tightBudget = createContextBudget({ contextWindow: 10_000 }, 0, {
    spill: (name, text) => {
      const meta = {
        path: `/tmp/spill/${name}-tight.log`,
        bytes: Buffer.byteLength(text),
        lines: 1,
      };
      tightSpills.push(meta);
      return meta;
    },
  });
  // Hard is 32,000; leave ~1,000 units (250 chars at 4 chars/token) so preview cap <= 0 after minTailReserve, yet compact handle fits.
  tightBudget.note(tightBudget.hard - 1000);
  let tightCaptured;
  const compactHandle = tightBudget.bound("bash", "D".repeat(800), {
    size: 1,
    remaining: 0,
    onSpill: (meta) => {
      tightCaptured = meta;
    },
  });
  assert.equal(tightSpills.length, 1);
  assert.equal(tightCaptured.path, "/tmp/spill/bash-tight.log");
  assert.equal(compactHandle, "[output spilled to /tmp/spill/bash-tight.log (800 B)]");

  // runRounds forwards tools.spill into ContextBudget.bound() and attaches spill to RoundResult.
  const session = scripted([{ calls: [call("c1")] }, { text: ["Done."] }], {
    size: 18_000,
    contextWindow: 10_000,
  });
  const toolsWithSpill = {
    ...host(async () => ({ content: "Z".repeat(6000), isError: false })),
    spill: (name, text) => ({ path: `/tmp/spill/round-${name}.log`, bytes: text.length, lines: 1 }),
  };
  assert.equal(await runRounds(session, { tools: toolsWithSpill }), "Done.");
  assert.deepEqual(session.log.results[0].results[0].spill, {
    path: "/tmp/spill/round-bash.log",
    bytes: 6000,
    lines: 1,
  });
  assert.match(
    session.log.results[0].results[0].content,
    /spilled to \/tmp\/spill\/round-bash\.log\./,
  );
});

test("tiered client-side observation masking reclaims budget from rounds older than K before escalating to CHECKPOINT_PROMPT", async () => {
  // 10,000-token window -> soft = 26,000 units.
  const roundsStored = [];
  const maskedIds = new Set();
  let step = 0;
  const steps = [
    { calls: [call("r0")], usage: { inputTokens: 200, outputTokens: 10 } },
    { calls: [call("r1")], usage: { inputTokens: 2300, outputTokens: 10 } },
    { calls: [call("r2")], usage: { inputTokens: 4400, outputTokens: 10 } },
    // After masking r0 and r1, the provider reports a lower post-mask inputTokens (3100 < 4400), which calibrate() accepts once.
    { calls: [call("r3")], usage: { inputTokens: 3100, outputTokens: 10 } },
    {
      text: ["Completed all 4 rounds without checkpointing."],
      usage: { inputTokens: 3800, outputTokens: 20 },
    },
  ];
  const session = {
    size: 800,
    contextWindow: 10_000,
    sends: [],
    checkpoints: [],
    async send({ final, onText }) {
      const current = steps[step++];
      this.sends.push({ final });
      for (const part of current.text ?? []) onText(part);
      return { calls: current.calls ?? [], chars: 20, usage: current.usage };
    },
    results(results, { checkpoint }) {
      this.checkpoints.push(checkpoint);
      roundsStored.push(results.map((r) => ({ ...r })));
    },
    maskObservations(keepPreviousRounds) {
      const cutoff = roundsStored.length - Math.max(0, keepPreviousRounds);
      if (cutoff <= 0) return 0;
      let reclaimed = 0;
      for (let i = 0; i < cutoff; i++) {
        for (const r of roundsStored[i]) {
          if (maskedIds.has(r.call.id)) continue;
          const stub = formatMaskedToolResult({
            name: r.call.name,
            callId: r.call.id,
            content: r.content,
            isError: r.isError,
            spill: r.spill,
          });
          if (stub.length < r.content.length) {
            reclaimed += r.content.length - stub.length;
            r.content = stub;
          }
          maskedIds.add(r.call.id);
        }
      }
      return reclaimed;
    },
  };
  let callNum = 0;
  const tools = {
    ...host(async () => ({
      content: `payload-${++callNum}:` + "x".repeat(8000),
      isError: false,
      spill: { path: `/tmp/spill/c${callNum}.log`, bytes: 8010, lines: 1 },
    })),
  };
  const out = await runRounds(session, { tools, keepRecentRounds: 2 });
  assert.equal(out, "Completed all 4 rounds without checkpointing.");
  assert.ok(session.checkpoints.every((c) => c === false));
  assert.ok(session.sends.every((s) => s.final === false));
  // Rounds 0 and 1 were masked to compact stubs preserving tool name, call ID and spill metadata; rounds 2 and 3 (most recent K=2) stayed intact.
  assert.match(
    roundsStored[0][0].content,
    /^\[Output of bash \(r0, \d+ chars\) masked to save context; full output \(8010 B, 1 lines\) at \/tmp\/spill\/c1\.log\.\]$/,
  );
  assert.match(
    roundsStored[1][0].content,
    /^\[Output of bash \(r1, \d+ chars\) masked to save context; full output \(8010 B, 1 lines\) at \/tmp\/spill\/c2\.log\.\]$/,
  );
  assert.match(roundsStored[2][0].content, /^payload-3:x+/);
  assert.match(roundsStored[3][0].content, /^payload-4:x+/);
});

test("abort during asynchronous context masking cannot start a further provider request", async () => {
  const controller = new AbortController();
  const base = scripted([{ calls: [call("only-one")] }, { text: ["should not run"] }], {
    size: 24_500,
    contextWindow: 10_000,
  });
  let sendsAtAbort;
  base.maskObservations = async () => {
    sendsAtAbort ??= base.log.sends.length;
    controller.abort();
    return 0;
  };
  await assert.rejects(
    runRounds(base, {
      signal: controller.signal,
      tools: host(async () => ({ content: "x".repeat(2000), isError: false })),
    }),
  );
  assert.notEqual(sendsAtAbort, undefined);
  assert.equal(base.log.sends.length, sendsAtAbort);
});

test("when fewer than K rounds exist or masking cannot reclaim enough room, runRounds still escalates to CHECKPOINT_PROMPT", async () => {
  let maskCalls = 0;
  const base = scripted([{ calls: [call("only-one")] }, { text: ["Checkpoint: still full."] }], {
    size: 24_500,
    contextWindow: 10_000,
  });
  base.maskObservations = () => {
    maskCalls++;
    return 0;
  };
  const out = await runRounds(base, {
    tools: host(async () => ({ content: "x".repeat(2000), isError: false })),
  });
  assert.deepEqual(out, { content: "Checkpoint: still full.", checkpoint: true });
  assert.ok(maskCalls >= 1);
  assert.equal(base.log.results[0].checkpoint, true);
});

test("pollSteering injects user steers after results() on non-final rounds, skips final rounds, and never polls when steer() is absent", async () => {
  // 1. When session lacks steer(), pollSteering is never invoked.
  let pollCount = 0;
  const noSteer = scripted([{ calls: [call("a")] }, { text: ["Done."] }]);
  assert.equal(
    await runRounds(noSteer, {
      tools: host(),
      pollSteering: () => {
        pollCount++;
        return ["ignored"];
      },
    }),
    "Done.",
  );
  assert.equal(pollCount, 0);

  // 2. When session implements steer(), pollSteering runs after results() on non-final rounds and ignores blanks.
  const steers = [];
  const withSteer = scripted([
    { calls: [call("a")] },
    { calls: [call("b")] },
    { text: ["Adjusted."] },
  ]);
  withSteer.steer = (msgs) => {
    steers.push(msgs);
    return JSON.stringify(msgs).length;
  };
  const queued = [["  ", "focus on tests"], []];
  assert.equal(
    await runRounds(withSteer, { tools: host(), pollSteering: () => queued.shift() ?? [] }),
    "Adjusted.",
  );
  assert.deepEqual(steers, [["focus on tests"]]);

  // 3. On a final round (checkpoint or exhausted), pollSteering is NOT invoked.
  let finalPolls = 0;
  const finalSteers = [];
  const exhausted = scripted([{ calls: [call("a")] }, { text: ["Checkpoint: next"] }], {
    size: 25_000,
    contextWindow: 10_000,
  });
  exhausted.steer = (msgs) => {
    finalSteers.push(msgs);
    return 10;
  };
  const out = await runRounds(exhausted, {
    tools: host(),
    pollSteering: () => {
      finalPolls++;
      return ["late steer"];
    },
  });
  assert.deepEqual(out, { content: "Checkpoint: next", checkpoint: true });
  assert.equal(finalPolls, 0);
  assert.deepEqual(finalSteers, []);
});

test("canonicalJson normalizes object key ordering while preserving array order and JSON primitives", () => {
  assert.equal(
    canonicalJson({ b: 2, a: { d: 4, c: [1, undefined, 3] }, skip: undefined }),
    '{"a":{"c":[1,null,3],"d":4},"b":2}',
  );
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
  assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
});

test("doom-loop detection warns after 3 consecutive identical failing calls (ignoring key order) without breaking normal retries", async () => {
  // 2 failures then success resets streak; 3 consecutive failures with reordered keys trigger steer once.
  const steers = [];
  const session = scripted([
    { calls: [{ id: "c1", name: "bash", arguments: { a: 1, b: 2 } }] },
    { calls: [{ id: "c2", name: "bash", arguments: { b: 2, a: 1 } }] },
    { calls: [{ id: "c3", name: "bash", arguments: { a: 1, b: 2 } }] }, // succeeds -> resets
    { calls: [{ id: "c4", name: "bash", arguments: { x: 1, y: 2 } }] },
    { calls: [{ id: "c5", name: "bash", arguments: { y: 2, x: 1 } }] },
    { calls: [{ id: "c6", name: "bash", arguments: { x: 1, y: 2 } }] }, // 3rd consecutive failure -> triggers!
    { text: ["Switched approach."] },
  ]);
  session.steer = (msgs) => {
    steers.push(msgs);
    return JSON.stringify(msgs).length;
  };
  let n = 0;
  const tools = host(async () => {
    n++;
    if (n === 3) return { content: "ok", isError: false };
    return { content: `fail ${n}`, isError: true };
  });
  assert.equal(await runRounds(session, { tools }), "Switched approach.");
  assert.equal(steers.length, 1);
  assert.equal(steers[0][0], doomLoopPrompt("bash"));
  assert.match(steers[0][0], new RegExp(`${DOOM_LOOP_THRESHOLD} times in a row`));
});

test("doom-loop detection warns on 3 consecutive identical error results on the same tool, including fallback when steer() is absent", async () => {
  const session = scripted([
    { calls: [{ id: "e1", name: "bash", arguments: { command: "cmd 1" } }] },
    { calls: [{ id: "e2", name: "bash", arguments: { command: "cmd 2" } }] },
    { calls: [{ id: "e3", name: "bash", arguments: { command: "cmd 3" } }] },
    { text: ["Stopped repeating."] },
  ]);
  const tools = host(async () => ({ content: "ENOENT: no such file", isError: true }));
  assert.equal(await runRounds(session, { tools }), "Stopped repeating.");
  assert.equal(session.log.results.length, 3);
  assert.ok(!session.log.results[0].results[0].content.includes(doomLoopPrompt("bash")));
  assert.ok(!session.log.results[1].results[0].content.includes(doomLoopPrompt("bash")));
  assert.ok(session.log.results[2].results[0].content.includes(doomLoopPrompt("bash")));
});

test("doom-loop stays latched across a trailing success in the same batch, catches 6-call alternating oscillation, and ignores bare [exit N] exploration misses", async () => {
  // 1. [fail, fail, fail, ok] in one batch keeps doomLoopTool latched for the round.
  const latchedSteers = [];
  const latched = scripted([
    {
      calls: [
        call("f1", { command: "same" }),
        call("f2", { command: "same" }),
        call("f3", { command: "same" }),
        call("ok4", { command: "ls" }),
      ],
    },
    { text: ["Recovered."] },
  ]);
  latched.steer = (msgs) => {
    latchedSteers.push(msgs);
    return JSON.stringify(msgs).length;
  };
  const latchTools = host(async (c) =>
    c.id === "ok4" ? { content: "ok", isError: false } : { content: "bad", isError: true },
  );
  assert.equal(await runRounds(latched, { tools: latchTools }), "Recovered.");
  assert.deepEqual(latchedSteers, [[doomLoopPrompt("bash")]]);

  // 2. 6 consecutive alternating 2-call failures [A, B, A, B, A, B] trigger doom-loop warning.
  const altSteers = [];
  const alt = scripted([
    { calls: [call("a1", { command: "cmdA" })] },
    { calls: [call("b1", { command: "cmdB" })] },
    { calls: [call("a2", { command: "cmdA" })] },
    { calls: [call("b2", { command: "cmdB" })] },
    { calls: [call("a3", { command: "cmdA" })] },
    { calls: [call("b3", { command: "cmdB" })] },
    { text: ["Broke cycle."] },
  ]);
  alt.steer = (msgs) => {
    altSteers.push(msgs);
    return JSON.stringify(msgs).length;
  };
  let altN = 0;
  const altTools = host(async () => ({ content: `unique error ${++altN}`, isError: true }));
  assert.equal(await runRounds(alt, { tools: altTools }), "Broke cycle.");
  assert.deepEqual(altSteers, [[doomLoopPrompt("bash")]]);

  // 3. 3 distinct grep calls each returning bare "\n[exit 1]" do NOT trip doom-loop.
  const grepSteers = [];
  const grepSession = scripted([
    { calls: [call("g1", { command: "grep foo src/" })] },
    { calls: [call("g2", { command: "grep bar src/" })] },
    { calls: [call("g3", { command: "grep baz src/" })] },
    { text: ["Finished searching."] },
  ]);
  grepSession.steer = (msgs) => {
    grepSteers.push(msgs);
    return JSON.stringify(msgs).length;
  };
  assert.equal(
    await runRounds(grepSession, {
      tools: host(async () => ({ content: "\n[exit 1]", isError: true })),
    }),
    "Finished searching.",
  );
  assert.deepEqual(grepSteers, []);
});

test("ContextBudget rechecks overflow after mid-turn steer (checkpointing instead of ContextExhaustedError) and defers oversized steers", async () => {
  // 1. Codex [P2] repro: 10,000-token window, 20,000-char base, 13,000-char steer -> completes via checkpoint/final without throwing.
  const steers = [];
  const session = scripted(
    [{ calls: [call("r0", { command: "ls" })] }, { text: ["Checkpoint: handled large steer."] }],
    { size: 20_000, contextWindow: 10_000 },
  );
  session.steer = (msgs) => {
    steers.push(msgs);
    return JSON.stringify(msgs).length;
  };
  const bigSteer = "s".repeat(13_000);
  const pollMax = [];
  const out = await runRounds(session, {
    tools: host(async () => ({ content: "ok", isError: false })),
    pollSteering: (maxChars) => {
      pollMax.push(maxChars);
      return [bigSteer];
    },
  });
  assert.deepEqual(out, { content: "Checkpoint: handled large steer.", checkpoint: true });
  assert.equal(steers.length, 1);
  assert.equal(session.log.results[0].checkpoint, true);
  assert.equal(session.log.sends[1].final, true);
  assert.ok(pollMax[0] > 13_000, `expected maxChars > 13000, got ${pollMax[0]}`);

  // 2. When context.exhausted is already true before pollSteering, pollSteering is skipped and steers are deferred.
  const tightSession = scripted(
    [{ calls: [call("t0", { command: "ls" })] }, { text: ["Checkpoint: tight."] }],
    { size: 25_000, contextWindow: 10_000 },
  );
  tightSession.steer = () => 0;
  let tightPolls = 0;
  const tightOut = await runRounds(tightSession, {
    tools: host(async () => ({ content: "x".repeat(2000), isError: false })),
    pollSteering: () => {
      tightPolls++;
      return ["should not be called when exhausted"];
    },
  });
  assert.deepEqual(tightOut, { content: "Checkpoint: tight.", checkpoint: true });
  assert.equal(tightPolls, 0);
});

test("output-limit recovery is bounded and stops after visible text, absent steering, or insufficient room", async () => {
  for (const mode of ["visible", "no-steer", "room", "twice"]) {
    const reports = [],
      steers = [];
    let sends = 0;
    const session = {
      size: 100,
      contextWindow: mode === "room" ? 10_000 : 100_000,
      async send({ onText }) {
        sends++;
        if (sends === 1) return { calls: [call("first")], chars: 1 };
        if (mode === "visible") onText("visible");
        throw new OutputLimitError("cap", {
          inputTokens: mode === "room" ? 8990 : 10,
          outputTokens: 20,
        });
      },
      results() {},
      ...(mode === "no-steer"
        ? {}
        : {
            steer: (messages) => {
              steers.push(...messages);
            },
          }),
    };
    await assert.rejects(runRounds(session, { tools: host(), onRound: (r) => reports.push(r) }), {
      code: "OUTPUT_LIMIT",
    });
    assert.equal(sends, mode === "twice" ? 4 : 2, mode);
    assert.equal(steers.length, mode === "twice" ? 2 : 0, mode);
    assert.equal(reports.at(-1).outputLimit, "stop");
    assert.equal(reports.at(-1).usage.outputTokens, 20);
  }
});

test("output recovery resets only on successful results and retains the total limit", async () => {
  for (const progress of [true, false]) {
    const events = [],
      reports = [];
    let n = 0;
    const steps = [
      { calls: [call("initial")] },
      "cap",
      { calls: [call("after-cap")] },
      "cap",
      "cap",
      "cap",
    ];
    const session = {
      size: 100,
      contextWindow: 100_000,
      async send() {
        const step = steps[n++];
        if (step === "cap") throw new OutputLimitError("cap");
        return { ...step, chars: 1 };
      },
      results(results) {
        events.push(["results", ...results.map((r) => r.call.id)]);
      },
      steer(messages) {
        events.push(["steer", ...messages]);
      },
    };
    const ran = [];
    await assert.rejects(
      runRounds(session, {
        tools: host(async (c) => {
          ran.push(c.id);
          return { content: "result", isError: c.id === "after-cap" && !progress };
        }),
        onRound: (r) => reports.push(r),
      }),
      { code: "OUTPUT_LIMIT" },
    );
    assert.deepEqual(ran, ["initial", "after-cap"]);
    assert.deepEqual(
      reports.filter((r) => r.outputLimit).map((r) => r.outputLimit),
      progress ? ["retry", "retry", "retry", "stop"] : ["retry", "retry", "stop"],
    );
    assert.match(
      events.find((e) => e[0] === "steer")[1],
      /No tools from it ran.*one short action.*oversized arguments/i,
    );
  }
});

test("recovery preserves completed results and queued steering without replaying tool effects", async () => {
  const events = [];
  let n = 0,
    polls = 0;
  const session = {
    size: 100,
    contextWindow: 100_000,
    async send() {
      const step = n++;
      if (step === 1) throw new OutputLimitError("cap");
      return step === 0 ? { calls: [call("write")], chars: 1 } : { calls: [], chars: 1 };
    },
    results(results) {
      events.push(["results", ...results.map((r) => r.call.id)]);
    },
    steer(messages) {
      events.push(["steer", ...messages]);
    },
  };
  await runRounds(session, {
    tools: host(async (c) => {
      events.push(["run", c.id]);
      return { content: "ok", isError: false };
    }),
    pollSteering: () => {
      polls++;
      return ["user steer"];
    },
  });
  assert.equal(polls, 1);
  assert.deepEqual(events.slice(0, 3), [
    ["run", "write"],
    ["results", "write"],
    ["steer", "user steer"],
  ]);
  assert.equal(events.filter((e) => e[0] === "run").length, 1);
  assert.equal(events.filter((e) => e[0] === "results").length, 1);
  assert.match(events[3][1], /No tools from it ran/);
});

test("output recovery keeps final mode and requests a brief checkpoint", async () => {
  const sends = [],
    steers = [];
  let n = 0;
  const tools = host(async () => {
    tools.exhausted = true;
    return { content: "done", isError: false };
  });
  const session = {
    size: 100,
    contextWindow: 100_000,
    async send({ final }) {
      sends.push(final);
      if (n++ === 0) return { calls: [call("first")], chars: 1 };
      if (n === 2) throw new OutputLimitError("cap");
      return { calls: [], chars: 1 };
    },
    results() {},
    steer(messages) {
      steers.push(...messages);
    },
  };
  await runRounds(session, { tools });
  assert.deepEqual(sends, [false, true, true]);
  assert.match(steers[0], /brief final answer or checkpoint/);
});

test("staged output continuation commits only for an eligible recovery with room", async () => {
  for (const mode of ["eligible", "oversized", "visible", "no-steer", "aborted"]) {
    let sends = 0,
      commits = 0;
    const controller = new AbortController();
    const session = {
      size: 100,
      contextWindow: 10_000,
      async send({ onText }) {
        if (sends++ === 0 && mode !== "first") return { calls: [call("done")], chars: 1 };
        if (mode === "visible") onText("visible");
        if (sends > 2 && mode !== "first") return { calls: [], chars: 1 };
        throw new OutputLimitError("cap", undefined, {
          chars: mode === "oversized" ? 1_000_000 : 10,
          commit() {
            commits++;
          },
        });
      },
      results() {},
      ...(mode === "no-steer" ? {} : { steer() {} }),
    };
    const request = {
      tools: host(),
      signal: controller.signal,
      onRound: (r) => {
        if (mode === "aborted" && r.outputLimit === "retry") controller.abort(new Error("stopped"));
      },
    };
    if (mode === "eligible" || mode === "oversized") await runRounds(session, request);
    else await assert.rejects(runRounds(session, request));
    assert.equal(commits, mode === "eligible" ? 1 : 0, mode);
  }
});

test("first-round caps recover and report initial usage; shown text requires a fitting inclusive continuation", async () => {
  for (const mode of ["first", "shown", "no-prefix", "too-large"]) {
    let sends = 0,
      commits = 0;
    const deltas = [],
      steers = [],
      usage = [],
      reports = [];
    const session = {
      size: 100,
      contextWindow: 10_000,
      async send({ onText }) {
        if (sends++ === 0) {
          if (mode !== "first") onText("Hello");
          throw new OutputLimitError(
            "cap",
            { inputTokens: 10, outputTokens: 1024 },
            {
              chars: mode === "too-large" ? 1_000_000 : 20,
              includesText: mode !== "no-prefix",
              commit() {
                commits++;
              },
            },
          );
        }
        onText(" world");
        return { calls: [], chars: 1 };
      },
      results() {},
      steer(messages) {
        steers.push(...messages);
      },
    };
    const run = runRounds(session, {
      tools: host(),
      onDelta: (d) => deltas.push(d),
      onUsage: (u) => usage.push(u),
      onRound: (r) => reports.push(r),
    });
    if (mode === "first" || mode === "shown") {
      assert.equal(await run, mode === "shown" ? "Hello world" : " world");
      assert.equal(commits, 1);
      assert.match(steers[0], /at most 8 lines/);
      if (mode === "shown") assert.match(steers[0], /Continue after what was already shown/);
    } else {
      await assert.rejects(run, { code: "OUTPUT_LIMIT" });
      assert.equal(commits, 0);
      assert.equal(steers.length, 0);
      assert.equal(deltas.join(""), "Hello");
    }
    assert.deepEqual(usage, [{ inputTokens: 10, outputTokens: 1024 }]);
    assert.equal(reports[0].outputLimit, mode === "first" || mode === "shown" ? "retry" : "stop");
  }
});

test("a first cap followed by a rate limit falls back immediately in automatic mode", async () => {
  let sends = 0;
  const session = {
    size: 100,
    contextWindow: 100_000,
    results() {},
    steer() {},
    async send() {
      sends++;
      if (sends === 1) throw new OutputLimitError("cap");
      throw Object.assign(new Error("429"), { code: "RATE_LIMITED", transient: true });
    },
  };
  await assert.rejects(runRounds(session, { tools: host(), retryRateLimits: false, retry: fast }), {
    code: "RATE_LIMITED",
  });
  assert.equal(sends, 2);
});

test("chunk guidance is limited to small reported caps with bash", async () => {
  for (const [outputTokens, bash, chunk] of [
    [1024, true, true],
    [1025, true, false],
    [undefined, true, false],
    [1024, false, false],
  ]) {
    let sends = 0;
    const steers = [],
      tools = host();
    if (!bash) tools.definitions[0].name = "read";
    const session = {
      size: 100,
      contextWindow: 100_000,
      results() {},
      steer(messages) {
        steers.push(...messages);
      },
      async send() {
        if (sends++ === 0) throw new OutputLimitError("cap", { inputTokens: 10, outputTokens });
        return { calls: [], chars: 1 };
      },
    };
    await runRounds(session, { tools });
    assert.equal(steers[0].includes("at most 8 lines"), chunk);
    if (!chunk) assert.match(steers[0], /one short action.*oversized arguments/);
  }
});

test("successful tool results reset consecutive caps but the turn stops at ten recoveries", async () => {
  let sends = 0;
  const reports = [];
  const session = {
    size: 100,
    contextWindow: 100_000,
    results() {},
    steer() {},
    async send() {
      if (sends++ % 2 === 0) throw new OutputLimitError("cap");
      return { calls: [call(String(sends))], chars: 1 };
    },
  };
  await assert.rejects(runRounds(session, { tools: host(), onRound: (r) => reports.push(r) }), {
    code: "OUTPUT_LIMIT",
  });
  assert.deepEqual(
    reports.filter((r) => r.outputLimit).map((r) => r.outputLimit),
    [...Array(10).fill("retry"), "stop"],
  );
});

test("shown continuation holds whitespace across a further cap and resets spacing after a completed tool round", async () => {
  let sends = 0;
  const deltas = [];
  const session = {
    size: 100,
    contextWindow: 100_000,
    results() {},
    steer() {},
    async send({ onText }) {
      switch (sends++) {
        case 0:
          onText("Hello");
          throw new OutputLimitError("cap", undefined, {
            chars: 5,
            includesText: true,
            commit() {},
          });
        case 1:
          onText(" ");
          throw new OutputLimitError("cap");
        case 2:
          onText(" ");
          onText("world");
          return { calls: [call("work")], chars: 1 };
        default:
          onText("Done");
          return { calls: [], chars: 1 };
      }
    },
  };
  assert.equal(
    await runRounds(session, { tools: host(), onDelta: (d) => deltas.push(d) }),
    "Hello world\n\nDone",
  );
  assert.deepEqual(deltas, ["Hello", " world", "\n\n", "Done"]);
});

test("output limit rounds preserve requestBytes telemetry on both retry and stop", async () => {
  const reports = [];
  let sends = 0;
  const session = {
    size: 100,
    contextWindow: 100_000,
    results() {},
    steer() {},
    async send({ onRequest }) {
      const step = sends++;
      onRequest(120 + step * 10, 50_000 + step * 1_000);
      throw new OutputLimitError("cap", { inputTokens: 40, outputTokens: 1024 });
    },
  };
  await assert.rejects(runRounds(session, { tools: host(), onRound: (r) => reports.push(r) }), {
    code: "OUTPUT_LIMIT",
  });
  assert.equal(reports.length, 3);
  assert.deepEqual(
    reports.map((r) => ({
      n: r.n,
      outputLimit: r.outputLimit,
      requestChars: r.requestChars,
      requestBytes: r.requestBytes,
      failed: Boolean(r.failed),
    })),
    [
      { n: 0, outputLimit: "retry", requestChars: 120, requestBytes: 50_000, failed: false },
      { n: 1, outputLimit: "retry", requestChars: 130, requestBytes: 51_000, failed: false },
      { n: 2, outputLimit: "stop", requestChars: 140, requestBytes: 52_000, failed: true },
    ],
  );
});

test("only a successful, valid call to a tool defined with retain comes back from the loop marked retain", async () => {
  const session = scripted([
    {
      calls: [
        { id: "page", name: "skill_read", arguments: { name: "demo" } },
        { id: "failed", name: "skill_read", arguments: { name: "gone" } },
        call("shell"),
        { id: "invalid", name: "skill_read", arguments: null, invalid: "Arguments were not JSON." },
        { id: "unknown", name: "nope", arguments: {} },
      ],
    },
    { text: ["done"] },
  ]);
  const tools = {
    definitions: [
      { name: "bash", description: "", inputSchema: { type: "object" } },
      { name: "skill_read", description: "", inputSchema: { type: "object" }, retain: true },
    ],
    call: async (c) => ({ content: `ran ${c.id}`, isError: c.id === "failed" }),
    exhausted: false,
  };
  assert.equal(await runRounds(session, { tools }), "done");
  const [{ results }] = session.log.results;
  assert.deepEqual(
    results.map((r) => [r.call.id, r.isError, r.retain]),
    [
      ["page", false, true],
      ["failed", true, undefined],
      ["shell", false, undefined],
      ["invalid", true, undefined],
      ["unknown", true, undefined],
    ],
  );
  assert.ok(results.every((r) => !("retain" in r) || r.retain === true));
});

test("an exhausted context masks what is not retained first, and the retained results only if that was not enough", async () => {
  // A session that only reports what the loop asks: the window (soft budget 104,000 units) fills a few rounds in, and each pass frees what the case says.
  const run = async (freed) => {
    const passes = [],
      remaining = [...freed];
    const steps = [
      ...Array.from({ length: 8 }, (_, i) => ({ calls: [call(`b${i}`)], chars: 2000 })),
      { text: ["Done."] },
    ];
    let step = 0;
    const session = {
      size: 96_000,
      contextWindow: 40_000,
      async send({ final, onText }) {
        const cur = final ? { text: ["Checkpoint."] } : steps[step++];
        for (const t of cur.text ?? []) onText(t);
        return { calls: cur.calls ?? [], chars: cur.chars ?? 20 };
      },
      results() {},
      maskObservations(keep, options) {
        passes.push([keep, options?.keepRetained === true]);
        return remaining.shift() ?? 0;
      },
    };
    const out = await runRounds(session, {
      tools: {
        definitions: [{ name: "bash", description: "", inputSchema: { type: "object" } }],
        call: async () => ({ content: "ok", isError: false }),
      },
    });
    return { out, passes };
  };
  // The first pass frees enough, so nothing else is asked.
  const enough = await run([20_000, 20_000, 20_000, 20_000]);
  assert.equal(enough.out, "Done.");
  assert.ok(enough.passes.length >= 1);
  assert.ok(
    enough.passes.every((pass) => pass[0] === 1 && pass[1] === true),
    JSON.stringify(enough.passes),
  );
  // It frees nothing, so the same rounds are then masked again with retained results included: a second pass, without keepRetained.
  const short = await run([]);
  assert.equal(short.out.checkpoint, true);
  assert.deepEqual(short.passes.slice(0, 2), [
    [1, true],
    [1, false],
  ]);
  assert.ok(
    short.passes.every((pass, i) => pass[0] === 1 && pass[1] === (i % 2 === 0)),
    JSON.stringify(short.passes),
  );
});

test("after a question on a card, a closing request that ends with no text ends the turn with what it said; other failures still fail it", async () => {
  const ask = { id: "q", name: "ask_user", arguments: { question: "Which?" } };
  const tools = (isError = false) => ({
    definitions: [
      { name: "bash", description: "", inputSchema: { type: "object" } },
      { name: "ask_user", description: "", inputSchema: { type: "object" } },
    ],
    call: async (c) => ({ content: `ran ${c.name}`, isError: c.name === "ask_user" && isError }),
    exhausted: false,
  });
  const empty = () =>
    Object.assign(new Error("ChatGPT ended without a complete reply."), {
      code: "STALLED",
      emptyReply: true,
    });
  // The closing request ends with no text, as ChatGPT's "ended without a complete reply" does.
  const shown = scripted([{ text: ["Checking the form."], calls: [ask] }, { throw: empty() }]);
  assert.equal(await runRounds(shown, { tools: tools() }), "Checking the form.");
  assert.equal(shown.log.sends.length, 2);
  // A model service that keeps failing, after its retries, ends it the same way.
  const down = Object.assign(new Error("overloaded"), { transient: true });
  assert.equal(
    await runRounds(scripted([{ calls: [ask] }, { throw: down }, { throw: down }]), {
      tools: tools(),
      retry: { attempts: 1, delayMs: () => 0 },
    }),
    "",
  );
  // A limit or a sign-in on the closing request still fails the turn, so the engine records it.
  const quota = Object.assign(new Error("limit"), { code: "QUOTA_EXHAUSTED" });
  await assert.rejects(
    runRounds(scripted([{ calls: [ask] }, { throw: quota }]), { tools: tools() }),
    /limit/,
  );
  // A card that was not shown (its call failed), or a closing request after other tools, still fails the turn.
  await assert.rejects(
    runRounds(scripted([{ calls: [ask] }, { throw: empty() }]), { tools: tools(true) }),
    /without a complete reply/,
  );
  await assert.rejects(
    runRounds(scripted([{ calls: [call("a")] }, { throw: empty() }]), { tools: tools() }),
    /without a complete reply/,
  );
  // Only the request right after the card: one after a later tool round fails as before.
  await assert.rejects(
    runRounds(scripted([{ calls: [ask] }, { calls: [call("b")] }, { throw: empty() }]), {
      tools: tools(),
    }),
    /without a complete reply/,
  );
});

test("a card round that also took in the user's words is not a closing round: its next request failing fails the turn", async () => {
  const ask = { id: "q", name: "ask_user", arguments: { question: "Which?" } };
  const session = scripted([
    { calls: [ask] },
    { throw: Object.assign(new Error("no text"), { emptyReply: true }) },
  ]);
  session.steer = () => 0;
  await assert.rejects(
    runRounds(session, {
      tools: {
        definitions: [{ name: "ask_user", description: "", inputSchema: { type: "object" } }],
        call: async () => ({ content: "shown", isError: false }),
        exhausted: false,
      },
      pollSteering: async () => ["Actually, use the morning slot."],
    }),
    /no text/,
  );
});

const picture = (chars = 1000) => ({
  type: "image",
  mimeType: "image/png",
  width: 100,
  height: 100,
  data: "A".repeat(chars),
});
/**
 * A session that takes pictures, as the adapters do: it holds what results() gave it, and a masking pass takes the pictures of all but the
 * last `keep` rounds out. `tokens` is what one picture costs.
 */
function seeing(steps, { tokens = 500, bytes = 0, freesText = 0, ...options } = {}) {
  const session = scripted(steps, options);
  const rounds = [];
  const held = () => rounds.flat();
  session.passes = [];
  session.media = {
    tokens: () => tokens,
    get bytes() {
      return bytes + held().reduce((sum, image) => sum + image.data.length, 0);
    },
    get units() {
      return held().length * tokens * 4;
    },
  };
  const { results } = session;
  session.results = (given, how) => {
    results(given, how);
    rounds.push(given.flatMap((r) => r.images ?? []));
  };
  session.maskObservations = (keep) => {
    session.passes.push(keep);
    for (let i = 0; i < rounds.length - keep; i++) rounds[i] = [];
    return freesText;
  };
  return session;
}
const pictures = (...images) =>
  host(async () => ({
    content: "seen",
    isError: false,
    images: images.length ? images : undefined,
  }));

test("a tool's picture reaches the session beside its text, and a result without one is as before", async () => {
  const image = picture();
  const session = seeing([{ calls: [call("a")] }, { text: ["Done."] }]);
  assert.equal(await runRounds(session, { tools: pictures(image) }), "Done.");
  assert.deepEqual(session.log.results[0].results[0].images, [image]);
  assert.equal(session.log.results[0].results[0].content, "seen");
  const plain = seeing([{ calls: [call("a")] }, { text: ["Done."] }]);
  await runRounds(plain, { tools: pictures() });
  assert.ok(!("images" in plain.log.results[0].results[0]));
});

test("a session that cannot show pictures gets a sentence in their place, and the turn goes on", async () => {
  const session = scripted([{ calls: [call("a")] }, { text: ["Done."] }]);
  assert.equal(await runRounds(session, { tools: pictures(picture(), picture()) }), "Done.");
  const [result] = session.log.results[0].results;
  assert.equal(result.images, undefined);
  assert.match(result.content, /^seen\n\[The pictures are not shown: this model cannot/);
});

test("a malformed picture, and one of a format a route may not take, fail as an invalid result", async () => {
  for (const image of [{ type: "image" }, { ...picture(), mimeType: "image/gif" }, null]) {
    const session = seeing([{ calls: [call("a")] }, { text: ["Done."] }]);
    await assert.rejects(runRounds(session, { tools: pictures(image) }), /Invalid tool result/);
  }
});

test("an old picture is hidden to let a new one in; one that still has no room is named as not shown", async () => {
  // 24 MiB is the most one request may hold: 14 MiB is there after the first round.
  const big = picture(14 * 1024 * 1024);
  const session = seeing([
    { calls: [call("a")] },
    { calls: [call("b", { command: "x" })] },
    { calls: [call("c", { command: "y" })] },
    { text: ["Done."] },
  ]);
  assert.equal(await runRounds(session, { tools: pictures(big) }), "Done.");
  const [first, second, third] = session.log.results.map((r) => r.results[0]);
  assert.equal(first.images.length, 1);
  // The round before is kept, so the second has no room even after the pass.
  assert.equal(second.images, undefined);
  assert.match(second.content, /The picture is not shown: this reply already holds as many/);
  // By the third the first is old enough to hide.
  assert.equal(third.images.length, 1);
  assert.deepEqual(session.passes, [1, 1]);
});

test("several pictures of one result are admitted in order, with one masking pass, and the missing ones are numbered", async () => {
  const big = picture(11 * 1024 * 1024);
  const session = seeing([{ calls: [call("a")] }, { text: ["Done."] }]);
  await runRounds(session, { tools: pictures(big, big, big, picture(10), big) });
  const [result] = session.log.results[0].results;
  assert.deepEqual(
    result.images.map((image) => image.data.length),
    [big.data.length, big.data.length, 10],
  );
  assert.match(result.content, /Of the 5 pictures, number 3, 5 are not shown/);
  assert.deepEqual(session.passes, [1]);
});

test("a picture that would fill the context is left out, and never ends the turn by itself", async () => {
  const session = seeing([{ calls: [call("a")] }, { text: ["Done."] }], {
    contextWindow: 10_000,
    tokens: 6000,
  });
  assert.equal(await runRounds(session, { tools: pictures(picture()) }), "Done.");
  assert.match(session.log.results[0].results[0].content, /context of this reply is nearly full/);
  assert.equal(session.log.results[0].checkpoint, false);
});

test("a picture's size is counted as it is, whatever density was learned, and leaves that density alone", () => {
  const budget = createContextBudget({ contextWindow: 200_000 }, 1000);
  budget.calibrate(1000, 10);
  budget.bound("bash", "x".repeat(8000));
  budget.calibrate(5010, 10);
  const density = budget.charsPerToken;
  assert.ok(density < 4, `learned ${density}`);
  const before = budget.size;
  budget.addMedia(6000);
  assert.equal(budget.size, before + 6000);
  budget.releaseMedia(6000);
  assert.equal(budget.size, before);
  // The next count starts a new sample.
  budget.calibrate(5010, 10);
  // A round with text and a picture: the provider counts both, and the picture must not look like dense text.
  budget.bound("bash", "y".repeat(8000));
  budget.addMedia(6000);
  budget.calibrate(5010 + 2000 + 1500, 10);
  assert.equal(budget.charsPerToken, density);
});

test("after a pass that hid a picture and freed no text, the provider's lower count is accepted", () => {
  const budget = createContextBudget({ contextWindow: 200_000 }, 100);
  budget.addMedia(40_000);
  budget.calibrate(11_000, 10);
  assert.equal(budget.size, 44_000);
  budget.releaseMedia(40_000);
  budget.calibrate(1200, 10);
  assert.equal(budget.size, 4800);
  // Without a release, a lower count is not believed.
  budget.calibrate(1100, 10);
  assert.equal(budget.size, 4800);
});

test("the loop takes a hidden picture's units out of the budget also when the pass returned 0", async () => {
  // Two pictures of 24,000 units fill the 65% line of a 20,000-token window; the third only fits once the first is gone and discounted.
  const steps = ["a", "b", "c"].map((id) => ({ calls: [call(id, { command: id })] }));
  const session = seeing([...steps, { text: ["Done."] }], {
    contextWindow: 20_000,
    tokens: 5500,
  });
  assert.equal(await runRounds(session, { tools: pictures(picture()) }), "Done.");
  assert.deepEqual(
    session.log.results.map((r) => r.results[0].images?.length ?? 0),
    [1, 1, 1],
  );
});
