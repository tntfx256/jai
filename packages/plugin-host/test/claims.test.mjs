import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ClaimRegistry, pickOnlyPolicy } from "../src/claims.ts";

const hash = (letter) => letter.repeat(64);
const original = { id: "vendor/model", principal: "lineage-1", sha256: hash("a") };
const second = { id: "another/model", principal: "lineage-2", sha256: hash("b") };
const picked = {
  selection: "picked",
  preferred: "sample:model",
  background: false,
  userTurn: true,
  incomingEmail: false,
  backgroundConsent: false,
  billingConsent: true,
  automaticKeyBilling: false,
};
const generic = pickOnlyPolicy("sample", "api-key");
const route = {
  id: "sample:account1:model",
  provider: "sample",
  model: "model",
  accountId: "account1",
  aliases: ["sample:legacy-account1:model"],
  free: false,
};
const advertised = { ...route, ...generic };
const deny = (fn) => assert.throws(fn, { code: "PERMISSION_DENIED" });
function approve(registry, binding = original, policy = generic, definition = route) {
  registry.approve(binding, { declaredProviders: [policy.provider], providers: [policy] });
  registry.registerAccount(binding, policy.provider, {
    id: definition.accountId,
    identity: `identity-${definition.accountId}`,
  });
  registry.approveRoute(binding, definition);
  registry.refresh(binding, [{ ...definition, ...policy }]);
}

test("claims persist, and different lineage or artifact cannot inherit an approval or an existing pin", () => {
  const dir = mkdtempSync(join(tmpdir(), "jai-plugin-claims-"));
  const file = join(dir, "claims.sqlite");
  let current = original;
  const live = (b) =>
    b.id === current.id && b.principal === current.principal && b.sha256 === current.sha256;
  try {
    const db = new DatabaseSync(file);
    const claims = new ClaimRegistry(db, live);
    approve(claims);
    assert.equal(claims.authorizeRoute(original, route.id, picked).identity, "identity-account1");
    db.close();
    const reopened = new DatabaseSync(file);
    const restarted = new ClaimRegistry(reopened, live);
    assert.equal(restarted.authorizeRoute(original, route.id, picked).policy.billing, "api-key");
    current = { ...original, sha256: hash("c") };
    deny(() => restarted.authorizeRoute(original, route.id, picked));
    deny(() => restarted.refresh(current, [advertised]));
    approve(restarted, current); // new artifact with explicit host review, same lineage
    assert.equal(restarted.authorizeRoute(current, route.id, picked).id, route.id);
    const old = current;
    current = { ...original, principal: "lineage-replacement", sha256: hash("d") };
    deny(() =>
      restarted.approve(current, { declaredProviders: [generic.provider], providers: [generic] }),
    );
    // The new install takes the ID over. The earlier one's account and addresses are gone, so the new one starts clean.
    const claimed = { declaredProviders: [generic.provider], providers: [generic] };
    const moved = [];
    restarted.approve(current, claimed, (...args) => moved.push(args));
    assert.deepEqual(moved, [[old.principal, [generic.provider]]]);
    approve(restarted, current);
    assert.equal(restarted.authorizeRoute(current, route.id, picked).id, route.id);
    restarted.approve(current, claimed, () => assert.fail("a second run moves nothing"));
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collisions, foreign accounts, route aliases and privilege widening fail without changing the last reviewed state", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const registry = new ClaimRegistry(db, () => true);
    approve(registry);
    deny(() => registry.approve(second, { declaredProviders: ["sample"], providers: [generic] }));
    const other = pickOnlyPolicy("other", "subscription");
    registry.approve(second, { declaredProviders: ["other"], providers: [other] });
    deny(() =>
      registry.registerAccount(second, "other", { id: route.accountId, identity: "same" }),
    );
    deny(() =>
      registry.approveRoute(second, {
        ...route,
        id: "other:account1:model",
        provider: "other",
        aliases: [],
      }),
    );
    for (const patched of [
      { billing: "subscription" },
      { explicitOnly: false },
      { sharesResults: true },
      { background: "consent" },
      { quotaScope: "route" },
      { failoverTier: "fast" },
      { managedSession: true },
      { userTurnOnly: true },
      { free: true },
      { aliases: ["sample:someone-else"] },
      { accountId: "other-account" },
      { provider: "other" },
      { model: "other-model" },
    ])
      deny(() => registry.refresh(original, [{ ...advertised, ...patched }]));
    assert.equal(registry.authorizeRoute(original, route.id, picked).policy.explicitOnly, true);
    assert.throws(() => registry.refresh(original, [advertised, advertised]), {
      code: "INVALID_ARGUMENT",
    });
    registry.registerAccount(original, "sample", { id: "account2", identity: "identity-account2" });
    deny(() =>
      registry.approveRoute(original, {
        ...route,
        id: "sample:account2:model",
        accountId: "account2",
        aliases: [route.id],
      }),
    );
    const otherAccount = {
      ...route,
      id: "sample:account2:model",
      accountId: "account2",
      aliases: [],
    };
    registry.approveRoute(original, otherAccount);
    registry.refresh(original, [advertised, { ...otherAccount, ...generic }]);
    assert.notEqual(
      registry.authorizeRoute(original, route.id, picked).quotaKey,
      registry.authorizeRoute(original, otherAccount.id, picked).quotaKey,
    );
    deny(() =>
      registry.authorizeRoute(original, otherAccount.id, { ...picked, preferred: route.id }),
    );
    registry.disconnectAccount(route.accountId);
    deny(() => registry.authorizeRoute(original, route.id, picked));
  } finally {
    db.close();
  }
});

test("host turn intent gates generic and reviewed providers, billing, failover, background and sharing", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const registry = new ClaimRegistry(db, () => true);
    approve(registry);
    for (const patch of [
      { billingConsent: false },
      { selection: "automatic", preferred: "automatic", automaticKeyBilling: true },
      { background: true, backgroundConsent: true },
      { preferred: "sample:another" },
      { selection: "failover", failoverTier: "fast" },
    ])
      deny(() => registry.authorizeRoute(original, route.id, { ...picked, ...patch }));
    const reviewed = {
      ...generic,
      explicitOnly: false,
      sharesResults: true,
      background: "consent",
      failoverTier: "frontier",
    };
    registry.approve(original, { declaredProviders: ["sample"], providers: [reviewed] });
    deny(() => registry.authorizeRoute(original, route.id, picked));
    registry.refresh(original, [{ ...route, ...reviewed }]);
    deny(() => registry.authorizeRoute(original, route.id, { ...picked, background: true }));
    deny(() =>
      registry.authorizeRoute(original, route.id, {
        ...picked,
        selection: "automatic",
        preferred: "automatic",
      }),
    );
    assert.equal(
      registry.authorizeRoute(original, route.id, {
        ...picked,
        selection: "automatic",
        preferred: "automatic",
        automaticKeyBilling: true,
        background: true,
        backgroundConsent: true,
      }).id,
      route.id,
    );
    deny(() =>
      registry.authorizeRoute(original, route.id, {
        ...picked,
        selection: "failover",
        failoverTier: "fast",
        automaticKeyBilling: true,
      }),
    );
    assert.equal(
      registry.authorizeRoute(original, route.id, {
        ...picked,
        selection: "failover",
        failoverTier: "frontier",
        automaticKeyBilling: true,
      }).id,
      route.id,
    );
    assert.equal(registry.canShareResults(original, route.id, original, route.id), true);
    registry.refresh(original, []);
    assert.equal(registry.canShareResults(original, route.id, original, route.id), false);
    const managed = { ...generic, managedSession: true, userTurnOnly: true };
    registry.approve(original, { declaredProviders: ["sample"], providers: [managed] });
    registry.refresh(original, [{ ...route, ...managed }]);
    deny(() => registry.authorizeRoute(original, route.id, { ...picked, userTurn: false }));
    assert.equal(registry.authorizeRoute(original, route.id, picked).policy.managedSession, true);
  } finally {
    db.close();
  }
});

test("only host-reviewed recognized free keyed routes bypass paid consent, and compaction keeps the live account", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const registry = new ClaimRegistry(db, () => true);
    const binding = { ...original, id: "jai/openrouter" };
    const policy = { ...pickOnlyPolicy("openrouter", "api-key"), automaticFreeKey: true };
    const model = "nvidia/nemotron-3.5-super-vl:free";
    const base = {
      id: "openrouter:account:model",
      provider: "openrouter",
      model: "paid/model",
      accountId: "key-account",
      aliases: [],
      free: false,
    };
    const free = { ...base, id: "openrouter:account:recognized", model, automaticFree: true };
    const arbitrary = {
      ...base,
      id: "openrouter:account:arbitrary",
      model: "arbitrary/model:free",
      free: true,
    };
    registry.approve(binding, { declaredProviders: ["openrouter"], providers: [policy] });
    registry.registerAccount(binding, "openrouter", { id: base.accountId, identity: "identity" });
    registry.registerAccount(binding, "openrouter", {
      id: "another-key",
      identity: "other-identity",
    });
    const foreign = { ...free, id: "openrouter:other:recognized", accountId: "another-key" };
    for (const item of [base, free, arbitrary, foreign]) registry.approveRoute(binding, item);
    assert.throws(() => registry.approveRoute(binding, { ...arbitrary, automaticFree: true }), {
      code: "INVALID_ARGUMENT",
    });
    registry.refresh(
      binding,
      [base, free, arbitrary, foreign].map((item) => ({ ...item, ...policy })),
    );
    const automatic = {
      ...picked,
      selection: "automatic",
      preferred: "automatic",
      billingConsent: false,
    };
    assert.equal(registry.authorizeRoute(binding, free.id, automatic).id, free.id);
    assert.equal(
      new ClaimRegistry(db, () => true).authorizeRoute(binding, free.id, automatic).id,
      free.id,
    );
    for (const item of [base, arbitrary])
      deny(() => registry.authorizeRoute(binding, item.id, automatic));
    deny(() =>
      registry.authorizeRoute(binding, free.id, {
        ...automatic,
        background: true,
        userTurn: false,
        backgroundConsent: true,
      }),
    );
    const explicit = { ...picked, preferred: `openrouter:${base.model}` };
    deny(() => registry.authorizeRoute(binding, base.id, { ...explicit, billingConsent: false }));
    assert.equal(registry.authorizeRoute(binding, base.id, explicit).id, base.id);
    const adjusted = registry.compactionIntent(
      binding,
      base.id,
      free.id,
      `openrouter:${model}`,
      explicit,
    );
    assert.equal(adjusted.preferred, free.id);
    deny(() =>
      registry.compactionIntent(binding, base.id, foreign.id, `openrouter:${model}`, explicit),
    );
    deny(() => registry.compactionIntent(binding, base.id, free.id, null, explicit));
    deny(() =>
      registry.compactionIntent(binding, free.id, base.id, `openrouter:${base.model}`, automatic),
    );
    registry.refresh(binding, [{ ...base, ...policy }]);
    deny(() =>
      registry.compactionIntent(binding, base.id, free.id, `openrouter:${model}`, explicit),
    );
  } finally {
    db.close();
  }
});

test("a claim move that fails, or a new install the host refuses, leaves the earlier claims and the other data whole", () => {
  const db = new DatabaseSync(":memory:");
  try {
    let current = original;
    const registry = new ClaimRegistry(db, (binding) => binding.principal === current.principal);
    approve(registry);
    current = second;
    const other = pickOnlyPolicy("other", "api-key");
    registry.approve(second, { declaredProviders: ["other"], providers: [other] });
    db.exec("CREATE TABLE picks(value TEXT); INSERT INTO picks VALUES ('sample:model')");
    const snapshot = () =>
      [
        "plugin_claims",
        "plugin_claim_policies",
        "plugin_claim_accounts",
        "plugin_claim_routes",
        "picks",
      ].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
    const before = snapshot();
    current = { ...original, principal: "lineage-next", sha256: hash("e") };
    const marked = () => db.exec("UPDATE picks SET value='pick-again'");
    assert.throws(
      () =>
        registry.approve(current, { declaredProviders: ["sample"], providers: [generic] }, () => {
          marked();
          throw new Error("stopped here");
        }),
      /stopped here/,
    );
    assert.deepEqual(snapshot(), before);
    // The new install asks for a name another plugin holds: nothing of the earlier one is given up.
    deny(() =>
      registry.approve(current, { declaredProviders: ["other"], providers: [other] }, marked),
    );
    assert.deepEqual(snapshot(), before);
    deny(() =>
      registry.approve(original, { declaredProviders: ["sample"], providers: [generic] }, marked),
    );
  } finally {
    db.close();
  }
});
