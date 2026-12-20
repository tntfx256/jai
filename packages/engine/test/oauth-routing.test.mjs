import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { ContextManager, SUMMARY_SECTIONS } from "../../plugins/context/src/context.ts";
import { PdfExtractor } from "../src/pdf.ts";
import { ToolRegistry, toolContracts } from "../src/tools/registry.ts";
import { routers } from "../../plugins/router/src/routers.ts";
/** The router plugin's slots with their pick replaced: the plan, admission and efforts stay the real ones. */
const pickWith = (route) =>
  Object.fromEntries(Object.entries(routers).map(([tag, slot]) => [tag, { ...slot, route }]));

// A Claude account whose renewal Anthropic rejected: Automatic moves on, an explicit selection stops with the guidance.
const GUIDANCE =
  "Claude sign-in renewal was denied. In Settings → Providers, sign in to this Anthropic account again.";
const signIn = (message = GUIDANCE) =>
  Object.assign(new Error(message), { code: "ACCOUNT_REAUTH_REQUIRED" });
const quota = (id) => Object.assign(new Error(`quota ${id}`), { code: "QUOTA_EXHAUSTED" });
const rate = (id) => Object.assign(new Error(`rate ${id}`), { code: "RATE_LIMITED" });
const SONNET = "claude-sonnet-5-5",
  HAIKU = "claude-haiku-5-5";
const claude = (identity, model = SONNET, extra = {}) => ({
  id: `claude:${identity}:${model}`,
  provider: "claude",
  model,
  displayName: model === SONNET ? "Sonnet 5.5" : "Haiku 5.5",
  account: `${identity}@example.test`,
  identity,
  efforts: ["medium"],
  defaultEffort: "medium",
  ...extra,
});
const gpt = (identity = "chatgpt") => ({
  id: `codex:${identity}`,
  provider: "codex",
  model: "gpt-5-6",
  displayName: "GPT 5.6",
  account: identity,
  identity,
  efforts: ["medium"],
  defaultEffort: "medium",
});
const sonnetA = claude("a").id,
  haikuA = claude("a", HAIKU).id,
  sonnetB = claude("b").id;
// Tries the named routes in order, so a test controls which account fails first.
const order =
  (...ids) =>
  ({ routes }) => ({
    route: ids.map((id) => routes.find((r) => r.id === id)).find(Boolean) ?? routes[0],
    reason: "Test order",
  });
const reasonOf = (engine, chatId) => engine.getChat(chatId).messages.at(-1).routeReason;

function harness(t, { routes, run, ids = [], ...options }) {
  const dir = mkdtempSync(join(tmpdir(), "jai-oauth-routing-")),
    replies = [],
    calls = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "test.sqlite"),
    routes,
    retriever: {},
    routers: pickWith(order(...ids)),
    ...options,
    transport: {
      isQuotaError: (e) => e?.code === "QUOTA_EXHAUSTED",
      ...options.transport,
      run: async (request) => {
        calls.push(request.route.id);
        return run(request, calls.length);
      },
    },
  });
  engine.on("reply", (e) => replies.push(e));
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { engine, replies, calls, chat: engine.createChat() };
}
const row = (attempt, provider, model, phase, reason) => ({
  attempt,
  provider,
  model,
  phase,
  reason,
});

test("a rejected sign-in moves Automatic to the next account of the same model and says so in the route reason", async (t) => {
  const x = harness(t, {
    routes: [claude("a"), claude("a", HAIKU), claude("b")],
    ids: [sonnetA, haikuA, sonnetB],
    run: ({ route }) => {
      if (route.identity === "a") throw signIn();
      return "answered";
    },
  });
  const result = await x.engine.send(x.chat.id, "hello");
  assert.deepEqual(x.calls, [sonnetA, sonnetB]);
  assert.equal(result.messages.at(-1).content, "answered");
  assert.equal(result.messages.at(-1).route.id, sonnetB);
  assert.equal(reasonOf(x.engine, x.chat.id), "Sonnet 5.5 needs sign-in; Test order");
  assert.equal(result.messages.at(-1).metrics.attempts, 2);
  assert.deepEqual(x.replies[0].routeFailures, [row(1, "claude", SONNET, "reply", "sign_in")]);
  assert.equal("limitEvents" in x.replies[0], false);
});

test("a rejected sign-in skips every other model of that account and recovers on another provider", async (t) => {
  const x = harness(t, {
    routes: [claude("a"), claude("a", HAIKU), gpt()],
    ids: [sonnetA, haikuA, gpt().id],
    run: ({ route }) => {
      if (route.provider === "claude") throw signIn();
      return "answered";
    },
  });
  await x.engine.send(x.chat.id, "hello");
  assert.deepEqual(x.calls, [sonnetA, gpt().id]);
  assert.match(reasonOf(x.engine, x.chat.id), /^Sonnet 5\.5 needs sign-in; Test order$/);
  assert.doesNotMatch(reasonOf(x.engine, x.chat.id), /exhausted|limited| Used /);
});

test("only sign-in failures end the turn with the typed error and no quota wording", async (t) => {
  const x = harness(t, {
    routes: [claude("a"), claude("a", HAIKU)],
    ids: [sonnetA, haikuA],
    run: () => {
      throw signIn();
    },
  });
  await assert.rejects(
    x.engine.send(x.chat.id, "hello"),
    (e) => e.code === "ACCOUNT_REAUTH_REQUIRED" && e.message === GUIDANCE,
  );
  assert.deepEqual(x.calls, [sonnetA]);
  const failed = x.engine.getChat(x.chat.id).messages.at(-1);
  assert.equal(failed.status, "error");
  assert.equal(failed.error, GUIDANCE);
  assert.doesNotMatch(failed.error, /limit|exhausted/i);
  const reply = x.replies.at(-1);
  assert.deepEqual([reply.status, reply.quota, "limitEvents" in reply], ["error", false, false]);
  assert.deepEqual(reply.routeFailures, [row(1, "claude", SONNET, "reply", "sign_in")]);
});

test("quota then sign-in, and sign-in then quota, each end with both reasons visible", async (t) => {
  const all = [claude("a"), claude("a", HAIKU), gpt()];
  const both = (e) =>
    e.message === `All available subscription accounts reached a usage limit. ${GUIDANCE}`;
  const first = harness(t, {
    routes: all,
    ids: [gpt().id, sonnetA],
    run: ({ route }) => {
      throw route.provider === "codex" ? quota(route.id) : signIn();
    },
  });
  await assert.rejects(first.engine.send(first.chat.id, "hello"), both);
  assert.deepEqual(first.calls, [gpt().id, sonnetA]);
  assert.deepEqual(first.replies.at(-1).routeFailures, [
    row(1, "codex", "gpt-5-6", "reply", "quota"),
    row(2, "claude", SONNET, "reply", "sign_in"),
  ]);
  assert.equal(first.replies.at(-1).limitEvents.length, 1);
  assert.equal(first.replies.at(-1).quota, true);
  const second = harness(t, {
    routes: all,
    ids: [sonnetA, gpt().id],
    run: ({ route }) => {
      throw route.provider === "codex" ? quota(route.id) : signIn();
    },
  });
  await assert.rejects(second.engine.send(second.chat.id, "hello"), both);
  assert.deepEqual(second.calls, [sonnetA, gpt().id]);
  assert.deepEqual(second.replies.at(-1).routeFailures, [
    row(1, "claude", SONNET, "reply", "sign_in"),
    row(2, "codex", "gpt-5-6", "reply", "quota"),
  ]);
  assert.equal(second.replies.at(-1).limitEvents.length, 1);
});

test("a rate limit rethrown at the exit keeps its code and gains the guidance", async (t) => {
  const x = harness(t, {
    routes: [claude("a"), claude("a", HAIKU), gpt()],
    ids: [sonnetA, gpt().id],
    run: ({ route }) => {
      throw route.provider === "codex" ? rate(route.id) : signIn();
    },
  });
  await assert.rejects(
    x.engine.send(x.chat.id, "hello"),
    (e) => e.code === "RATE_LIMITED" && e.message === `rate ${gpt().id}. ${GUIDANCE}`,
  );
  assert.deepEqual(
    x.replies.at(-1).routeFailures.map((r) => r.reason),
    ["sign_in", "rate_limit"],
  );
});

test("the sign-in reason survives a later quota failure on the way to a reply", async (t) => {
  const x = harness(t, {
    routes: [claude("a"), claude("a", HAIKU), gpt("one"), gpt("two")],
    ids: [sonnetA, gpt("one").id, gpt("two").id],
    run: ({ route }) => {
      if (route.provider === "claude") throw signIn();
      if (route.identity === "one") throw quota(route.id);
      return "answered";
    },
  });
  await x.engine.send(x.chat.id, "hello");
  assert.deepEqual(x.calls, [sonnetA, gpt("one").id, gpt("two").id]);
  assert.equal(
    reasonOf(x.engine, x.chat.id),
    "Sonnet 5.5 needs sign-in; Previous account exhausted; Test order",
  );
  assert.deepEqual(x.replies[0].routeFailures, [
    row(1, "claude", SONNET, "reply", "sign_in"),
    row(2, "codex", "gpt-5-6", "reply", "quota"),
  ]);
});

const cool = (route, extra = {}) => ({
  routeId: route.id,
  provider: route.provider,
  model: route.model,
  displayName: route.displayName,
  account: route.account,
  identity: route.identity,
  resetAt: Date.now() + 3_600_000,
  estimated: false,
  ...extra,
});
const opus = (identity) => claude(identity, "claude-opus-5-5");
const waitingMessage =
  /^Available subscription usage is temporarily limited\. Resets at .+\. Claude sign-in renewal was denied\. In Settings/;

test("a cooldown of another account keeps the guidance at the no-route exit; the rejected account's own cooldown does not", async (t) => {
  const rejected = (cooldowns, extra = {}) =>
    harness(t, {
      routes: [claude("a"), claude("a", HAIKU)],
      ids: [sonnetA],
      transport: { cooldowns: () => cooldowns },
      run: () => {
        throw signIn();
      },
      ...extra,
    });
  const other = rejected([cool(gpt())]);
  await assert.rejects(other.engine.send(other.chat.id, "hello"), (e) =>
    waitingMessage.test(e.message),
  );
  // Waiting cannot help the rejected account, so its cooldown (another model of it, whatever its label says) is not the reason.
  for (const own of [cool(opus("a")), cool(opus("a"), { account: "Renamed" })]) {
    const x = rejected([own]);
    await assert.rejects(
      x.engine.send(x.chat.id, "hello"),
      (e) => e.code === "ACCOUNT_REAUTH_REQUIRED" && e.message === GUIDANCE,
    );
  }
  // Another account that shares the label is another account: its cooldown still shows.
  const shared = rejected([cool(opus("b"), { account: opus("a").account })]);
  await assert.rejects(shared.engine.send(shared.chat.id, "hello"), (e) =>
    waitingMessage.test(e.message),
  );
  // The same identity on another provider is not the rejected account.
  const sibling = rejected([cool(gpt("a"))]);
  await assert.rejects(sibling.engine.send(sibling.chat.id, "hello"), (e) =>
    waitingMessage.test(e.message),
  );
  // Both at once: the other account's cooldown decides the message.
  const both = rejected([cool(opus("a")), cool(opus("b"))]);
  await assert.rejects(both.engine.send(both.chat.id, "hello"), (e) =>
    waitingMessage.test(e.message),
  );
  const plain = rejected([cool(gpt())], {
    run: () => {
      throw new Error("plain failure");
    },
  });
  await assert.rejects(plain.engine.send(plain.chat.id, "hello"), /plain failure/);
});

function png() {
  const b = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(32, 16);
  b.writeUInt32BE(32, 20);
  return b;
}
const pdf = () => Buffer.from("%PDF-1.7\n%doc\n1 0 obj\n<<>>\nendobj\n");
const capable = (identity) =>
  claude(identity, SONNET, {
    supportsImages: true,
    supportedImageFormats: ["image/png"],
    supportsPdf: true,
    contextWindow: 1_000_000,
  });
const textOnly = { ...gpt(), supportsImages: false, supportsPdf: false, contextWindow: 200_000 };

// The rejected account was the only one that could serve the turn; rediscovery then no longer lists it, as the transport does. Another route is offered at first so the attempt budget does not end the turn before the no-route exit.
async function capabilityTurn(t, { others = [], after, filename, bytes, pdfPages }) {
  let offered = [capable("a"), ...others];
  const pdfExtractor = pdfPages
    ? Object.assign(new PdfExtractor({ platform: "linux" }), {
        extract: async () => ({ pageCount: pdfPages, text: "pages" }),
      })
    : undefined;
  const x = harness(t, {
    routes: () => offered,
    ids: [capable("a").id],
    retriever: null,
    ...(pdfExtractor ? { pdfExtractor } : {}),
    run: () => {
      offered = after;
      throw signIn();
    },
  });
  const attachment = await x.engine.addDraftAttachment(x.chat.id, { filename, bytes });
  return {
    x,
    send: () => x.engine.send(x.chat.id, "Look", "automatic", { attachmentIds: [attachment.id] }),
  };
}

test("an image or PDF turn that only the rejected account could serve ends with the sign-in error, not a false capability error", async (t) => {
  const only = (e) => e.code === "ACCOUNT_REAUTH_REQUIRED" && e.message === GUIDANCE;
  const image = await capabilityTurn(t, {
    others: [textOnly],
    after: [textOnly],
    filename: "shot.png",
    bytes: png(),
  });
  const document = await capabilityTurn(t, {
    others: [textOnly],
    after: [textOnly],
    filename: "doc.pdf",
    bytes: pdf(),
    pdfPages: 3,
  });
  // A PDF too long for the routes that are left: also the sign-in error, not the page limit.
  const small = { ...gpt(), supportsImages: false, supportsPdf: true, contextWindow: 32_000 };
  const long = await capabilityTurn(t, {
    others: [small],
    after: [small],
    filename: "long.pdf",
    bytes: pdf(),
    pdfPages: 20,
  });
  for (const turn of [image, document, long]) {
    await assert.rejects(turn.send(), only);
    assert.deepEqual(turn.x.calls, [capable("a").id]);
  }
});

test("without a rejected sign-in the capability error is unchanged", async (t) => {
  const image = harness(t, { routes: [textOnly], run: () => "unreachable", retriever: null });
  const attachment = await image.engine.addDraftAttachment(image.chat.id, {
    filename: "shot.png",
    bytes: png(),
  });
  await assert.rejects(
    image.engine.send(image.chat.id, "Look", "automatic", { attachmentIds: [attachment.id] }),
    (e) =>
      e.message ===
      "This message includes an image attachment, which no available model supports. Choose another model.",
  );
});

test("a sign-in failure beside a limit keeps the limit message and the guidance, for a capability turn too", async (t) => {
  const usage = `All available subscription accounts reached a usage limit. ${GUIDANCE}`;
  const codexImage = { ...gpt(), supportsImages: true, supportedImageFormats: ["image/png"] };
  for (const ids of [
    [codexImage.id, capable("a").id],
    [capable("a").id, codexImage.id],
  ]) {
    const x = harness(t, {
      routes: [capable("a"), codexImage],
      ids,
      retriever: null,
      run: ({ route }) => {
        throw route.provider === "claude" ? signIn() : quota(route.id);
      },
    });
    const attachment = await x.engine.addDraftAttachment(x.chat.id, {
      filename: "shot.png",
      bytes: png(),
    });
    await assert.rejects(
      x.engine.send(x.chat.id, "Look", "automatic", { attachmentIds: [attachment.id] }),
      (e) => e.message === usage,
    );
  }
});

test("the exit error keeps its own properties and the original is untouched", async (t) => {
  const limit = Object.assign(rate(gpt().id), {
    status: 429,
    source: "http",
    retryAt: 99,
    resetSeconds: 7,
    scope: "model",
    providerCode: "rate_limit_exceeded",
  });
  const x = harness(t, {
    routes: [claude("a"), claude("a", HAIKU), gpt()],
    ids: [sonnetA, gpt().id],
    run: ({ route }) => {
      throw route.provider === "codex" ? limit : signIn();
    },
  });
  await assert.rejects(
    x.engine.send(x.chat.id, "hello"),
    (e) =>
      e !== limit &&
      e.message === `${limit.message}. ${GUIDANCE}` &&
      ["code", "status", "source", "retryAt", "resetSeconds", "scope", "providerCode"].every(
        (key) => e[key] === limit[key],
      ),
  );
  assert.equal(limit.message, `rate ${gpt().id}`);
});

test("without a sign-in failure the exits are today's errors, unchanged", async (t) => {
  const limited = harness(t, {
    routes: [gpt("one"), gpt("two")],
    ids: [gpt("one").id, gpt("two").id],
    run: ({ route }) => {
      throw route.identity === "one" ? rate(route.id) : quota(route.id);
    },
  });
  await assert.rejects(
    limited.engine.send(limited.chat.id, "hello"),
    (e) =>
      e.message === "Available subscription routes hit rate or usage limits." &&
      e.code === undefined,
  );
  assert.deepEqual(
    limited.replies.at(-1).routeFailures.map((r) => r.reason),
    ["rate_limit", "quota"],
  );
  let thrown;
  const rateOnly = harness(t, {
    routes: [gpt("one")],
    ids: [],
    run: ({ route }) => {
      throw (thrown = rate(route.id));
    },
  });
  await assert.rejects(
    rateOnly.engine.send(rateOnly.chat.id, "hello"),
    (e) => e === thrown && e.code === "RATE_LIMITED" && e.message === `rate ${gpt("one").id}`,
  );
});

test("the attempt budget exit keeps the guidance whichever failure comes last", async (t) => {
  const accounts = [claude("a"), claude("b")];
  const failWith =
    (kinds) =>
    ({ route }) => {
      throw kinds[route.identity](route.id);
    };
  const bothSignIn = harness(t, {
    routes: accounts,
    ids: [sonnetA, sonnetB],
    run: failWith({ a: () => signIn(), b: () => signIn() }),
  });
  await assert.rejects(
    bothSignIn.engine.send(bothSignIn.chat.id, "hello"),
    (e) => e.code === "ACCOUNT_REAUTH_REQUIRED" && e.message === GUIDANCE,
  );
  assert.deepEqual(bothSignIn.calls, [sonnetA, sonnetB]);
  assert.deepEqual(
    bothSignIn.replies.at(-1).routeFailures.map((r) => [r.attempt, r.reason]),
    [
      [1, "sign_in"],
      [2, "sign_in"],
    ],
  );
  const usage = `All available subscription accounts reached a usage limit. ${GUIDANCE}`;
  const quotaThenSignIn = harness(t, {
    routes: accounts,
    ids: [sonnetA, sonnetB],
    run: failWith({ a: quota, b: () => signIn() }),
  });
  await assert.rejects(
    quotaThenSignIn.engine.send(quotaThenSignIn.chat.id, "hello"),
    (e) => e.message === usage,
  );
  const signInThenQuota = harness(t, {
    routes: accounts,
    ids: [sonnetA, sonnetB],
    run: failWith({ a: () => signIn(), b: quota }),
  });
  await assert.rejects(
    signInThenQuota.engine.send(signInThenQuota.chat.id, "hello"),
    (e) => e.message === usage,
  );
  const rateThenSignIn = harness(t, {
    routes: accounts,
    ids: [sonnetA, sonnetB],
    run: failWith({ a: rate, b: () => signIn() }),
  });
  await assert.rejects(
    rateThenSignIn.engine.send(rateThenSignIn.chat.id, "hello"),
    (e) => e.message === `Available subscription routes hit rate or usage limits. ${GUIDANCE}`,
  );
  const signInThenRate = harness(t, {
    routes: accounts,
    ids: [sonnetA, sonnetB],
    run: failWith({ a: () => signIn(), b: rate }),
  });
  await assert.rejects(
    signInThenRate.engine.send(signInThenRate.chat.id, "hello"),
    (e) => e.code === "RATE_LIMITED" && e.message === `rate ${sonnetB}. ${GUIDANCE}`,
  );
  const plain = harness(t, {
    routes: accounts,
    ids: [sonnetA, sonnetB],
    run: failWith({ a: quota, b: quota }),
  });
  await assert.rejects(
    plain.engine.send(plain.chat.id, "hello"),
    (e) => e.message === "All available subscription accounts reached a usage limit",
  );
});

const compacting = (t, { compactor, ...options }) =>
  harness(t, {
    routes: [claude("a"), claude("a", HAIKU), claude("b")],
    ids: [sonnetA, sonnetB],
    run: () => "answered",
    compactor: { compact: compactor },
    contextManager: {
      prepare: async ({ route, compactor }) => {
        await compactor.compact({ route, messages: [] });
        return { messages: [], estimatedTokens: 0, contextWindow: 1000, sources: [] };
      },
    },
    ...options,
  });

test("a rejected sign-in on the cheaper compaction model is not retried on that account and Automatic moves on", async (t) => {
  const seen = [];
  const x = compacting(t, {
    compactor: async ({ route }) => {
      seen.push(route.id);
      if (route.identity === "a") throw signIn();
      return "summary";
    },
  });
  x.engine.setSetting("compactionModel", `claude:${HAIKU}`);
  await x.engine.send(x.chat.id, "hello");
  // The cheaper Haiku on account a fails; Sonnet on a is not tried for the summary; account b has no Haiku, so Sonnet b writes it.
  assert.deepEqual(seen, [haikuA, sonnetB]);
  assert.deepEqual(x.calls, [sonnetB]);
  assert.equal(reasonOf(x.engine, x.chat.id), "Sonnet 5.5 needs sign-in; Test order");
  assert.deepEqual(x.replies[0].routeFailures, [row(1, "claude", HAIKU, "compaction", "sign_in")]);
  assert.equal("limitEvents" in x.replies[0], false);
});

test("a rejected sign-in on the turn's own compaction route fails a pin on one account on the spot", async (t) => {
  const x = compacting(t, {
    compactor: async () => {
      throw signIn();
    },
  });
  await assert.rejects(x.engine.send(x.chat.id, "hello", sonnetA), {
    code: "ACCOUNT_REAUTH_REQUIRED",
  });
  assert.deepEqual(x.calls, []);
  assert.deepEqual(x.replies.at(-1).routeFailures, [
    row(1, "claude", SONNET, "compaction", "sign_in"),
  ]);
});

test("a rejected sign-in on the compaction route of a pinned model moves to its next account, and ends naming both when both fail", async (t) => {
  const x = compacting(t, {
    compactor: async () => {
      throw signIn();
    },
  });
  await assert.rejects(
    x.engine.send(x.chat.id, "hello", `claude:${SONNET}`),
    (e) =>
      e.code === "ACCOUNT_REAUTH_REQUIRED" &&
      e.message ===
        `${GUIDANCE} Accounts tried: a@example.test (sign-in rejected), b@example.test (sign-in rejected).`,
  );
  assert.deepEqual(x.calls, []);
  assert.deepEqual(
    x.replies.at(-1).routeFailures.map((f) => [f.model, f.phase, f.reason]),
    [
      [SONNET, "compaction", "sign_in"],
      [SONNET, "compaction", "sign_in"],
    ],
  );
});

test("the real context manager rethrows a sign-in failure instead of retrying smaller chunks", async (t) => {
  const fullStructured = () => SUMMARY_SECTIONS.map((name) => `## ${name}\n- ok`).join("\n");
  const seen = [];
  const x = harness(t, {
    routes: [
      { ...claude("a"), contextWindow: 800 },
      { ...claude("b"), contextWindow: 800 },
    ],
    ids: [sonnetA, sonnetB],
    contextManager: new ContextManager({ contextWindow: 800, recentTurns: 1 }),
    compactor: {
      compact: async ({ route }) => {
        seen.push(route.id);
        if (route.identity === "a") throw signIn();
        return fullStructured();
      },
    },
    run: () => "detail ".repeat(260),
  });
  await x.engine.send(x.chat.id, "First " + "q".repeat(600));
  assert.deepEqual(seen, [], "the first turn needs no summary");
  x.calls.length = 0;
  x.replies.length = 0;
  await x.engine.send(x.chat.id, "Second " + "q".repeat(600));
  // Account a gets its one summary request and fails; the chunk retry neither halves and retries it nor trims on a. Account b then writes the summary.
  assert.equal(seen.filter((id) => id === sonnetA).length, 1);
  assert.equal(seen[0], sonnetA);
  assert(seen.slice(1).every((id) => id === sonnetB));
  assert.deepEqual(x.calls, [sonnetB]);
  assert.deepEqual(x.replies.at(-1).routeFailures, [
    row(1, "claude", SONNET, "compaction", "sign_in"),
  ]);
  assert.equal(reasonOf(x.engine, x.chat.id), "Sonnet 5.5 needs sign-in; Test order");
});

test("a pin on one account stops on the spot with the reconnect guidance and names the account", async (t) => {
  const x = harness(t, {
    routes: [claude("a"), claude("b")],
    ids: [sonnetA, sonnetB],
    run: () => {
      throw signIn();
    },
  });
  await assert.rejects(
    x.engine.send(x.chat.id, "hello", sonnetA),
    (e) =>
      e.code === "ACCOUNT_REAUTH_REQUIRED" &&
      e.message === `${GUIDANCE} Accounts tried: a@example.test (sign-in rejected).`,
  );
  assert.deepEqual(x.calls, [sonnetA]);
  assert.equal(x.replies.at(-1).quota, false);
});

test("a pinned model tries every account whose sign-in was rejected before it ends with the reconnect guidance", async (t) => {
  const x = harness(t, {
    routes: [claude("a"), claude("b")],
    ids: [sonnetA, sonnetB],
    run: () => {
      throw signIn();
    },
  });
  await assert.rejects(
    x.engine.send(x.chat.id, "hello", `claude:${SONNET}`),
    (e) =>
      e.code === "ACCOUNT_REAUTH_REQUIRED" &&
      e.message ===
        `${GUIDANCE} Accounts tried: a@example.test (sign-in rejected), b@example.test (sign-in rejected).`,
  );
  assert.deepEqual(x.calls, [sonnetA, sonnetB]);
  assert.equal(x.replies.at(-1).quota, false);
});

test("no replay after streamed text, an abort, consumed steering or a dispatched tool", async (t) => {
  const partial = harness(t, {
    routes: [claude("a"), claude("b")],
    ids: [sonnetA, sonnetB],
    run: ({ onDelta }) => {
      onDelta("visible");
      throw signIn();
    },
  });
  await assert.rejects(partial.engine.send(partial.chat.id, "hello"), {
    code: "ACCOUNT_REAUTH_REQUIRED",
  });
  assert.deepEqual(partial.calls, [sonnetA]);
  const stopped = harness(t, {
    routes: [claude("a"), claude("b")],
    ids: [sonnetA, sonnetB],
    run: () => {
      stopped.engine.interruptRuns();
      throw signIn();
    },
  });
  await assert.rejects(stopped.engine.send(stopped.chat.id, "hello"), /aborted/);
  assert.deepEqual(stopped.calls, [sonnetA]);
  assert.equal(stopped.engine.getChat(stopped.chat.id).status, "interrupted");
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const steered = harness(t, {
    routes: [claude("a"), claude("b")],
    ids: [sonnetA, sonnetB],
    run: async (request) => {
      entered.resolve();
      await release.promise;
      assert.equal(request.pollSteering().length, 1);
      throw signIn();
    },
  });
  const turn = steered.engine.send(steered.chat.id, "Initial task"),
    outcome = assert.rejects(turn, { code: "ACCOUNT_REAUTH_REQUIRED" });
  await entered.promise;
  assert.equal(
    (await steered.engine.send(steered.chat.id, "Steer now", undefined, { now: true })).queued,
    true,
  );
  release.resolve();
  await outcome;
  assert.deepEqual(steered.calls, [sonnetA]);
  const registry = new ToolRegistry(toolContracts).register("web_search", {
    id: "fake-search",
    version: "1",
    execute: async ({ query }) => ({ content: `found: ${query}`, isError: false }),
  });
  const dispatched = harness(t, {
    routes: [claude("a"), claude("b")],
    ids: [sonnetA, sonnetB],
    toolRegistry: registry,
    run: async (request) => {
      assert.equal(
        (await request.tools.call({ id: "c1", name: "web_search", arguments: { query: "tests" } }))
          .isError,
        false,
      );
      throw signIn();
    },
  });
  await assert.rejects(dispatched.engine.send(dispatched.chat.id, "hello"), {
    code: "ACCOUNT_REAUTH_REQUIRED",
  });
  assert.deepEqual(dispatched.calls, [sonnetA]);
  await registry.shutdown();
});

test("route failures are bounded and carry no message text, account or identity", async (t) => {
  const secret = "secret OAuth body for victim@example.test";
  const accounts = Array.from({ length: 40 }, (_, i) =>
    claude(`id-${i}`, SONNET, { account: `person-${i}@example.test` }),
  );
  const x = harness(t, {
    routes: accounts,
    ids: accounts.map((a) => a.id),
    run: () => {
      throw signIn(secret);
    },
  });
  await assert.rejects(
    x.engine.send(x.chat.id, "hello"),
    (e) => e.code === "ACCOUNT_REAUTH_REQUIRED" && e.message === secret,
  );
  const failures = x.replies.at(-1).routeFailures;
  assert.equal(failures.length, 32);
  assert.deepEqual(
    failures.map((f) => f.attempt),
    Array.from({ length: 32 }, (_, i) => i + 1),
  );
  assert(
    failures.every(
      (f) =>
        JSON.stringify(Object.keys(f)) === '["attempt","provider","model","phase","reason"]' &&
        f.reason === "sign_in",
    ),
  );
  assert.doesNotMatch(JSON.stringify(failures), /secret|victim|person-|id-\d|example\.test/);
});
