import test from "node:test";
import assert from "node:assert/strict";
import { createTransport } from "../src/index.ts";

const none = {
  routes: async () => [],
  run: async () => {
    throw new Error("unused");
  },
};
const route = (id, extra = {}) => ({
  id,
  provider: "local",
  model: id.split(":").at(-1),
  identity: "me",
  ...extra,
});

test("a provider is added as one registry entry: its routes are discovered, its turns run, and unknown providers are refused", async () => {
  const seen = [];
  const entry = {
    ids: ["local"],
    routes: async (options) => {
      seen.push(options);
      return [route("local:a"), route("local:b")];
    },
    run: async (request) => `ran ${request.route.model}`,
  };
  const transport = createTransport({ antigravity: none, providers: [entry] });
  assert.deepEqual(
    (await transport.routes()).map((r) => r.id),
    ["local:a", "local:b"],
  );
  assert.equal(
    await transport.run({ route: route("local:a"), messages: [{ role: "user", content: "hi" }] }),
    "ran a",
  );
  // A pinned selection asks only the provider it names, and tells it so.
  await transport.routes({ preferred: "local:a" });
  assert.equal(seen.at(-1).pinned, "local");
  assert.equal(typeof seen.at(-1).matchesPin, "function");
  await assert.rejects(
    transport.run({ route: { id: "x", provider: "nowhere", model: "m" }, messages: [] }),
    /Unknown route/,
  );
});

test("an entry states its own quota scope, key billing and discovery deadline", async () => {
  const quota = () => Object.assign(new Error("limit"), { code: "QUOTA_EXHAUSTED" });
  // Per account (the default): a limit on one model takes the account's other models out too.
  const account = createTransport({
    antigravity: none,
    providers: [
      {
        ids: ["local"],
        routes: async () => [route("local:a"), route("local:b")],
        run: async () => {
          throw quota();
        },
      },
    ],
  });
  await assert.rejects(account.run({ route: route("local:a"), messages: [] }), {
    code: "QUOTA_EXHAUSTED",
  });
  assert.deepEqual(await account.routes({ refresh: true }), []);
  // Per route: only that model cools down, and a limit without a scope is the model's.
  const perRoute = createTransport({
    antigravity: none,
    providers: [
      {
        ids: ["local"],
        quotaScope: "route",
        routes: async () => [route("local:a"), route("local:b")],
        run: async () => {
          throw quota();
        },
      },
    ],
  });
  await assert.rejects(perRoute.run({ route: route("local:a"), messages: [] }), {
    code: "QUOTA_EXHAUSTED",
    scope: "a",
  });
  assert.deepEqual(
    (await perRoute.routes({ refresh: true })).map((r) => r.id),
    ["local:b"],
  );
  // A keyed entry is left out when keys are excluded; a slow entry with a deadline does not hold up the others.
  const mixed = createTransport({
    antigravity: none,
    providers: [
      {
        ids: ["paid"],
        keyed: true,
        routes: async () => [
          { id: "paid:x", provider: "paid", model: "x", identity: "k", billing: "key" },
        ],
        run: none.run,
      },
      {
        ids: ["slow"],
        discoveryTimeoutMs: 20,
        routes: () =>
          new Promise((resolve) =>
            setTimeout(
              () => resolve([{ id: "slow:y", provider: "slow", model: "y", identity: "s" }]),
              300,
            ),
          ),
        run: none.run,
      },
      { ids: ["local"], routes: async () => [route("local:a")], run: none.run },
    ],
  });
  assert.deepEqual(
    (await mixed.routes({ includeKeys: false })).map((r) => r.id),
    ["local:a"],
  );
  assert.deepEqual(
    (await mixed.routes({ includeKeys: true, refresh: true })).map((r) => r.id),
    ["paid:x", "local:a"],
  );
  // A pin waits for its provider past the deadline.
  assert.deepEqual(
    (await mixed.routes({ preferred: "slow:y" })).map((r) => r.id),
    ["slow:y"],
  );
});

test("a provider that throws before it returns a promise offers nothing, and the others still answer", async () => {
  const transport = createTransport({
    antigravity: none,
    providers: [
      {
        ids: ["broken"],
        routes: () => {
          throw new Error("not configured");
        },
        run: none.run,
      },
      {
        ids: ["rejecting"],
        routes: async () => {
          throw new Error("offline");
        },
        run: none.run,
      },
      { ids: ["local"], routes: async () => [route("local:a")], run: none.run },
    ],
  });
  assert.deepEqual(
    (await transport.routes()).map((r) => r.id),
    ["local:a"],
  );
  assert.deepEqual(await transport.routes({ preferred: "broken:x" }), []);
});
