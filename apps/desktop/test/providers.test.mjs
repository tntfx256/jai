import test from "node:test";
import assert from "node:assert/strict";
import { createTransport as createSubscriptionTransport } from "@jai/providers/index";

const createTransport = (options) =>
  createSubscriptionTransport({
    antigravity: { routes: async () => [] },
    ...options,
  });

test("a task class decides quick or reasoning whatever the message says", async () => {
  const { selectRoute } = await import("@jai/router-plugin/select");
  const routes = [
    { id: "a", model: "gpt-6.2-astra" },
    { id: "l", model: "gpt-6-luna" },
  ];
  const analysis = { messages: [{ role: "user", content: "Analyze this difficult issue" }] },
    plain = { messages: [{ role: "user", content: "hello" }] };
  assert.equal(selectRoute({ routes, chat: analysis, taskClass: "quick" }).route.id, "l");
  assert.equal(selectRoute({ routes, chat: plain, taskClass: "reasoning" }).route.id, "a");
  assert.equal(selectRoute({ routes, chat: analysis }).route.id, "a");
  assert.equal(selectRoute({ routes, chat: plain }).route.id, "l");
});

test("per-account spreading prefers free accounts and never blocks when all are full", async () => {
  const { selectRoute } = await import("@jai/router-plugin/select");
  const chat = { messages: [{ role: "user", content: "Analyze this" }] };
  const routes = [
    { id: "a1", provider: "p", identity: "one", model: "gpt-6.2-astra" },
    { id: "a2", provider: "p", identity: "two", model: "gpt-6.2-astra" },
    { id: "o", provider: "q", model: "opus-x" },
  ];
  const load = (counts) => (route) => counts[route.id] ?? 0;
  // Both astra accounts full: the next ranked model is used.
  assert.equal(
    selectRoute({ routes, chat, inFlightFor: load({ a1: 2, a2: 2 }), maxRunsPerAccount: 2 }).route
      .id,
    "o",
  );
  // The less loaded of two accounts of one model wins.
  assert.equal(
    selectRoute({ routes, chat, inFlightFor: load({ a1: 1, a2: 0 }), maxRunsPerAccount: 2 }).route
      .id,
    "a2",
  );
  // Every account full: the least loaded route is still returned.
  assert.equal(
    selectRoute({ routes, chat, inFlightFor: load({ a1: 3, a2: 2, o: 4 }), maxRunsPerAccount: 2 })
      .route.id,
    "a2",
  );
  // Without a cap nothing changes.
  assert.equal(selectRoute({ routes, chat, inFlightFor: load({ a1: 5 }) }).route.id, "a2");
});

test("selection uses task and respects pins and exhausted routes", async () => {
  const { selectRoute } = await import("@jai/router-plugin/select");
  const routes = [
    { id: "c", model: "sonnet" },
    { id: "a", model: "gpt-6.2-astra" },
    { id: "l", model: "gpt-6-luna" },
  ];
  assert.equal(
    selectRoute({ routes, chat: { messages: [{ role: "user", content: "hello" }] } }).route.id,
    "l",
  );
  assert.equal(
    selectRoute({
      routes,
      chat: { messages: [{ role: "user", content: "Analyze this difficult issue" }] },
    }).route.id,
    "a",
  );
  assert.equal(
    selectRoute({
      routes,
      chat: {
        messages: [
          {
            role: "user",
            content: "Give a reasoned comparison of two designs for resuming a chat after a crash.",
          },
        ],
      },
    }).route.id,
    "a",
  );
  assert.equal(selectRoute({ routes, preferred: "c" }).route.id, "c");
  assert.throws(() => selectRoute({ routes, preferred: "missing" }), /unavailable/);
  assert.equal(
    selectRoute({ routes: routes.map((r) => ({ ...r, exhausted: r.id === "l" })) }).route.id,
    "c",
  );
  const compatible = routes.map((route) => ({
    ...route,
    efforts: route.id === "a" ? ["high", "xhigh"] : ["low", "high"],
  }));
  assert.equal(
    selectRoute({ routes: compatible, chat: { text: "hello" }, effort: "xhigh" }).route.id,
    "a",
  );
  assert.equal(
    selectRoute({ routes: compatible, chat: { text: "hello" }, effort: "xhigh", preferred: "c" })
      .route.id,
    "c",
  );
  const google = {
    id: "g",
    model: "gemini",
    efforts: ["low", "high"],
    legacyEfforts: { "g-low": "low" },
  };
  assert.equal(selectRoute({ routes: [google], preferred: "g-low" }).route, google);
});

test("ChatGPT quota applies to the selected account and preserves the reported reset", async () => {
  let now = 1_000_000;
  let scope = "*";
  const first = {
    provider: "codex",
    id: "codex:plan:a:sonnet",
    identity: "a",
    account: "First",
    model: "sonnet",
  };
  const same = { ...first, id: "codex:plan:a:opus", model: "opus" };
  const other = { ...first, id: "codex:plan:b:sonnet", identity: "b", account: "Second" };
  const codex = {
    listAccounts: async () => [
      { id: "first", label: "First", connected: true },
      { id: "second", label: "Second", connected: true },
    ],
    routes: async () => [first, same, other],
    run: async ({ route, systemChannel }) => {
      assert.equal(systemChannel, true);
      if (route.identity === first.identity) {
        throw Object.assign(new Error("ChatGPT usage limit reached"), {
          code: "QUOTA_EXHAUSTED",
          resetSeconds: now / 1000 + 1000,
          scope,
        });
      }
      return "second account";
    },
  };
  const transport = createTransport({ chatgpt: codex, now: () => now });
  assert.deepEqual(
    (await transport.subscriptionStatuses()).filter((s) => s.id === "codex"),
    [
      { id: "codex", profileId: "first", account: "First", status: "connected" },
      { id: "codex", profileId: "second", account: "Second", status: "connected" },
    ],
  );
  const options = { messages: [{ role: "user", content: "Hello" }], systemChannel: true };
  await assert.rejects(transport.run({ ...options, route: first }), { code: "QUOTA_EXHAUSTED" });
  assert.deepEqual(await transport.routes(), [other]);
  assert.equal(await transport.run({ ...options, route: other }), "second account");
  now = 2_000_001;
  assert.deepEqual(await transport.routes(), [first, same, other]);
  scope = first.model;
  await assert.rejects(transport.run({ ...options, route: first }), { code: "QUOTA_EXHAUSTED" });
  assert.deepEqual(await transport.routes(), [same, other]);
});

test("Antigravity model quota preserves the other models on the same subscription", async () => {
  let clock = 1_000_000;
  const [flash, argon] = ["gemini-3.8-flash-low", "gemini-4-argon-high"].map((model) => ({
    id: "antigravity:default:google-account:" + model,
    model,
    provider: "antigravity",
    identity: "google-account",
    account: "Google",
  }));
  const transport = createTransport({
    now: () => clock,
    antigravity: {
      routes: async () => [flash, argon],
      run: async ({ route, onDelta }) => {
        if (route === flash)
          throw Object.assign(new Error("Antigravity usage limit reached"), {
            code: "QUOTA_EXHAUSTED",
            resetSeconds: 1100,
          });
        onDelta("Answer");
        return "Answer";
      },
    },
  });
  const messages = [{ role: "user", content: "A question" }];
  await assert.rejects(transport.run({ route: flash, messages }), (error) =>
    transport.isQuotaError(error),
  );
  assert.deepEqual(
    (await transport.routes()).filter((r) => r.provider === "antigravity"),
    [argon],
  );
  assert.equal(await transport.run({ route: argon, messages }), "Answer");
  clock = 1_100_000;
  assert.deepEqual(
    (await transport.routes()).filter((r) => r.provider === "antigravity"),
    [flash, argon],
  );
});

test("a Claude pin skips Antigravity discovery", async () => {
  let googleLookups = 0;
  const transport = createTransport({
    antigravity: {
      routes: async () => {
        googleLookups++;
        return [];
      },
    },
  });
  assert.deepEqual(await transport.routes({ preferred: "claude:default:identity:opus" }), []);
  assert.equal(googleLookups, 0);
});

test("ChatGPT routes and sign-in use JAI accounts and invalidate cached discovery", async () => {
  const signIns = [];
  const route = {
    provider: "codex",
    id: "codex:profile:identity:gpt-test",
    model: "gpt-test",
    identity: "identity",
  };
  const account = {
    id: "profile",
    email: "profile@example.test",
    label: "Personal",
    connected: true,
  };
  let discoveries = 0;
  const transport = createTransport({
    chatgpt: {
      listAccounts: async () => [
        account,
        { id: "consent", label: "Needs consent", connected: false, needsConsent: true },
      ],
      routes: async () => {
        discoveries++;
        return [route];
      },
      run: async ({ messages, systemChannel, onQuota }) => {
        assert.equal(systemChannel, true);
        onQuota({ usedPercent: 31 });
        return messages.at(-1).content;
      },
    },
  });
  const args = { preferred: "codex:profile" };
  assert.deepEqual(await transport.routes(args), [route]);
  await transport.routes(args);
  assert.equal(discoveries, 1);
  assert.deepEqual(
    (await transport.subscriptionStatuses()).filter((s) => s.id === "codex"),
    [
      {
        id: "codex",
        profileId: account.id,
        account: account.label,
        email: account.email,
        status: "connected",
      },
      {
        id: "codex",
        profileId: "consent",
        account: "Needs consent",
        status: "signed-out",
        needsConsent: true,
        detail: "Authorize ChatGPT plan usage for this account.",
      },
    ],
  );
  assert.equal(
    await transport.run({
      route,
      messages: [{ role: "user", content: "Hello" }],
      systemChannel: true,
    }),
    "Hello",
  );
  assert.equal(transport.quotaFor(route).usedPercent, 31);
  await transport.signIn(
    { signIn: async (...details) => signIns.push(details) },
    "codex",
    account.id,
  );
  assert.deepEqual(signIns, [["codex", account.id]]);
  await transport.routes(args);
  assert.equal(discoveries, 2);
});

test("a discovery that started before an invalidation does not refill the cache", async () => {
  let release,
    lookups = 0,
    models = ["old"];
  const antigravity = {
    routes: async () => {
      lookups++;
      const found = models.map((model) => ({
        id: `antigravity:${model}`,
        provider: "antigravity",
        model,
      }));
      if (lookups === 1)
        await new Promise((resolve) => {
          release = resolve;
        });
      return found;
    },
  };
  const transport = createTransport({ antigravity });
  const slow = transport.routes({ preferred: "antigravity:x" });
  await new Promise((resolve) => setImmediate(resolve));
  // The account changes while discovery is in flight.
  models = ["new"];
  transport.invalidateRoutes();
  release();
  assert.deepEqual(
    (await slow).map((r) => r.model),
    ["new"],
    "the stale result is discarded and discovery runs again",
  );
  assert.deepEqual(
    (await transport.routes({ preferred: "antigravity:x" })).map((r) => r.model),
    ["new"],
  );
  assert.equal(lookups, 2, "the fresh result is cached");
});

test("Providers lists the subscriptions' accounts, Google's among them, then the keyed routers", async () => {
  const { providerStatuses } = await import("@jai/engine/provider-status");
  const rows = await providerStatuses({
    transport: {
      subscriptionStatuses: async () => [
        { id: "codex", status: "connected" },
        { id: "antigravity", status: "connected", profileId: "terminal" },
      ],
    },
    keyedRouters: { statuses: async () => [{ id: "openrouter", status: "signed-out" }] },
  });
  assert.deepEqual(
    rows.map((row) => row.id),
    ["codex", "antigravity", "openrouter"],
  );
});

test("Automatic honours default models and picks the account with the most quota left", async () => {
  const { selectRoute } = await import("@jai/router-plugin/select");
  const { modelKey } = await import("@jai/providers/index");
  const account = (id, name, model = "opus", provider = "claude") => ({
    id,
    provider,
    model,
    account: name,
  });
  const routes = [
    account("work", "Work"),
    account("home", "Home"),
    account("spare", "Spare"),
    { id: "luna", provider: "codex", model: "gpt-6-luna", account: "ChatGPT" },
    { id: "astra", provider: "codex", model: "gpt-6-astra", account: "ChatGPT" },
  ];
  const quick = { messages: [{ role: "user", content: "hello" }] },
    hard = { messages: [{ role: "user", content: "Analyze this design" }] };
  // With no defaults the built-in ranking still decides the model.
  assert.equal(selectRoute({ routes, chat: quick }).route.id, "luna");
  assert.equal(selectRoute({ routes, chat: hard }).route.id, "astra");
  const defaults = { quick: "codex:gpt-6-luna", reasoning: "claude:opus" };
  assert.equal(modelKey(routes[0]), "claude:opus");
  assert.equal(selectRoute({ routes, chat: quick, defaults }).route.id, "luna");
  // Three accounts offer the default reasoning model: the least used one answers.
  const quota = {
    work: { usedPercent: 80 },
    home: { usedPercent: 15 },
    spare: { usedPercent: 40 },
  };
  const pick = selectRoute({ routes, chat: hard, defaults, quotaFor: (route) => quota[route.id] });
  assert.equal(pick.route.id, "home");
  assert.match(pick.reason, /default reasoning model/);
  assert.doesNotMatch(pick.reason, /Work|Home|Spare/);
  // Without reported quota the least recently used account answers, so load spreads.
  const usedAt = { work: { lastUsedAt: 30 }, home: { lastUsedAt: 20 }, spare: { lastUsedAt: 10 } };
  assert.equal(
    selectRoute({ routes, chat: hard, defaults, quotaFor: (route) => usedAt[route.id] }).route.id,
    "spare",
  );
  // An unavailable default falls back to the ranking, and a pin always wins.
  assert.equal(selectRoute({ routes: routes.slice(3), chat: hard, defaults }).route.id, "astra");
  assert.equal(selectRoute({ routes, chat: hard, defaults, preferred: "work" }).route.id, "work");
});

test("Automatic balances exact and advertised Fable 5.2 aliases across accounts", async () => {
  const { selectRoute } = await import("@jai/router-plugin/select");
  const exact = {
    id: "claude:a:A:claude-fable-5-2",
    provider: "claude",
    identity: "A",
    account: "A",
    model: "claude-fable-5-2",
    displayName: "Fable 5.2",
  };
  const alias = {
    id: "claude:b:B:fable",
    provider: "claude",
    identity: "B",
    account: "B",
    model: "fable",
    displayName: "Fable 5.2",
  };
  const duplicate = { ...alias, id: "claude:a:A:fable", identity: "A", account: "A" };
  const older = {
    ...alias,
    id: "claude:c:C:fable",
    identity: "C",
    account: "C",
    displayName: "Fable 5.1",
  };
  const unrelated = {
    id: "codex:x",
    provider: "codex",
    identity: "X",
    account: "X",
    model: "gpt-6-luna",
  };
  const quotaFor = (route) => ({ usedPercent: route.identity === "A" ? 95 : 0 });
  const defaults = { quick: "claude:claude-fable-5-2" };
  const pick = selectRoute({
    routes: [exact, alias, unrelated],
    savedRoutes: [duplicate, older],
    defaults,
    quotaFor,
  });
  assert.equal(pick.route.id, alias.id);
  assert.doesNotMatch(pick.reason, /account|quota|\b[AB]\b/i);
  assert.equal(
    selectRoute({ routes: [exact], savedRoutes: [duplicate], defaults, quotaFor }).route.id,
    exact.id,
  );
  assert.equal(
    selectRoute({ routes: [exact, alias], defaults: { quick: "claude:fable" }, quotaFor }).route.id,
    alias.id,
  );
  assert.equal(selectRoute({ routes: [exact, older], defaults, quotaFor }).route.id, exact.id);
  assert.equal(
    selectRoute({ routes: [exact, alias], preferred: exact.id, defaults, quotaFor }).route.id,
    exact.id,
  );
});
