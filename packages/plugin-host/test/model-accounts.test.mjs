import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ClaimRegistry, pickOnlyPolicy } from "../src/claims.ts";
import { modelAccount, modelRoutes } from "../src/model-accounts.ts";

const binding = (id, principal = `lineage-of-${id}`) => ({ id, principal, sha256: "a".repeat(64) });
const manifest = (id, fields = {}) => ({
  id,
  label: "Fixture",
  kinds: ["provider"],
  model: { pays: "key" },
  routes: [],
  accountPrefix: null,
  settings: [],
  ...fields,
});
const keyed = { settings: [{ id: "api-key", type: "secret", needed: true }] };
const signing = { signIn: { title: "Sign in" } };
const nothing = {
  accounts: async () => assert.fail("no accounts to list"),
  key: async () => assert.fail("no key to read"),
};
const listed = (...accounts) => ({
  ...nothing,
  accounts: async () => accounts.map(([id, inUse]) => ({ id, label: "Person", inUse })),
});
const saved = (key) => ({ ...nothing, key: async () => key });

test("the account is the one in use, the saved key, or the one entry of a plugin that needs neither", async () => {
  const plugin = binding("vendor/one");
  const signed = await modelAccount(
    plugin,
    manifest(plugin.id, signing),
    listed(["someone@example.com", false], ["me@example.com", true]),
  );
  assert.equal(signed.pluginAccount, "me@example.com");
  assert.match(signed.identity, /^[a-f0-9]{64}$/);
  // JAI saves the hash, never the plugin's own name for the account.
  assert.equal(signed.id, `vendor/one:${signed.identity}`);
  // With a sign-in, a key beside it is only a setting.
  assert.deepEqual(
    await modelAccount(
      plugin,
      manifest(plugin.id, { ...signing, ...keyed }),
      listed(["me@example.com", true]),
    ),
    signed,
  );

  const key = await modelAccount(plugin, manifest(plugin.id, keyed), saved("synthetic-key"));
  assert.equal(JSON.stringify(key).includes("synthetic-key"), false);
  assert.notEqual(key.identity, signed.identity);
  const other = await modelAccount(plugin, manifest(plugin.id, keyed), saved("other-key"));
  assert.notEqual(other.identity, key.identity);

  // A key that is not needed is only a setting.
  const open = await modelAccount(
    plugin,
    manifest(plugin.id, { settings: [{ id: "api-key", type: "secret" }] }),
    nothing,
  );
  assert.deepEqual(await modelAccount(plugin, manifest(plugin.id), nothing), open);

  // The same account after an update is the same; another install is not.
  assert.deepEqual(
    await modelAccount(
      { ...plugin, sha256: "b".repeat(64) },
      manifest(plugin.id, keyed),
      saved("synthetic-key"),
    ),
    key,
  );
  const reinstalled = await modelAccount(
    binding(plugin.id, "lineage-next"),
    manifest(plugin.id, keyed),
    saved("synthetic-key"),
  );
  assert.notEqual(reinstalled.identity, key.identity);
});

test("no account in use means no account; two in use, two needed keys and another plugin's manifest are refused", async () => {
  const plugin = binding("vendor/one");
  assert.equal(
    await modelAccount(plugin, manifest(plugin.id, signing), listed(["a", false])),
    undefined,
  );
  assert.equal(await modelAccount(plugin, manifest(plugin.id, keyed), saved(null)), undefined);
  await assert.rejects(
    modelAccount(plugin, manifest(plugin.id, signing), listed(["a", true], ["b", true])),
    { code: "INVALID_ARGUMENT" },
  );
  await assert.rejects(
    modelAccount(
      plugin,
      manifest(plugin.id, {
        settings: [...keyed.settings, { id: "second", type: "secret", needed: true }],
      }),
      nothing,
    ),
    { code: "INVALID_ARGUMENT" },
  );
  await assert.rejects(modelAccount(plugin, manifest("vendor/two"), nothing), {
    code: "PERMISSION_DENIED",
  });
  await assert.rejects(
    modelAccount(plugin, manifest(plugin.id, { model: undefined, routes: ["codex"] }), nothing),
    { code: "PERMISSION_DENIED" },
  );
});

test("JAI writes the source name, account and address, whatever the plugin sends", async () => {
  const plugin = binding("vendor.io/model-2");
  const declared = manifest(plugin.id, keyed);
  const account = await modelAccount(plugin, declared, saved("synthetic-key"));
  const [route, plan] = modelRoutes(declared, account, [
    {
      model: "large/v2:free",
      displayName: "Large",
      contextWindow: 1000,
      pickerVisible: true,
      id: "codex:plan:someone",
      provider: "codex",
      identity: "theirs",
      profileId: "theirs",
      providerLabel: "ChatGPT",
      billing: undefined,
      free: true,
      managedSession: true,
      chatPickOnly: false,
      wireModel: "another",
      legacyEfforts: { "codex:large": "low" },
    },
    { model: "small" },
  ]);
  assert.deepEqual(route, {
    id: `vendor.io/model-2:${account.identity}:large/v2:free`,
    provider: "vendor.io/model-2",
    model: "large/v2:free",
    identity: account.identity,
    profileId: account.id,
    providerLabel: "Fixture",
    billing: "key",
    displayName: "Large",
    contextWindow: 1000,
    pickerVisible: true,
  });
  // The plugin's order holds, the first one first.
  assert.equal(plan.model, "small");
  for (const pays of ["plan", "free"])
    assert.equal(
      modelRoutes({ ...declared, model: { pays } }, account, [{ model: "small" }])[0].billing,
      undefined,
    );
  for (const models of [[{ model: "a b" }], [{ model: "" }], [{ model: "x" }, { model: "x" }]])
    assert.throws(() => modelRoutes(declared, account, models), { code: "INVALID_ARGUMENT" });
});

test("two plugins with the same key, model IDs and account ID stay apart", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const claims = new ClaimRegistry(db, () => true);
    const seen = [];
    for (const id of ["vendor/one", "vendor.two/one"])
      for (const [fields, sources] of [
        [keyed, saved("synthetic-key")],
        [signing, listed(["same-account", true])],
      ]) {
        const plugin = binding(id);
        const declared = manifest(id, fields);
        const account = await modelAccount(plugin, declared, sources);
        const [route] = modelRoutes(declared, account, [{ model: "shared" }]);
        const policy = pickOnlyPolicy(route.provider, "api-key");
        claims.approve(plugin, { declaredProviders: [route.provider], providers: [policy] });
        claims.registerAccount(plugin, route.provider, account);
        const approved = {
          id: route.id,
          provider: route.provider,
          model: route.model,
          accountId: account.id,
          aliases: [],
          free: false,
        };
        claims.approveRoute(plugin, approved);
        claims.refresh(plugin, [{ ...policy, ...approved }]);
        seen.push({ plugin, route });
      }
    assert.equal(new Set(seen.map(({ route }) => route.id)).size, 4);
    assert.equal(new Set(seen.map(({ route }) => route.identity)).size, 4);
    // Neither plugin can be asked for the other's address.
    assert.throws(
      () =>
        claims.authorizeRoute(seen[0].plugin, seen[2].route.id, {
          selection: "picked",
          preferred: seen[2].route.id,
          background: false,
          userTurn: true,
          incomingEmail: false,
          backgroundConsent: false,
          billingConsent: true,
          automaticKeyBilling: false,
        }),
      { code: "PERMISSION_DENIED" },
    );
  } finally {
    db.close();
  }
});
