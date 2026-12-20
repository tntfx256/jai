import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildPlugin, inspectPlugin } from "../src/archive.ts";
import { InstalledLedger } from "../src/ledger.ts";
import { InstallerLifecycle } from "../src/lifecycle.ts";
import { ManagedFiles } from "../src/managed-files.ts";
import {
  approvalDigest,
  prepareInstallation,
  preparePackRemoval,
  prepareRemoval,
  prepareRollback,
  prepareSuccessfulTurn,
} from "../src/planner.ts";
import { signPublisherArtifact } from "../src/publisher.ts";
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
    for (const lineage of ledger.read().lineages)
      for (const item of [lineage.current, lineage.previous])
        if (item) await managed.removeVersion(lineage.lineage, item.sha256);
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
