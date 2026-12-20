import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { routers } from "../../plugins/router/src/routers.ts";
/** The router plugin's slots with their pick replaced: the plan, admission and efforts stay the real ones. */
const pickWith = (route) =>
  Object.fromEntries(Object.entries(routers).map(([tag, slot]) => [tag, { ...slot, route }]));

// Nick, 2026-11-27: with several connected accounts of one provider for the chosen model, every account is tried before the turn
// gives up (a pinned model ends with an error) or moves on (Automatic switches model). A pin on one account stays on that account.
const GUIDANCE =
  "Claude sign-in renewal was denied. In Settings → Providers, sign in to this Anthropic account again.";
const failures = {
  rate: (id) => Object.assign(new Error(`rate ${id}`), { code: "RATE_LIMITED", status: 429 }),
  quota: (id) => Object.assign(new Error(`quota ${id}`), { code: "QUOTA_EXHAUSTED" }),
  signIn: () => Object.assign(new Error(GUIDANCE), { code: "ACCOUNT_REAUTH_REQUIRED" }),
};
const WORDS = { rate: "rate limited", quota: "usage limit reached", signIn: "sign-in rejected" };
const SONNET = "claude-sonnet-5-5";
const claude = (identity, model = SONNET, extra = {}) => ({
  id: `claude:${identity}:${model}`,
  provider: "claude",
  model,
  displayName: "Sonnet 5.5",
  account: `${identity}@example.test`,
  identity,
  efforts: ["medium"],
  defaultEffort: "medium",
  ...extra,
});
const gpt = () => ({
  id: "codex:chatgpt",
  provider: "codex",
  model: "gpt-5-6",
  displayName: "GPT 5.6",
  account: "chatgpt",
  identity: "chatgpt",
  efforts: ["medium"],
  defaultEffort: "medium",
});
const [a, b, c] = ["a", "b", "c"].map((identity) => claude(identity));
const MODEL = `claude:${SONNET}`;
const order =
  (...ids) =>
  ({ routes }) => ({
    route: ids.map((id) => routes.find((r) => r.id === id)).find(Boolean) ?? routes[0],
    reason: "Test order",
  });

function harness(t, { routes, run, ids = [], ...options }) {
  const dir = mkdtempSync(join(tmpdir(), "jai-account-failover-")),
    replies = [],
    calls = [],
    requests = [];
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
        requests.push(request);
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
  return { engine, replies, calls, requests, chat: engine.createChat() };
}
// The named accounts fail with their kind; every other account answers.
const failing =
  (kinds) =>
  ({ route }) => {
    const kind = kinds[route.identity];
    if (kind) throw failures[kind](route.id);
    return "answered";
  };

for (const kind of ["rate", "quota", "signIn"]) {
  test(`a pinned model tries the next connected account after ${kind}`, async (t) => {
    const x = harness(t, { routes: [a, b], ids: [a.id, b.id], run: failing({ a: kind }) });
    const result = await x.engine.send(x.chat.id, "hello", MODEL);
    assert.deepEqual(x.calls, [a.id, b.id]);
    assert.equal(result.messages.at(-1).content, "answered");
    assert.equal(result.messages.at(-1).route.id, b.id);
  });

  test(`a pinned model with three accounts tries each one after ${kind}`, async (t) => {
    const x = harness(t, {
      routes: [a, b, c],
      ids: [a.id, b.id, c.id],
      run: failing({ a: kind, b: kind }),
    });
    const result = await x.engine.send(x.chat.id, "hello", MODEL);
    assert.deepEqual(x.calls, [a.id, b.id, c.id]);
    assert.equal(result.messages.at(-1).route.id, c.id);
  });

  test(`a pinned model ends with an error naming every account tried when all fail with ${kind}`, async (t) => {
    const x = harness(t, {
      routes: [a, b],
      ids: [a.id, b.id],
      run: failing({ a: kind, b: kind }),
    });
    await assert.rejects(x.engine.send(x.chat.id, "hello", MODEL), (e) => {
      assert.match(
        e.message,
        new RegExp(
          `Accounts tried: a@example\\.test \\(${WORDS[kind]}\\), b@example\\.test \\(${WORDS[kind]}\\)\\.$`,
        ),
      );
      assert.equal(e.code, kind === "rate" ? "RATE_LIMITED" : failures[kind]("x").code);
      return true;
    });
    assert.deepEqual(x.calls, [a.id, b.id]);
    const failed = x.engine.getChat(x.chat.id).messages.at(-1);
    assert.equal(failed.status, "error");
    assert.match(failed.error, /a@example\.test .*b@example\.test/);
  });

  test(`Automatic moves to the next model only after every account of the first failed with ${kind}`, async (t) => {
    const x = harness(t, {
      routes: [a, b, gpt()],
      ids: [a.id, b.id, gpt().id],
      run: ({ route }) => {
        if (route.provider === "claude") throw failures[kind](route.id);
        return "answered";
      },
    });
    const result = await x.engine.send(x.chat.id, "hello");
    assert.deepEqual(x.calls, [a.id, b.id, gpt().id]);
    assert.equal(result.messages.at(-1).route.id, gpt().id);
  });

  test(`a pin on one account stays on it after ${kind}`, async (t) => {
    const x = harness(t, { routes: [a, b], ids: [a.id, b.id], run: failing({ a: kind }) });
    await assert.rejects(x.engine.send(x.chat.id, "hello", a.id), (e) => {
      assert.match(
        e.message,
        new RegExp(`Accounts tried: a@example\\.test \\(${WORDS[kind]}\\)\\.$`),
      );
      return true;
    });
    assert.deepEqual(x.calls, [a.id]);
  });
}

test("a pinned model whose accounts fail in different ways names each reason", async (t) => {
  const x = harness(t, {
    routes: [a, b, c],
    ids: [a.id, b.id, c.id],
    run: failing({ a: "signIn", b: "quota", c: "rate" }),
  });
  await assert.rejects(x.engine.send(x.chat.id, "hello", MODEL), (e) => {
    assert.equal(e.code, "RATE_LIMITED");
    assert.match(
      e.message,
      /Accounts tried: a@example\.test \(sign-in rejected\), b@example\.test \(usage limit reached\), c@example\.test \(rate limited\)\.$/,
    );
    // The reconnect guidance for the rejected account is not lost.
    assert(e.message.includes(GUIDANCE));
    return true;
  });
  assert.deepEqual(x.calls, [a.id, b.id, c.id]);
});

test("a pinned model with one connected account stops there and names it", async (t) => {
  const x = harness(t, { routes: [a], ids: [a.id], run: failing({ a: "rate" }) });
  await assert.rejects(x.engine.send(x.chat.id, "hello", MODEL), /Accounts tried: a@example\.test/);
  assert.deepEqual(x.calls, [a.id]);
});

test("a failure that is not the account's still ends a pinned turn at once", async (t) => {
  const x = harness(t, {
    routes: [a, b],
    ids: [a.id, b.id],
    run: () => {
      throw new Error("Claude request failed (400)");
    },
  });
  await assert.rejects(x.engine.send(x.chat.id, "hello", MODEL), (e) => {
    assert.equal(e.message, "Claude request failed (400)");
    return true;
  });
  assert.deepEqual(x.calls, [a.id]);
});

test("a pinned model does not retry the rate limit inside the request while another account waits", async (t) => {
  const two = harness(t, { routes: [a, b], ids: [a.id, b.id], run: failing({ a: "rate" }) });
  await two.engine.send(two.chat.id, "hello", MODEL);
  assert.deepEqual(
    two.requests.map((r) => r.retryRateLimits),
    [false, undefined],
    "account a hands over at once; account b is the last, so it may retry",
  );
  const one = harness(t, { routes: [a], ids: [a.id], run: () => "answered" });
  await one.engine.send(one.chat.id, "hello", MODEL);
  assert.deepEqual(
    one.requests.map((r) => r.retryRateLimits),
    [undefined],
  );
  const pinnedAccount = harness(t, { routes: [a, b], ids: [a.id], run: () => "answered" });
  await pinnedAccount.engine.send(pinnedAccount.chat.id, "hello", a.id);
  assert.deepEqual(
    pinnedAccount.requests.map((r) => r.retryRateLimits),
    [undefined],
    "a pin on one account has no other account to hand over to",
  );
  const auto = harness(t, { routes: [a, b], ids: [a.id], run: () => "answered" });
  await auto.engine.send(auto.chat.id, "hello");
  assert.deepEqual(
    auto.requests.map((r) => r.retryRateLimits),
    [false],
  );
});

const compacting = (t, { compactor, routes = [a, claude("a", "claude-haiku-5-5"), b], ids }) =>
  harness(t, {
    routes,
    ids: ids ?? [a.id, b.id],
    run: () => "answered",
    compactor: { compact: compactor },
    contextManager: {
      prepare: async ({ route, compactor }) => {
        await compactor.compact({ route, messages: [] });
        return { messages: [], estimatedTokens: 0, contextWindow: 1000, sources: [] };
      },
    },
  });

for (const kind of ["rate", "quota", "signIn"]) {
  test(`a ${kind} failure while compacting hands a pinned model to its next account`, async (t) => {
    const seen = [];
    const x = compacting(t, {
      compactor: async ({ route }) => {
        seen.push(route.id);
        if (route.identity === "a") throw failures[kind](route.id);
        return "summary";
      },
    });
    x.engine.setSetting("compactionModel", "claude:claude-haiku-5-5");
    const result = await x.engine.send(x.chat.id, "hello", MODEL);
    // The cheaper Haiku on account a fails; neither Sonnet on a nor a retry is spent on that account. Account b has no Haiku, so Sonnet b writes the summary.
    assert.deepEqual(seen, ["claude:a:claude-haiku-5-5", b.id]);
    assert.deepEqual(x.calls, [b.id]);
    assert.equal(result.messages.at(-1).route.id, b.id);
  });
}

test("a pin on one account keeps retrying its own compaction on the account's turn model", async (t) => {
  const seen = [];
  const x = compacting(t, {
    ids: [a.id],
    compactor: async ({ route }) => {
      seen.push(route.id);
      if (route.id === "claude:a:claude-haiku-5-5") throw failures.rate(route.id);
      return "summary";
    },
  });
  x.engine.setSetting("compactionModel", "claude:claude-haiku-5-5");
  await x.engine.send(x.chat.id, "hello", a.id);
  assert.deepEqual(seen, ["claude:a:claude-haiku-5-5", a.id]);
  assert.deepEqual(x.calls, [a.id]);
});

test("each failed account is a row in routeFailures and, for a limit, in limitEvents", async (t) => {
  const x = harness(t, {
    routes: [a, b, c],
    ids: [a.id, b.id, c.id],
    run: failing({ a: "rate", b: "signIn" }),
  });
  await x.engine.send(x.chat.id, "hello", MODEL);
  assert.deepEqual(
    x.replies[0].routeFailures.map((f) => [f.attempt, f.reason]),
    [
      [1, "rate_limit"],
      [2, "sign_in"],
    ],
  );
  assert.equal(x.replies[0].limitEvents.length, 1);
  const json = JSON.stringify([x.replies[0].routeFailures, x.replies[0].limitEvents]);
  assert(!json.includes("example.test"), "no account label in the diagnostics");
});

test("a limit event carries the request id and whether the service sent quota information", async (t) => {
  const x = harness(t, {
    routes: [a, b],
    ids: [a.id, b.id],
    run: ({ route }) => {
      if (route.identity === "a")
        throw Object.assign(new Error("Claude request failed (429)"), {
          code: "RATE_LIMITED",
          status: 429,
          source: "http",
          providerCode: "rate_limit_error",
          requestId: "req_011CTest",
          quotaInfo: false,
        });
      return "answered";
    },
  });
  await x.engine.send(x.chat.id, "hello", MODEL);
  assert.deepEqual(x.replies[0].limitEvents, [
    {
      attempt: 1,
      provider: "claude",
      model: SONNET,
      phase: "reply",
      code: "RATE_LIMITED",
      status: 429,
      source: "http",
      providerCode: "rate_limit_error",
      requestId: "req_011CTest",
      quotaInfo: false,
    },
  ]);
});

test("the rule is the engine's, not Claude's: two ChatGPT accounts and two Google accounts of one model", async (t) => {
  const other = (provider, model, identity) => ({
    id: `${provider}:${identity}:${model}`,
    provider,
    model,
    displayName: model,
    account: `${identity}@example.test`,
    identity,
    efforts: ["medium"],
    defaultEffort: "medium",
  });
  for (const [provider, model, kind] of [
    ["codex", "gpt-5-6", "rate"],
    ["antigravity", "gemini-3-pro", "quota"],
  ]) {
    const one = other(provider, model, "one"),
      two = other(provider, model, "two");
    const x = harness(t, {
      routes: [one, two],
      ids: [one.id, two.id],
      run: ({ route }) => {
        if (route.identity === "one") throw failures[kind](route.id);
        return "answered";
      },
    });
    const result = await x.engine.send(x.chat.id, "hello", `${provider}:${model}`);
    assert.deepEqual(x.calls, [one.id, two.id], provider);
    assert.equal(result.messages.at(-1).route.id, two.id, provider);
  }
});

test("repeated or empty labels are numbered, and a keyed router is named without the word accounts", async (t) => {
  const same = [
    { ...claude("a"), account: "Claude" },
    { ...claude("b"), account: "Claude" },
  ];
  const twins = harness(t, {
    routes: same,
    ids: [same[0].id, same[1].id],
    run: failing({ a: "rate", b: "rate" }),
  });
  await assert.rejects(twins.engine.send(twins.chat.id, "hello", MODEL), (e) => {
    assert(
      e.message.endsWith(
        "Accounts tried: Claude account 1 (rate limited), Claude account 2 (rate limited).",
      ),
      e.message,
    );
    return true;
  });
  const empty = [
    { ...claude("a"), account: "" },
    { ...claude("b"), account: "b@example.test" },
  ];
  const mixed = harness(t, {
    routes: empty,
    ids: [empty[0].id, empty[1].id],
    run: failing({ a: "quota", b: "rate" }),
  });
  await assert.rejects(mixed.engine.send(mixed.chat.id, "hello", MODEL), (e) => {
    assert(
      e.message.endsWith(
        "Accounts tried: Claude account 1 (usage limit reached), b@example.test (rate limited).",
      ),
      e.message,
    );
    return true;
  });
  const keyed = {
    id: "openrouter:default:key:some-model",
    provider: "openrouter",
    model: "some-model",
    displayName: "Some model",
    account: "OpenRouter",
    identity: "key",
    billing: "key",
    efforts: ["medium"],
    defaultEffort: "medium",
  };
  const router = harness(t, {
    routes: [keyed],
    ids: [keyed.id],
    run: () => {
      throw failures.quota("k");
    },
  });
  await assert.rejects(
    router.engine.send(router.chat.id, "hello", "openrouter:some-model"),
    (e) => {
      assert(e.message.endsWith(" Tried: OpenRouter (usage limit reached)."), e.message);
      assert.doesNotMatch(e.message, /accounts/i);
      return true;
    },
  );
});

test("a pinned agent's failure reaches its parent's model and the agent list without any account label, while a chat's own error names them", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-account-failover-agents-"));
  const tools = createMacTools({ workspaceRoot: dir });
  const seen = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "test.sqlite"),
    routes: [a, b],
    retriever: {},
    routers: pickWith(order(a.id, b.id)),
    toolRegistry: tools,
    transport: {
      isQuotaError: () => false,
      run: async ({ messages, route, tools: host }) => {
        seen.push(messages);
        const isAgent = messages.some(
          (m) => m.role === "system" && m.content.startsWith("You are an agent:"),
        );
        if (isAgent) throw failures.rate(route.id);
        if (messages.findLast((m) => m.role === "user").content === "go")
          await host.call({
            name: "agent_start",
            id: "start",
            arguments: { brief: "Pinned work", acceptance: "It is done." },
          });
        return "seen";
      },
    },
  });
  t.after(async () => {
    engine.interruptRuns();
    await engine.whenIdle();
    await tools.shutdown();
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat();
  await engine.send(chat.id, "go", MODEL);
  await engine.whenIdle();
  const [agent] = engine.listAgents(chat.id);
  assert.equal(agent.workState, "failed");
  const reports = engine
    .getChat(chat.id)
    .messages.filter((m) => m.sender === "agent")
    .map((m) => m.content);
  assert(
    reports.some((text) => text.includes("2 Claude accounts tried (rate limited)")),
    JSON.stringify(reports),
  );
  const everything = JSON.stringify([
    reports,
    engine.listAgents(chat.id),
    engine.getChat(agent.id).messages.map((m) => m.error),
    engine.db.prepare("SELECT payload FROM events").all(),
    seen,
  ]);
  assert.doesNotMatch(
    everything,
    /example\.test/,
    "no account label reaches a model or an agent's record",
  );
  // A chat of the user's own still names the accounts.
  const own = harness(t, {
    routes: [a, b],
    ids: [a.id, b.id],
    run: failing({ a: "rate", b: "rate" }),
  });
  await assert.rejects(
    own.engine.send(own.chat.id, "hello", MODEL),
    /a@example\.test.*b@example\.test/,
  );
  assert.match(
    own.engine.getChat(own.chat.id).messages.at(-1).error,
    /a@example\.test.*b@example\.test/,
  );
});
