import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPublicPlugins } from "../../../plugins/jai/build-public-plugins.mjs";
import { buildNativeModel } from "../../../plugins/jai/build-native-models.mjs";
import { InstalledLedger } from "@jai/plugin-store/ledger";
import { approvalDigest, prepareInstallation, prepareRemoval } from "@jai/plugin-store/planner";
import { initializeTrust, trustRevision } from "@jai/plugin-store/trust";
import { ManagedFiles } from "@jai/plugin-store/managed-files";
import { digest } from "@jai/plugin-store/json";
import { InstalledRuntime } from "../src/installed-runtime.ts";
import { InstallSettings } from "../src/install-settings.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { signedFixtureCatalog } from "./signed-fixture.mjs";

const bootstrap = fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url));
const admission = { apiVersion: "1.1.0" };
const processIds = (entry) =>
  execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(entry))
    .map((line) => Number(line.trim().split(/\s+/)[0]));

/** Exercise the same trust ledger, installation planner, staged file verification, generation
 * admission and process shutdown used by the installed host. The catalog lives only in memory. */
async function exerciseCatalog(t, artifacts, lineageId) {
  const catalog = signedFixtureCatalog(artifacts, { lineageId });
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-artifact-activation-")));
  const ledger = new InstalledLedger(profile, initializeTrust(catalog.root));
  const settingsDb = new DatabaseSync(join(profile, "settings.sqlite"));
  const settings = new InstallSettings(settingsDb);
  const managed = new ManagedFiles(profile);
  const launcher = nodeLauncher(bootstrap);
  const launched = [];
  let held = true;
  let ready = [];
  const runtime = new InstalledRuntime({
    ledger,
    settings,
    launcher: {
      launch(request) {
        launched.push({ entry: request.entry, identity: request.identity });
        return launcher.launch(request);
      },
    },
    admission,
    policy: {
      outbound: () => new Map(),
      services: () => new Map(),
      onStatus() {},
    },
    environment: (cwd) => ({ HOME: cwd, TMPDIR: cwd }),
    holdAdmission: (value) => {
      held = value;
    },
    publish(_state, _settings, bindings) {
      assert.equal(held, true);
      ready = [...bindings];
    },
    withdraw() {},
    authorizeJournal() {},
    onUnavailable(id, status) {
      assert.fail(`unexpected unavailable ${id}: ${status}`);
    },
  });
  const context = () => ({
    installed: ledger.read(),
    trust: ledger.trust(),
    settings: settings.snapshot(),
    root: catalog.root,
    now: Date.now(),
    admission,
  });
  const evidence = [];
  try {
    await runtime.initialize();
    assert.equal(held, false);
    assert.deepEqual(ready, []);
    const accepted = ledger.acceptMarketplace(
      catalog.root,
      catalog.metadata,
      catalog.now,
      trustRevision(ledger.trust()),
    );
    assert.deepEqual(
      accepted.entries,
      catalog.members.map(({ entry }) => entry),
    );
    for (const { artifact, entry, proof } of catalog.members) {
      assert.equal(digest(artifact.bytes), entry.sha256);
      assert.equal(artifact.inspected.manifestSha256, entry.manifestSha256);
      const plan = await prepareInstallation(context(), [
        {
          source: "marketplace",
          bytes: artifact.bytes,
          id: entry.id,
          version: entry.version,
          proof,
        },
      ]);
      await runtime.apply(plan, approvalDigest(plan));
      assert.equal(held, false);
      assert.equal(ledger.journal(), null);
      const lineage = ledger.read().lineages.find((item) => item.id === entry.id && item.current);
      assert.ok(lineage);
      assert.deepEqual(lineage.current.entry, entry);
      assert.equal(
        lineage.current.publisherProof,
        Buffer.from(proof.publisherProof).toString("base64"),
      );
      assert.equal(lineage.current.sha256, entry.sha256);
      assert.equal(await managed.hasVersion(lineage.lineage, entry.sha256), true);
      assert.equal(ready.length, 1);
      const binding = ready[0];
      assert.equal(binding.id, entry.id);
      assert.equal(binding.principal, lineage.lineage);
      assert.equal(binding.sha256, entry.sha256);
      assert.equal(runtime.supervisor.status(binding.id), "ready");
      assert.equal(
        binding.entry,
        join(managed.version(lineage.lineage, entry.sha256), artifact.inspected.manifest.entry),
      );
      const launch = launched.at(-1);
      assert.equal(launch.entry, binding.entry);
      assert.equal(launch.identity.generation, 1);
      const pids = processIds(binding.entry);
      assert.equal(pids.length, 1);
      assert.notEqual(pids[0], process.pid);
      const removal = prepareRemoval(context(), lineage.lineage);
      await runtime.apply(removal, approvalDigest(removal));
      assert.equal(held, false);
      assert.equal(ledger.journal(), null);
      assert.deepEqual(ready, []);
      assert.equal(runtime.supervisor.status(binding.id), "off");
      assert.deepEqual(processIds(binding.entry), []);
      assert.equal(await managed.hasVersion(lineage.lineage, entry.sha256), false);
      assert.deepEqual(await readdir(managed.incoming), []);
      assert.deepEqual(await readdir(managed.versions), []);
      evidence.push({
        id: entry.id,
        version: entry.version,
        sha256: entry.sha256,
        key: entry.identity.keyId,
        generation: launch.identity.generation,
        session: launch.identity.session,
        pid: pids[0],
      });
      t.diagnostic(
        `${lineageId}: ${entry.id} ${entry.version} ${entry.sha256} publisher ${entry.identity.keyId} generation ${launch.identity.generation} pid ${pids[0]} verified, ready and removed`,
      );
    }
    assert.equal(launched.length, artifacts.length);
    assert.equal(new Set(evidence.map(({ session }) => session)).size, artifacts.length);
    assert.ok(ledger.read().lineages.every((lineage) => !lineage.current && !lineage.previous));
    return evidence;
  } finally {
    // Stop children first, then clean managed files if an assertion failed before removal.
    const lineages = ledger.read().lineages;
    await runtime.close();
    for (const lineage of lineages)
      for (const version of [lineage.current, lineage.previous])
        if (version) await managed.removeVersion(lineage.lineage, version.sha256);
    settingsDb.close();
    await rm(profile, { recursive: true, force: true });
  }
}

test(
  "all 17 exact official archives verify signed pins, install, activate in separate processes and remove without leftovers",
  { timeout: 120_000 },
  async (t) => {
    const publicArtifacts = await buildPublicPlugins(admission);
    assert.equal(publicArtifacts.length, 15);
    const localWrappers = [
      await buildNativeModel("claude", admission),
      await buildNativeModel("antigravity", admission),
    ];
    assert.deepEqual(
      localWrappers.map(({ inspected }) => inspected.manifest.id),
      ["jai/claude", "jai/antigravity"],
    );
    assert.ok(
      publicArtifacts.every(
        ({ inspected }) => !["jai/claude", "jai/antigravity"].includes(inspected.manifest.id),
      ),
    );
    const publicEvidence = await exerciseCatalog(t, publicArtifacts, "fixture-public");
    // The native wrappers are independently signed in a private, offline synthetic catalog.
    // They are absent from the public catalog and no vendor CLI or external credential is used.
    const wrapperEvidence = await exerciseCatalog(t, localWrappers, "fixture-private-native");
    assert.equal(new Set([...publicEvidence, ...wrapperEvidence].map(({ id }) => id)).size, 17);
    assert.notEqual(publicEvidence[0].key, wrapperEvidence[0].key);
  },
);
