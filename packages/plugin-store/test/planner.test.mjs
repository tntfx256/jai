import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildPlugin, inspectPlugin } from "../src/archive.ts";
import { InstalledLedger, referencedVersions } from "../src/ledger.ts";
import { InstallerLifecycle } from "../src/lifecycle.ts";
import { ManagedFiles } from "../src/managed-files.ts";
import {
  approvalDigest,
  prepareInstallation,
  prepareManualSetting,
  prepareDataDeletion,
  preparePackRemoval,
  prepareRemoval,
  prepareRollback,
  prepareSuccessfulTurn,
  prepareDesiredState,
  prepareRevocationReconciliation,
} from "../src/planner.ts";
import { signPublisherArtifact, signPublisherContinuity } from "../src/publisher.ts";
import { digest } from "../src/json.ts";
import { initializeTrust, keyId, signDocument } from "../src/trust.ts";
import { HostFixture } from "./lifecycle-fixture.mjs";
import { fixture, fixtureFiles, json, namespace, options } from "./fixtures.mjs";

function format(version, kind = "context") {
  const raw = fixture();
  raw.name = kind;
  raw.version = version;
  Object.assign(raw.extensions[namespace], {
    id: "example/" + kind,
    version,
    kinds: [kind],
    choices: [{ kind, tag: "example@1" }],
  });
  return fixtureFiles(raw);
}

async function environment() {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-planner-test-")));
  const root = generateKeyPairSync("ed25519");
  const ledger = new InstalledLedger(profile, initializeTrust(root.publicKey));
  const host = new HostFixture(profile);
  const lifecycle = new InstallerLifecycle(ledger, host, options, async () => {});
  await lifecycle.initialize();
  async function context() {
    return {
      installed: ledger.read(),
      trust: ledger.trust(),
      settings: await host.settings(),
      root: root.publicKey,
      now: Date.now(),
      admission: options,
    };
  }
  async function execute(plan) {
    await lifecycle.execute(plan, approvalDigest(plan));
  }
  async function close() {
    const managed = new ManagedFiles(profile);
    for (const { lineage, version } of referencedVersions(ledger.read()).values())
      await managed.removeVersion(lineage, version.sha256);
    host.close();
    ledger.close();
    await rm(profile, { recursive: true, force: true });
  }
  return { profile, root, ledger, host, lifecycle, context, execute, close };
}

test("local lineage replacement, consent digest, successful-turn prune and rollback", async () => {
  const env = await environment();
  try {
    const initial = await buildPlugin(format("1.0.0"), options);
    const plan = await prepareInstallation(await env.context(), [
      { source: "local-copy", bytes: initial },
    ]);
    await assert.rejects(env.lifecycle.execute(plan, "wrong"), /consent/);
    await env.execute(plan);
    const old = env.ledger.read().lineages[0];
    const newer = await buildPlugin(format("2.0.0"), options);
    await assert.rejects(
      prepareInstallation(await env.context(), [{ source: "local-copy", bytes: newer }]),
      /replacement/,
    );
    const update = await prepareInstallation(await env.context(), [
      { source: "local-copy", bytes: newer, reuseLineage: old.lineage },
    ]);
    await env.execute(update);
    assert.equal(env.ledger.read().lineages[0].previous.sha256, old.current.sha256);
    const rollback = prepareRollback(await env.context());
    await env.execute(rollback);
    assert.equal(env.ledger.read().lineages[0].current.sha256, old.current.sha256);
    await env.execute(
      await prepareInstallation(await env.context(), [
        { source: "local-copy", bytes: newer, reuseLineage: old.lineage },
      ]),
    );
    const current = env.ledger.read().lineages[0].current;
    await assert.rejects(async () =>
      prepareSuccessfulTurn(await env.context(), old.lineage, old.current.sha256),
    );
    await env.execute(prepareSuccessfulTurn(await env.context(), old.lineage, current.sha256));
    assert.equal(env.ledger.read().lineages[0].previous, null);
    assert.equal(
      await new ManagedFiles(env.profile).hasVersion(old.lineage, old.current.sha256),
      false,
    );
    const replacement = await prepareInstallation(
      await env.context(),
      [{ source: "local-copy", bytes: initial }],
      undefined,
      new Set([old.lineage]),
    );
    await env.execute(replacement);
    const state = env.ledger.read();
    assert.equal(state.lineages.find((item) => item.lineage === old.lineage).current, null);
    assert.notEqual(state.lineages.find((item) => item.current).lineage, old.lineage);
    await env.execute(
      prepareRemoval(await env.context(), state.lineages.find((item) => item.current).lineage),
    );
    assert.equal(env.ledger.read().lineages.filter((item) => item.current).length, 0);
  } finally {
    await env.close();
  }
});

test("personal pack pins independently signed members and preserves direct ownership and manual edits", async () => {
  const env = await environment();
  try {
    const delegate = generateKeyPairSync("ed25519");
    const publisher = generateKeyPairSync("ed25519");
    const now = Date.now();
    const dates = {
      issuedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 60000).toISOString(),
    };
    const identity = {
      publisherId: "example",
      lineageId: "example",
      policy: "ed25519",
      keyId: keyId(publisher.publicKey),
      publicKey: publisher.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    };
    const signedPlugins = [];
    for (const kind of ["context", "memory"]) {
      const bytes = await buildPlugin(format("1.0.0", kind), options);
      const info = await inspectPlugin(bytes, options);
      const entry = {
        kind: "plugin",
        id: info.manifest.id,
        version: info.manifest.version,
        sha256: info.sha256,
        manifestSha256: info.manifestSha256,
        size: bytes.length,
        identity,
        publisher: "Example",
        proof: { policy: "ed25519", sha256: "0".repeat(64) },
      };
      const publisherProof = signPublisherArtifact(entry, publisher.privateKey);
      entry.proof.sha256 = digest(publisherProof);
      signedPlugins.push({ entry, bytes, publisherProof });
    }
    const root = keyId(env.root.publicKey);
    const delegation = signDocument(
      "delegation",
      json({
        format: 1,
        root,
        epoch: 1,
        key: delegate.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
        keyId: keyId(delegate.publicKey),
        scope: ["index", "revocations"],
        revokedKeyIds: [],
        ...dates,
      }),
      env.root.privateKey,
    );
    const revocations = signDocument(
      "revocations",
      json({ format: 1, root, epoch: 1, sequence: 1, decisions: [], ...dates }),
      delegate.privateKey,
    );
    const index = signDocument(
      "index",
      json({
        format: 1,
        root,
        epoch: 1,
        sequence: 1,
        revocations: { epoch: 1, sequence: 1, sha256: digest(revocations.bytes) },
        entries: signedPlugins.map((item) => item.entry),
        ...dates,
      }),
      delegate.privateKey,
    );
    env.ledger.acceptDelegation(env.root.publicKey, delegation, now);
    env.ledger.acceptRevocations(env.root.publicKey, delegation, revocations, now);
    env.ledger.acceptIndex(env.root.publicKey, delegation, index, now);
    const inputs = signedPlugins.map((item) => ({
      source: "marketplace",
      bytes: item.bytes,
      id: item.entry.id,
      version: item.entry.version,
      proof: { delegation, revocations, index, publisherProof: item.publisherProof },
    }));
    const members = signedPlugins.map(({ entry }) => ({
      id: entry.id,
      version: entry.version,
      sha256: entry.sha256,
      identity,
    }));
    const pack = {
      format: 1,
      source: "personal",
      id: "example/setup",
      version: "1.0.0",
      label: "Setup",
      line: "Two plugins",
      members,
      choices: [{ kind: "context", member: "example/context", tag: "example@1" }],
      settings: [{ member: "example/context", setting: "enabled", value: true }],
    };
    const plan = await prepareInstallation(await env.context(), inputs, { bytes: json(pack) });
    await env.execute(plan);
    const key = env.ledger.read().packs[0].key;
    const context = env.ledger.read().lineages.find((item) => item.id === "example/context");
    assert.deepEqual(context.owners, [key]);
    await env.execute(await prepareInstallation(await env.context(), [inputs[0]]));
    const setting = "plugin:" + context.lineage + ":enabled";
    const before = await env.host.settings();
    env.host.settingsWrite({
      revision: String(Number(before.revision) + 1),
      values: { ...before.values, [setting]: false },
    });
    await env.execute(preparePackRemoval(await env.context(), key));
    const state = env.ledger.read();
    assert.deepEqual(state.lineages.find((item) => item.lineage === context.lineage).owners, [
      "user",
    ]);
    assert.equal(state.lineages.find((item) => item.id === "example/memory").current, null);
    assert.equal((await env.host.settings()).values[setting], false);
  } finally {
    await env.close();
  }
});

test("linked plugin executes a checked managed snapshot and detects source edits before activation", async () => {
  const { mkdir, writeFile, readFile } = await import("node:fs/promises");
  const { prepareLocalFolder } = await import("../src/planner.ts");
  const env = await environment();
  const source = await realpath(await mkdtemp(join(tmpdir(), "jai-link-source-")));
  try {
    for (const [path, bytes] of fixtureFiles()) {
      const file = join(source, path);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, bytes);
    }
    const linked = await prepareLocalFolder(source, true, options);
    await env.execute(await prepareInstallation(await env.context(), [linked]));
    const lineage = env.ledger.read().lineages[0];
    const activation = await env.lifecycle.verifyForActivation(lineage.lineage);
    assert.notEqual(activation.path, source);
    const changed = "export function activate() { return 42; }";
    const code = join(source, namespace, "entry.mjs");
    await writeFile(code, changed);
    await assert.rejects(
      env.lifecycle.verifyForActivation(lineage.lineage),
      /new approval required/,
    );
    await env.execute(prepareRemoval(await env.context(), lineage.lineage));
    assert.equal(await readFile(code, "utf8"), changed);
  } finally {
    await env.close();
    await rm(source, { recursive: true, force: true });
  }
});

/** Independent signed Marketplace plugins and pack versions using one fixture publisher. */
async function signedCatalog(env) {
  const delegate = generateKeyPairSync("ed25519");
  let publisher = generateKeyPairSync("ed25519");
  let priorPublisher;
  const now = Date.now(),
    dates = {
      issuedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 600_000).toISOString(),
    };
  let identity = {
    publisherId: "example",
    lineageId: "example",
    policy: "ed25519",
    keyId: keyId(publisher.publicKey),
    publicKey: publisher.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const root = keyId(env.root.publicKey);
  const delegation = signDocument(
    "delegation",
    json({
      format: 1,
      root,
      epoch: 1,
      key: delegate.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      keyId: keyId(delegate.publicKey),
      scope: ["index", "revocations"],
      revokedKeyIds: [],
      ...dates,
    }),
    env.root.privateKey,
  );
  const artifacts = [];
  let sequence = 0;
  function artifact(kind, id, version, bytes, manifestSha256) {
    const entry = {
      kind,
      id,
      version,
      sha256: digest(bytes),
      manifestSha256,
      size: bytes.length,
      identity,
      publisher: "Example",
      proof: { policy: "ed25519", sha256: "0".repeat(64) },
    };
    const publisherProof = signPublisherArtifact(entry, publisher.privateKey);
    entry.proof.sha256 = digest(publisherProof);
    let continuity;
    if (priorPublisher) {
      continuity = signPublisherContinuity(
        priorPublisher.identity,
        entry,
        priorPublisher.keys.privateKey,
        publisher.privateKey,
      );
      entry.proof.continuitySha256 = digest(continuity);
      priorPublisher = undefined;
    }
    const value = { entry, bytes, publisherProof, continuity };
    artifacts.push(value);
    return value;
  }
  async function plugin(ver, kind = "context", change) {
    let files = format(ver, kind);
    if (change) {
      const raw = JSON.parse(files.get("plugin.json"));
      change(raw.extensions[namespace]);
      raw.name = raw.extensions[namespace].id.split("/").at(-1);
      files.set("plugin.json", json(raw));
    }
    const bytes = await buildPlugin(files, options),
      info = await inspectPlugin(bytes, options);
    return artifact("plugin", info.manifest.id, ver, bytes, info.manifestSha256);
  }
  function pack(ver, plugins, overrides = {}) {
    const bytes = json({
      format: 1,
      source: "marketplace",
      id: "example/setup",
      version: ver,
      label: "Setup",
      line: "Signed pack",
      members: plugins.map(({ entry: { id, version, sha256, identity } }) => ({
        id,
        version,
        sha256,
        identity,
      })),
      choices: [{ kind: "context", member: "example/context", tag: "example@1" }],
      settings: [],
      ...overrides,
    });
    return artifact("pack", overrides.id ?? "example/setup", ver, bytes, digest(bytes));
  }
  function publish(decisions = []) {
    sequence++;
    const revocations = signDocument(
      "revocations",
      json({ format: 1, root, epoch: 1, sequence, decisions, ...dates }),
      delegate.privateKey,
    );
    const index = signDocument(
      "index",
      json({
        format: 1,
        root,
        epoch: 1,
        sequence,
        revocations: { epoch: 1, sequence, sha256: digest(revocations.bytes) },
        entries: artifacts.map((a) => a.entry),
        ...dates,
      }),
      delegate.privateKey,
    );
    env.ledger.acceptDelegation(env.root.publicKey, delegation, now);
    env.ledger.acceptRevocations(env.root.publicKey, delegation, revocations, now);
    env.ledger.acceptIndex(env.root.publicKey, delegation, index, now);
    return (a) => ({
      source: "marketplace",
      id: a.entry.id,
      version: a.entry.version,
      bytes: a.bytes,
      proof: { delegation, revocations, index, publisherProof: a.publisherProof },
      continuity: a.continuity,
    });
  }
  function rotate() {
    priorPublisher = { identity, keys: publisher };
    publisher = generateKeyPairSync("ed25519");
    identity = {
      ...identity,
      keyId: keyId(publisher.publicKey),
      publicKey: publisher.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    };
  }
  return { plugin, pack, publish, rotate };
}

test("same hash restore needs explicit reinstall; pack reinstall preserves manually disabled or unapproved members", async () => {
  const env = await environment();
  try {
    const cat = await signedCatalog(env),
      contextPlugin = await cat.plugin("1.0.0"),
      memoryPlugin = await cat.plugin("1.0.0", "memory"),
      pack = cat.pack("1.0.0", [contextPlugin, memoryPlugin]);
    let input = cat.publish();
    await env.execute(
      await prepareInstallation(
        await env.context(),
        [input(contextPlugin), input(memoryPlugin)],
        input(pack),
      ),
    );
    const ctx = env.ledger.read().lineages.find((l) => l.id === "example/context"),
      mem = env.ledger.read().lineages.find((l) => l.id === "example/memory");
    await env.execute(prepareDesiredState(await env.context(), mem.lineage, "off"));
    await env.execute(
      await prepareInstallation(
        await env.context(),
        [input(contextPlugin), input(memoryPlugin)],
        input(pack),
      ),
    );
    assert.equal(env.ledger.read().lineages.find((l) => l.lineage === mem.lineage).desired, "off");
    assert.equal(env.ledger.read().packs[0].status, "changed");
    const target = {
      kind: "version",
      id: ctx.id,
      version: ctx.current.version,
      sha256: ctx.current.sha256,
    };
    cat.publish([{ target, action: "revoke", reason: "Revoked" }]);
    await env.execute(prepareRevocationReconciliation(await env.context()));
    input = cat.publish([{ target, action: "restore", reason: "Restored" }]);
    await env.execute(prepareRevocationReconciliation(await env.context()));
    const restored = env.ledger.read().lineages.find((l) => l.lineage === ctx.lineage);
    assert.equal(restored.approvalHash, null);
    await assert.rejects(env.lifecycle.verifyForActivation(ctx.lineage), /not authorized/);
    await env.execute(
      await prepareInstallation(
        await env.context(),
        [input(contextPlugin), input(memoryPlugin)],
        input(pack),
      ),
    );
    assert.equal(
      env.ledger.read().lineages.find((l) => l.lineage === ctx.lineage).approvalHash,
      null,
    );
    assert.equal(env.ledger.read().packs[0].status, "changed");
    await env.execute(await prepareInstallation(await env.context(), [input(contextPlugin)]));
    assert.equal((await env.lifecycle.verifyForActivation(ctx.lineage)).sha256, ctx.current.sha256);
    assert.equal(env.ledger.read().lineages.find((l) => l.lineage === mem.lineage).desired, "off");
  } finally {
    await env.close();
  }
});

test("signed membership-changing update retains removed versions for rollback and prunes on successful turn", async () => {
  const env = await environment();
  try {
    const cat = await signedCatalog(env),
      a = await cat.plugin("1.0.0"),
      b = await cat.plugin("1.0.0", "memory"),
      a2 = await cat.plugin("2.0.0"),
      p = cat.pack("1.0.0", [a, b]),
      p2 = cat.pack("2.0.0", [a2]),
      input = cat.publish();
    await env.execute(
      await prepareInstallation(await env.context(), [input(a), input(b)], input(p)),
    );
    const oldA = env.ledger.read().lineages.find((l) => l.id === "example/context"),
      oldB = env.ledger.read().lineages.find((l) => l.id === "example/memory"),
      files = new ManagedFiles(env.profile);
    const installUpdate = async () =>
      env.execute(await prepareInstallation(await env.context(), [input(a2)], input(p2)));
    await installUpdate();
    assert.equal(env.ledger.read().lineages.find((l) => l.lineage === oldB.lineage).current, null);
    assert.equal(await files.hasVersion(oldB.lineage, oldB.current.sha256), true);
    // Verify every rollback reference before changing Core settings or the installed ledger.
    const { rename, chmod } = await import("node:fs/promises");
    const removed = files.version(oldB.lineage, oldB.current.sha256),
      held = join(env.profile, "held-version");
    const beforeSettings = await env.host.settings(),
      beforeRevision = env.ledger.read().revision;
    await chmod(removed, 0o700);
    await rename(removed, held);
    try {
      await assert.rejects(env.execute(prepareRollback(await env.context())), /ENOENT/);
      assert.deepEqual(await env.host.settings(), beforeSettings);
      assert.equal(env.ledger.read().revision, beforeRevision);
      assert.equal(env.ledger.journal(), null);
    } finally {
      await rename(held, removed);
      await chmod(removed, 0o555);
    }
    await env.execute(prepareRollback(await env.context()));
    assert.equal(
      (await env.lifecycle.verifyForActivation(oldB.lineage)).sha256,
      oldB.current.sha256,
    );
    assert.equal(await files.hasVersion(oldA.lineage, a2.entry.sha256), false);
    await installUpdate();
    await env.execute(prepareSuccessfulTurn(await env.context(), oldA.lineage, a2.entry.sha256));
    assert.equal(await files.hasVersion(oldB.lineage, oldB.current.sha256), false);
    assert.equal(await files.hasVersion(oldA.lineage, oldA.current.sha256), false);
    assert.equal(await files.hasVersion(oldA.lineage, a2.entry.sha256), true);
    assert.equal(env.ledger.read().rollback, undefined);
  } finally {
    await env.close();
  }
});

test("membership-changing rollback keeps the newer pack membership after Off or Off then On", async () => {
  for (const reenable of [false, true]) {
    const env = await environment();
    try {
      const cat = await signedCatalog(env);
      const context = await cat.plugin("1.0.0"),
        memory = await cat.plugin("1.0.0", "memory"),
        context2 = await cat.plugin("2.0.0"),
        router = await cat.plugin("1.0.0", "router");
      const first = cat.pack("1.0.0", [context, memory]),
        second = cat.pack("2.0.0", [context2, router]),
        input = cat.publish();
      await env.execute(
        await prepareInstallation(
          await env.context(),
          [input(context), input(memory)],
          input(first),
        ),
      );
      const oldMemory = env.ledger
        .read()
        .lineages.find((lineage) => lineage.id === memory.entry.id);
      await env.execute(
        await prepareInstallation(
          await env.context(),
          [input(context2), input(router)],
          input(second),
        ),
      );
      const newRouter = env.ledger
        .read()
        .lineages.find((lineage) => lineage.id === router.entry.id);
      await env.execute(prepareDesiredState(await env.context(), newRouter.lineage, "off"));
      if (reenable)
        await env.execute(prepareDesiredState(await env.context(), newRouter.lineage, "on"));
      await env.execute(prepareRollback(await env.context()));
      const result = env.ledger.read();
      assert.equal(result.packs[0].pack.version, "2.0.0");
      assert.equal(result.packs[0].status, "changed");
      assert.equal(
        result.lineages.find((lineage) => lineage.lineage === oldMemory.lineage).current,
        null,
      );
      assert.equal(
        result.lineages.find((lineage) => lineage.lineage === newRouter.lineage).current.sha256,
        router.entry.sha256,
      );
      assert.equal(
        result.lineages.find((lineage) => lineage.lineage === newRouter.lineage).desired,
        reenable ? "on" : "off",
      );
      assert.equal(
        result.lineages.find((lineage) => lineage.id === context.entry.id).current.sha256,
        context.entry.sha256,
      );
      assert.equal(result.rollback, undefined);
      assert.equal(
        await new ManagedFiles(env.profile).hasVersion(oldMemory.lineage, memory.entry.sha256),
        false,
      );
    } finally {
      await env.close();
    }
  }
});

test("installing another signed pack with a shared newer pin marks the first pack changed", async () => {
  const env = await environment();
  try {
    const cat = await signedCatalog(env);
    const a = await cat.plugin("1.0.0"),
      b = await cat.plugin("1.0.0", "memory"),
      a2 = await cat.plugin("2.0.0"),
      c = await cat.plugin("1.0.0", "router");
    const first = cat.pack("1.0.0", [a, b]),
      second = cat.pack("1.0.0", [a2, c], { id: "example/second" }),
      input = cat.publish();
    await env.execute(
      await prepareInstallation(await env.context(), [input(a), input(b)], input(first)),
    );
    const old = env.ledger.read().packs[0];
    const plan = await prepareInstallation(
      await env.context(),
      [input(a2), input(c)],
      input(second),
    );
    assert.equal(plan.next.packs.find((pack) => pack.key === old.key).status, "changed");
    await env.execute(plan);
    const result = env.ledger.read();
    assert.equal(result.packs.find((pack) => pack.key === old.key).status, "changed");
    assert.equal(result.packs.find((pack) => pack.pack.id === second.entry.id).status, "installed");
    const shared = result.lineages.find((lineage) => lineage.id === a.entry.id);
    assert.equal(shared.current.sha256, a2.entry.sha256);
    assert.equal(shared.owners.length, 2);
  } finally {
    await env.close();
  }
});

test("signed conflicting provider and slot claims fail before settings commit; distinct slot alternatives are admitted", async () => {
  const env = await environment();
  try {
    const cat = await signedCatalog(env);
    const a = await cat.plugin("1.0.0"),
      collision = await cat.plugin("1.0.0", "context", (m) => {
        m.id = "example/context-two";
      }),
      alternative = await cat.plugin("1.0.0", "context", (m) => {
        m.id = "example/context-three";
        m.choices = [{ kind: "context", tag: "other@1" }];
      });
    const provider = (id, route, prefix) =>
      cat.plugin("1.0.0", "provider", (m) => {
        m.id = id;
        m.choices = [];
        m.routes = [route];
        m.accountPrefix = prefix;
      });
    const p = await provider("example/model-one", "fixture", "fixture"),
      sameRoute = await provider("example/model-two", "fixture", "other"),
      samePrefix = await provider("example/model-three", "other", "fixture");
    const input = cat.publish();
    await env.execute(await prepareInstallation(await env.context(), [input(a), input(p)]));
    const revision = env.ledger.read().revision,
      settings = await env.host.settings();
    for (const artifact of [collision, sameRoute, samePrefix])
      await assert.rejects(
        prepareInstallation(await env.context(), [input(artifact)]),
        /Conflicting installed plugin claim/,
      );
    assert.equal(env.ledger.read().revision, revision);
    assert.deepEqual(await env.host.settings(), settings);
    await env.execute(await prepareInstallation(await env.context(), [input(alternative)]));
    assert.equal(
      env.ledger.read().lineages.filter((l) => l.current && l.desired === "on").length,
      3,
    );
  } finally {
    await env.close();
  }
});

test("verified publisher rotation retains the pinned predecessor after successful use and later updates", async () => {
  const env = await environment();
  try {
    const cat = await signedCatalog(env);
    const first = await cat.plugin("1.0.0");
    const initial = cat.publish()(first);
    await env.execute(await prepareInstallation(await env.context(), [initial]));
    const original = env.ledger.read().lineages[0];
    cat.rotate();
    const second = await cat.plugin("2.0.0");
    const rotated = cat.publish()(second);
    await assert.rejects(
      prepareInstallation(await env.context(), [{ ...rotated, continuity: undefined }]),
      /replacement/,
    );
    await env.execute(await prepareInstallation(await env.context(), [rotated]));
    const current = env.ledger.read().lineages[0];
    assert.equal(current.lineage, original.lineage);
    assert.deepEqual(current.current.publisherAnchors, [first.entry.identity.keyId]);
    await env.execute(
      prepareSuccessfulTurn(await env.context(), current.lineage, current.current.sha256),
    );
    const third = await cat.plugin("3.0.0");
    const update = cat.publish()(third);
    await env.execute(await prepareInstallation(await env.context(), [update]));
    assert.deepEqual(env.ledger.read().lineages[0].current.publisherAnchors, [
      first.entry.identity.keyId,
    ]);
    await env.execute(prepareRollback(await env.context()));
    assert.deepEqual(env.ledger.read().lineages[0].current.publisherAnchors, [
      first.entry.identity.keyId,
    ]);
  } finally {
    await env.close();
  }
});

test("Off and pack removal settle unreachable pending updates and allow later versions", async () => {
  for (const remove of [true, false]) {
    const env = await environment();
    try {
      const cat = await signedCatalog(env);
      const first = await cat.plugin("1.0.0"),
        second = await cat.plugin("2.0.0");
      const pack = cat.pack("1.0.0", [first]),
        update = cat.pack("2.0.0", [second]);
      const input = cat.publish();
      const install = (plugin, target) =>
        env
          .context()
          .then((context) => prepareInstallation(context, [input(plugin)], input(target)))
          .then(env.execute);
      await install(first, pack);
      await install(second, update);
      const current = env.ledger.read();
      assert.equal(current.rollback.waiting.length, 1);
      await env.execute(
        remove
          ? preparePackRemoval(await env.context(), current.packs[0].key)
          : prepareDesiredState(await env.context(), current.lineages[0].lineage, "off"),
      );
      assert.equal(env.ledger.read().rollback, undefined);
      assert.equal(referencedVersions(env.ledger.read()).size, remove ? 0 : 1);
      if (!remove) await env.execute(preparePackRemoval(await env.context(), current.packs[0].key));
      await install(first, pack);
      await install(second, update);
      assert.equal(env.ledger.read().rollback.waiting.length, 1);
    } finally {
      await env.close();
    }
  }
});

test("manual selection owns pack member and survives pack removal even at the baseline", async () => {
  const env = await environment();
  try {
    const cat = await signedCatalog(env);
    const plugin = await cat.plugin("1.0.0", "context", (m) => {
      m.choices.push({ kind: "context", tag: "alt@2" });
    });
    const pack = cat.pack("1.0.0", [plugin]);
    const input = cat.publish();
    await env.execute(await prepareInstallation(await env.context(), [input(plugin)], input(pack)));
    const initial = env.ledger.read(),
      item = initial.lineages[0];
    const selected = `${item.lineage}:example@1`;
    await env.execute(
      prepareManualSetting(await env.context(), {
        key: "choice:context",
        before: selected,
        after: selected,
      }),
    );
    assert.deepEqual(env.ledger.read().lineages[0].owners, [initial.packs[0].key, "user"]);
    assert.equal(env.ledger.read().packs[0].status, "changed");
    await env.execute(
      prepareManualSetting(await env.context(), {
        key: "choice:context",
        before: selected,
        after: `${item.lineage}:alt@2`,
      }),
    );
    await env.execute(preparePackRemoval(await env.context(), initial.packs[0].key));
    assert.equal((await env.host.settings()).values["choice:context"], `${item.lineage}:alt@2`);
    assert.deepEqual(env.ledger.read().lineages[0].owners, ["user"]);
  } finally {
    await env.close();
  }
});

test("pack key rotation requires an exact dual signature and preserves the pack key", async () => {
  const env = await environment();
  try {
    const cat = await signedCatalog(env);
    const plugin = await cat.plugin("1.0.0"),
      first = cat.pack("1.0.0", [plugin]);
    let input = cat.publish();
    await env.execute(
      await prepareInstallation(await env.context(), [input(plugin)], input(first)),
    );
    const key = env.ledger.read().packs[0].key;
    cat.rotate();
    const next = cat.pack("2.0.0", [plugin]);
    input = cat.publish();
    await assert.rejects(
      prepareInstallation(await env.context(), [input(plugin)], {
        ...input(next),
        continuity: undefined,
      }),
      /publisher changed/,
    );
    await assert.rejects(
      prepareInstallation(await env.context(), [input(plugin)], {
        ...input(next),
        continuity: Buffer.alloc(128),
      }),
      /continuity/,
    );
    await env.execute(await prepareInstallation(await env.context(), [input(plugin)], input(next)));
    assert.equal(env.ledger.read().packs[0].key, key);
    assert.deepEqual(env.ledger.read().packs[0].publisherAnchors, [first.entry.identity.keyId]);
    assert.deepEqual(env.ledger.read().lineages[0].owners, [key]);
  } finally {
    await env.close();
  }
});

test("committed and effects recovery finishes after Marketplace metadata expiry, precommit remains strict", async () => {
  for (const point of ["effect", "effects"]) {
    const env = await environment();
    try {
      const cat = await signedCatalog(env);
      const first = await cat.plugin("1.0.0"),
        input = cat.publish()(first);
      const plan = await prepareInstallation(await env.context(), [input]);
      const crash = new InstallerLifecycle(
        env.ledger,
        env.host,
        options,
        async () => {},
        (phase) => {
          if (phase === point) throw new Error("injected crash");
        },
      );
      await assert.rejects(
        crash.execute(plan, approvalDigest(plan)),
        /recovery requires attention/,
      );
      assert.equal(env.ledger.journal().phase, point === "effect" ? "committed" : "effects");
      const later = new InstallerLifecycle(
        env.ledger,
        env.host,
        options,
        async () => {},
        undefined,
        () => Date.now() + 601000,
      );
      await later.recover();
      await later.recover();
      assert.equal(env.ledger.journal(), null);
      assert.equal(
        (await later.verifyForActivation(env.ledger.read().lineages[0].lineage)).metadataStale,
        true,
      );
      assert.deepEqual(env.host.counts(), { effects: 1, published: 1 });
      const second = await cat.plugin("2.0.0"),
        update = cat.publish()(second);
      const prepared = await prepareInstallation(await env.context(), [update]);
      await assert.rejects(later.execute(prepared, approvalDigest(prepared)), /expired/);
      assert.equal(env.ledger.journal(), null);
      assert.equal(env.ledger.read().lineages[0].current.version, "1.0.0");
    } finally {
      await env.close();
    }
  }
});

test("rollback keeps an intervening disabled member and unrelated local install", async () => {
  const env = await environment();
  try {
    const cat = await signedCatalog(env);
    const a = await cat.plugin("1.0.0"),
      b = await cat.plugin("1.0.0", "memory");
    const a2 = await cat.plugin("2.0.0"),
      b2 = await cat.plugin("2.0.0", "memory");
    const first = cat.pack("1.0.0", [a, b]),
      second = cat.pack("2.0.0", [a2, b2]),
      input = cat.publish();
    await env.execute(
      await prepareInstallation(await env.context(), [input(a), input(b)], input(first)),
    );
    await env.execute(
      await prepareInstallation(await env.context(), [input(a2), input(b2)], input(second)),
    );
    const { lineages } = env.ledger.read();
    const memory = lineages.find((item) => item.id === b.entry.id);
    await env.execute(prepareDesiredState(await env.context(), memory.lineage, "off"));
    assert.deepEqual(env.ledger.read().rollback.waiting, [
      lineages.find((item) => item.id === a.entry.id).lineage,
    ]);
    assert(!referencedVersions(env.ledger.read()).has(`${memory.lineage}:${b.entry.sha256}`));
    const raw = format("1.0.0", "router");
    await env.execute(
      await prepareInstallation(await env.context(), [
        { source: "local-copy", bytes: await buildPlugin(raw, options) },
      ]),
    );
    const extra = env.ledger.read().lineages.find((item) => item.id === "example/router");
    const partial = prepareRollback(await env.context());
    assert(partial.warnings.some((warning) => warning.includes(memory.id)));
    assert(partial.warnings.some((warning) => warning.includes("Setup")));
    await env.execute(partial);
    const state = env.ledger.read();
    assert.equal(
      state.lineages.find((item) => item.id === a.entry.id).current.sha256,
      a.entry.sha256,
    );
    assert.equal(state.lineages.find((item) => item.lineage === memory.lineage).desired, "off");
    assert.equal(
      state.lineages.find((item) => item.lineage === memory.lineage).current.sha256,
      b2.entry.sha256,
    );
    assert.deepEqual(
      state.lineages.find((item) => item.lineage === extra.lineage),
      extra,
    );
    assert.equal(state.packs[0].status, "changed");
    assert.equal(state.rollback, undefined);
  } finally {
    await env.close();
  }
});

test("data deletion is independently reviewed, committed before cleanup, and resumes safely", async () => {
  const env = await environment();
  try {
    const { mkdir, writeFile, readFile } = await import("node:fs/promises");
    await env.execute(
      await prepareInstallation(await env.context(), [
        { source: "local-copy", bytes: await buildPlugin(format("1.0.0"), options) },
      ]),
    );
    const current = env.ledger.read().lineages[0];
    const owned = join(env.profile, "plugins-data", current.lineage),
      other = join(env.profile, "plugins-data", "outside-canary");
    await mkdir(owned, { mode: 0o700 });
    await mkdir(other, { mode: 0o700 });
    await writeFile(join(owned, "value"), "owned", { mode: 0o600 });
    await writeFile(join(other, "value"), "outside", { mode: 0o600 });
    assert.throws(
      () =>
        prepareDataDeletion(
          {
            ...env.ledger.read(),
            installed: env.ledger.read(),
            trust: env.ledger.trust(),
            settings: { revision: "0", values: {} },
          },
          current.lineage,
        ),
      /Remove all owners/,
    );
    await env.execute(prepareRemoval(await env.context(), current.lineage));
    const deletion = prepareDataDeletion(await env.context(), current.lineage);
    assert.equal(await readFile(join(owned, "value"), "utf8"), "owned");
    let deny = true,
      calls = 0;
    env.host.deleteLineageData = async (target) => {
      assert.deepEqual(target, { lineage: current.lineage, id: current.id });
      assert.equal(env.ledger.read().lineages[0].retained, false);
      calls++;
      if (deny) throw new Error("cleanup interrupted");
    };
    const lifecycle = new InstallerLifecycle(env.ledger, env.host, options, async () => {});
    await assert.rejects(
      lifecycle.execute(deletion, approvalDigest(deletion)),
      /recovery requires attention/,
    );
    assert.equal(env.ledger.journal().phase, "effects");
    assert.equal(await readFile(join(owned, "value"), "utf8"), "owned");
    deny = false;
    await lifecycle.recover();
    await lifecycle.recover();
    assert.equal(calls, 3);
    assert.equal(env.ledger.journal(), null);
    await assert.rejects(readFile(join(owned, "value")), { code: "ENOENT" });
    assert.equal(await readFile(join(other, "value"), "utf8"), "outside");
    const reinstall = await prepareInstallation(await env.context(), [
      { source: "local-copy", bytes: await buildPlugin(format("1.0.0"), options) },
    ]);
    await env.execute(reinstall);
    assert.notEqual(
      env.ledger.read().lineages.find((item) => item.current).lineage,
      current.lineage,
    );
  } finally {
    await env.close();
  }
});

test("newer revocation does not strand a committed journal or reactivate withdrawn bytes", async () => {
  const env = await environment();
  try {
    const cat = await signedCatalog(env),
      plugin = await cat.plugin("1.0.0"),
      input = cat.publish()(plugin);
    const plan = await prepareInstallation(await env.context(), [input]);
    const broken = new InstallerLifecycle(
      env.ledger,
      env.host,
      options,
      async () => {},
      (phase) => {
        if (phase === "effect") throw Error("crash");
      },
    );
    await assert.rejects(broken.execute(plan, approvalDigest(plan)), /recovery requires attention/);
    cat.publish([
      {
        target: {
          kind: "version",
          id: plugin.entry.id,
          version: plugin.entry.version,
          sha256: plugin.entry.sha256,
        },
        action: "revoke",
        reason: "Withdrawn",
      },
    ]);
    const newest = env.ledger.trust();
    await env.lifecycle.recover();
    await env.lifecycle.recover();
    assert.equal(env.ledger.journal(), null);
    assert.deepEqual(env.ledger.trust(), newest);
    await assert.rejects(
      env.lifecycle.verifyForActivation(env.ledger.read().lineages[0].lineage),
      /revoked/,
    );
    await env.execute(prepareRevocationReconciliation(await env.context()));
    assert.equal(env.ledger.read().lineages[0].status, "revoked");
  } finally {
    await env.close();
  }
});

test("manual choice survives a signed pack dropping and later reinstating that choice", async () => {
  for (const manualDuringGap of [false, true]) {
    const env = await environment();
    try {
      const cat = await signedCatalog(env);
      const plugin = await cat.plugin("1.0.0", "context", (m) => {
        m.choices.push({ kind: "context", tag: "alt@2" });
      });
      const p1 = cat.pack("1.0.0", [plugin]),
        p2 = cat.pack("2.0.0", [plugin], { choices: [] }),
        p3 = cat.pack("3.0.0", [plugin]);
      const input = cat.publish();
      const install = async (pack) =>
        env.execute(await prepareInstallation(await env.context(), [input(plugin)], input(pack)));
      await install(p1);
      const item = env.ledger.read().lineages[0];
      const key = "choice:context",
        selected = `${item.lineage}:example@1`,
        manual = `${item.lineage}:alt@2`;
      if (!manualDuringGap)
        await env.execute(
          prepareManualSetting(await env.context(), { key, before: selected, after: manual }),
        );
      await install(p2);
      if (manualDuringGap) {
        assert(!Object.hasOwn(env.ledger.read().packs[0].baseline, key));
        assert(env.ledger.read().packs[0].controlledKeys.includes(key));
        const before = (await env.host.settings()).values[key] ?? null;
        await env.execute(
          prepareManualSetting(await env.context(), { key, before, after: manual }),
        );
      }
      assert.equal((await env.host.settings()).values[key], manual);
      assert(!Object.hasOwn(env.ledger.read().packs[0].baseline, key));
      await install(p3);
      assert.equal((await env.host.settings()).values[key], manual);
      assert.equal(env.ledger.read().packs[0].baseline[key], selected);
      assert(env.ledger.read().packs[0].manual.includes(key));
      assert.equal(env.ledger.read().packs[0].status, "changed");
    } finally {
      await env.close();
    }
  }
});

test("a signed pack update dropping a choice preserves another pack's shared control", async () => {
  const env = await environment();
  try {
    const cat = await signedCatalog(env);
    const plugin = await cat.plugin("1.0.0"),
      a = cat.pack("1.0.0", [plugin]),
      b = cat.pack("1.0.0", [plugin], { id: "example/other" }),
      a2 = cat.pack("2.0.0", [plugin], { choices: [] });
    const input = cat.publish();
    const install = async (pack) =>
      env.execute(await prepareInstallation(await env.context(), [input(plugin)], input(pack)));
    await install(a);
    await install(b);
    const before = await env.host.settings();
    assert(before.values["choice:context"]);
    await install(a2);
    assert.equal(
      (await env.host.settings()).values["choice:context"],
      before.values["choice:context"],
    );
    assert.equal(env.ledger.read().lineages[0].owners.length, 2);
  } finally {
    await env.close();
  }
});

test("linked-source review rejects edits before deactivation and at the final commit boundary", async () => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { prepareLocalFolder } = await import("../src/planner.ts");
  const env = await environment();
  const source = await realpath(await mkdtemp(join(tmpdir(), "jai-link-review-")));
  try {
    for (const [path, bytes] of fixtureFiles()) {
      const file = join(source, path);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, bytes);
    }
    const code = join(source, namespace, "entry.mjs");
    const first = await prepareLocalFolder(source, true, options);
    await env.execute(await prepareInstallation(await env.context(), [first]));
    const old = env.ledger.read();
    await writeFile(code, "export function activate() { return 'reviewed'; }");
    const plan = await prepareInstallation(await env.context(), [
      await prepareLocalFolder(source, true, options, old.lineages[0].lineage),
    ]);
    await writeFile(code, "export function activate() { return 'changed'; }");
    await assert.rejects(env.execute(plan), /Linked plugin changed since review/);
    assert.deepEqual(env.ledger.read(), old);
    assert.equal(env.ledger.journal(), null);
    await writeFile(code, "export function activate() { return 'reviewed'; }");
    const prepared = await prepareInstallation(await env.context(), [
      await prepareLocalFolder(source, true, options, old.lineages[0].lineage),
    ]);
    const apply = env.host.applySettings.bind(env.host);
    env.host.applySettings = async (...args) => {
      const commit = await apply(...args);
      await writeFile(code, "export function activate() { return 'changed-again'; }");
      return commit;
    };
    await assert.rejects(env.execute(prepared), /Linked plugin changed since review/);
    assert.deepEqual(env.ledger.read(), old);
    assert.equal(env.ledger.journal(), null);
  } finally {
    await env.close();
    await rm(source, { recursive: true, force: true });
  }
});
