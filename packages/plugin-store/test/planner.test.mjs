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
  function pack(ver, plugins) {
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
    });
    return artifact("pack", "example/setup", ver, bytes, digest(bytes));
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
