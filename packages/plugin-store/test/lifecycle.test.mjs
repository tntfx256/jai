import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtemp,
  realpath,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
  readFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createFixture, installPlan } from "./lifecycle-fixture.mjs";
import { InstalledLedger } from "../src/ledger.ts";
import { approvalDigest } from "../src/planner.ts";
import { ManagedFiles } from "../src/managed-files.ts";

const child = fileURLToPath(new URL("./lifecycle-child.mjs", import.meta.url));
async function profile() {
  return realpath(await mkdtemp(join(tmpdir(), "jai-installed-test-")));
}

test("exclusive writer lock releases and does not recreate trust after missing state", async () => {
  const root = await profile();
  try {
    assert.throws(() => new InstalledLedger(root), /explicit first initialization/);
    const fixture = await createFixture(root);
    assert.throws(() => new InstalledLedger(root), /installer writer/);
    fixture.ledger.close();
    fixture.host.close();
    const reopened = new InstalledLedger(root);
    assert.equal(reopened.read().revision, 0);
    reopened.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("real process death at every install phase recovers twice without partial effects", async () => {
  for (const phase of [
    "intent",
    "member-staged",
    "staged",
    "member-renamed",
    "renamed",
    "host-settings",
    "settings",
    "committed",
    "effect",
    "effects",
    "published",
  ]) {
    const root = await profile();
    try {
      const result = spawnSync(process.execPath, [child, root, phase], {
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(result.signal, "SIGKILL", phase + ": " + result.stderr);
      const fixture = await createFixture(root, undefined, true);
      try {
        await fixture.lifecycle.recover();
        await fixture.lifecycle.recover();
        assert.equal(fixture.ledger.journal(), null, phase);
        assert.equal(fixture.host.held, false, phase);
        assert.deepEqual(await readdir(join(root, "plugins", ".incoming")), [], phase);
        const committed = ["committed", "effect", "effects", "published"].includes(phase);
        const state = fixture.ledger.read();
        assert.equal(state.revision, committed ? 1 : 0, phase);
        assert.deepEqual(
          fixture.host.counts(),
          { effects: committed ? 1 : 0, published: committed ? 1 : 0 },
          phase,
        );
        if (committed) {
          const version = state.lineages[0].current;
          const managed = new ManagedFiles(root).version(state.lineages[0].lineage, version.sha256);
          assert.equal((await stat(managed)).mode & 0o777, 0o555, phase);
          assert.equal((await stat(join(managed, "plugin.json"))).mode & 0o777, 0o444, phase);
          await new ManagedFiles(root).removeVersion(state.lineages[0].lineage, version.sha256);
        } else {
          assert.deepEqual((await fixture.host.settings()).values, {}, phase);
          assert.deepEqual(await readdir(join(root, "plugins", "versions")), [], phase);
        }
      } finally {
        fixture.ledger.close();
        fixture.host.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("later user setting edits block recovery without destructive rollback", async () => {
  const root = await profile();
  try {
    const result = spawnSync(process.execPath, [child, root, "host-settings"], {
      encoding: "utf8",
    });
    assert.equal(result.signal, "SIGKILL", result.stderr);
    const fixture = await createFixture(root, undefined, true);
    try {
      fixture.host.settingsWrite({ revision: "100", values: { manual: "keep" } });
      await assert.rejects(fixture.lifecycle.recover(), /later edit/);
      assert.equal(fixture.host.held, true);
      assert.deepEqual((await fixture.host.settings()).values, { manual: "keep" });
      assert.match(fixture.ledger.journal().recoveryError, /later edit/);
    } finally {
      fixture.ledger.close();
      fixture.host.close();
    }
  } finally {
    // This fixture has a committed immutable filesystem stage; remove via the managed helper.
    const fixture = await createFixture(root, undefined, true);
    for (const entry of fixture.ledger.journal().staged)
      await new ManagedFiles(root).removeVersion(entry.lineage, entry.sha256);
    fixture.ledger.close();
    fixture.host.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("managed removal refuses a link and preserves the outside file", async () => {
  const root = await profile();
  const fixture = await createFixture(root);
  try {
    const plan = await installPlan(fixture);
    await fixture.lifecycle.execute(plan, approvalDigest(plan));
    const item = fixture.ledger.read().lineages[0];
    const managed = new ManagedFiles(root);
    const version = managed.version(item.lineage, item.current.sha256);
    const outside = join(root, "outside");
    await writeFile(outside, "keep");
    const { chmod } = await import("node:fs/promises");
    await chmod(version, 0o700);
    const link = join(version, "link");
    await symlink(outside, link);
    await assert.rejects(managed.removeVersion(item.lineage, item.current.sha256), /link/);
    assert.equal(await readFile(outside, "utf8"), "keep");
    await rm(link);
    await managed.removeVersion(item.lineage, item.current.sha256);
  } finally {
    fixture.ledger.close();
    fixture.host.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("new accepted trust while staging invalidates commit and leaves no staged files", async () => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { InstallerLifecycle } = await import("../src/lifecycle.ts");
  const { keyId, initializeTrust, signDocument, trustRevision } = await import("../src/trust.ts");
  const { HostFixture } = await import("./lifecycle-fixture.mjs");
  const { json, options } = await import("./fixtures.mjs");
  const root = await profile();
  const master = generateKeyPairSync("ed25519");
  const delegate = generateKeyPairSync("ed25519");
  const ledger = new InstalledLedger(root, initializeTrust(master.publicKey));
  const host = new HostFixture(root);
  const now = Date.now();
  const signed = signDocument(
    "delegation",
    json({
      format: 1,
      root: keyId(master.publicKey),
      epoch: 1,
      key: delegate.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      keyId: keyId(delegate.publicKey),
      scope: ["index", "revocations"],
      revokedKeyIds: [],
      issuedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
    }),
    master.privateKey,
  );
  const lifecycle = new InstallerLifecycle(
    ledger,
    host,
    options,
    async () => {},
    (phase) => {
      if (phase === "staged") ledger.acceptDelegation(master.publicKey, signed, now);
    },
  );
  try {
    await lifecycle.initialize();
    const plan = await installPlan({ ledger, host });
    await assert.rejects(lifecycle.execute(plan, approvalDigest(plan)), /Trust changed/);
    assert.notEqual(trustRevision(ledger.trust()), plan.trustRevision);
    assert.equal(ledger.trust().epoch, 1);
    assert.equal(ledger.read().revision, 0);
    assert.equal(ledger.journal(), null);
    assert.deepEqual(host.counts(), { effects: 0, published: 0 });
    assert.deepEqual(await readdir(join(root, "plugins", ".incoming")), []);
    await lifecycle.recover();
    assert.equal(ledger.trust().epoch, 1);
  } finally {
    ledger.close();
    host.close();
    await rm(root, { recursive: true, force: true });
  }
});
