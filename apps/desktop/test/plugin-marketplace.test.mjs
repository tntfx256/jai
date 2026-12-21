import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, realpath, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPlugin } from "@jai/plugin-store/archive";
import { InstalledLedger } from "@jai/plugin-store/ledger";
import { initializeTrust } from "@jai/plugin-store/trust";
import { ManagedFiles } from "@jai/plugin-store/managed-files";
import { InstalledRuntime } from "@jai/plugin-host/installed-runtime";
import { InstallSettings } from "@jai/plugin-host/install-settings";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import {
  fixture,
  fixtureFiles,
  namespace,
  options,
} from "../../../packages/plugin-store/test/fixtures.mjs";
import { PluginMarketplace } from "../src/plugin-marketplace.ts";

test("native local selection needs one exact renderer-bound review, and Off retains the approved package", async (t) => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-marketplace-review-")));
  const { publicKey } = generateKeyPairSync("ed25519");
  const ledger = new InstalledLedger(profile, initializeTrust(publicKey));
  const settingsDb = new DatabaseSync(join(profile, "settings.sqlite"));
  const settings = new InstallSettings(settingsDb);
  const publications = [];
  const deleted = [];
  const connectedIds = new Set(["connected"]);
  let disconnectOnWithdraw = false;
  const runtime = new InstalledRuntime({
    ledger,
    settings,
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission: options,
    policy: { outbound: () => new Map(), services: () => new Map(), onStatus: () => {} },
    environment: (cwd) => ({ HOME: cwd, TMPDIR: cwd }),
    holdAdmission: () => {},
    publish: (_state, _values, ready) => publications.push(ready),
    withdraw: (bindings) => {
      if (disconnectOnWithdraw && bindings.some((binding) => binding.id === "example/connected"))
        connectedIds.delete("disconnected");
    },
    authorizeJournal: () => {},
    deleteLineageData: async (target) => {
      deleted.push(target);
    },
    onUnavailable: (id) => assert.fail(`unexpected unavailable ${id}`),
  });
  const marketplace = new PluginMarketplace({
    ledger,
    runtime,
    root: publicKey,
    origin: new URL("https://marketplace.example"),
    admission: options,
    fetch: async () => assert.fail("local import must stay offline"),
    connectedProviders: async () =>
      ledger.read().lineages.flatMap((item) => {
        const binding = runtime.bindingFor(item.lineage);
        return binding
          ? item.current.manifest.routes
              .filter((id) => connectedIds.has(id))
              .map((provider) => ({ lineage: binding.principal, hash: binding.sha256, provider }))
          : [];
      }),
  });
  t.after(async () => {
    marketplace.close();
    const managed = new ManagedFiles(profile);
    for (const lineage of ledger.read().lineages)
      for (const version of [lineage.current, lineage.previous])
        if (version) await managed.removeVersion(lineage.lineage, version.sha256);
    await runtime.close();
    settingsDb.close();
    await rm(profile, { recursive: true, force: true });
  });
  await runtime.initialize();
  const files = fixtureFiles();
  files.set(
    `${namespace}/entry.mjs`,
    Buffer.from("export function activate() {return {version:1,hostMethods:[],methods:{}}}"),
  );
  const archive = join(profile, "example.jaiplugin");
  await writeFile(archive, await buildPlugin(files, options));
  const first = await marketplace.prepareLocalSelection("renderer-1", archive, false);
  const review = await marketplace.prepareLocalSelection("renderer-2", archive, false);
  await assert.rejects(marketplace.approve("renderer-1", first.token), /expired/);
  await assert.rejects(marketplace.approve("renderer-1", review.token), /expired/);
  assert.deepEqual(marketplace.listInstalled().lineages, []);
  const installed = await marketplace.approve("renderer-2", review.token);
  const item = installed.lineages[0];
  assert.equal(item.status, "ready");
  await assert.rejects(marketplace.approve("renderer-2", review.token), /expired/);
  const off = await marketplace.prepareLifecycle("renderer-2", {
    kind: "off",
    target: item.lineage,
  });
  const disabled = await marketplace.approve("renderer-2", off.token);
  assert.equal(disabled.lineages[0].desired, "off");
  assert.equal(disabled.lineages[0].hash, item.hash);
  assert.deepEqual(publications.at(-1), []);
  const on = await marketplace.prepareLifecycle("renderer-2", { kind: "on", target: item.lineage });
  const enabled = await marketplace.approve("renderer-2", on.token);
  assert.equal(enabled.lineages[0].status, "ready");
  assert.equal(enabled.lineages[0].lineage, item.lineage);
  assert.equal(enabled.lineages[0].hash, item.hash);
  const originalData = join(profile, "plugins-data", item.lineage, "canary");
  await writeFile(originalData, "preserved", { mode: 0o600 });
  const replacement = await marketplace.prepareLocalSelection("renderer-2", archive, false);
  assert.equal(replacement.plugins.length, 2);
  assert(replacement.warnings.some((warning) => warning.includes("replacement")));
  assert.equal(
    replacement.plugins.find((plugin) => plugin.lineage === item.lineage).previousArtifact.sha256,
    item.hash,
  );
  assert.equal(
    replacement.plugins.find((plugin) => plugin.current).currentArtifact.source,
    "local-copy",
  );
  assert.equal(marketplace.listInstalled().lineages[0].lineage, item.lineage);
  await marketplace.approve("renderer-2", replacement.token);
  const next = marketplace.listInstalled().lineages[0];
  assert.notEqual(next.lineage, item.lineage);
  assert.equal(await readFile(originalData, "utf8"), "preserved");
  const otherData = join(profile, "plugins-data", next.lineage, "canary");
  await writeFile(otherData, "other", { mode: 0o600 });
  await assert.rejects(
    marketplace.prepareLifecycle("renderer-2", { kind: "delete-data", target: next.lineage }),
    /Remove all owners/,
  );
  const deletion = await marketplace.prepareLifecycle("renderer-2", {
    kind: "delete-data",
    target: item.lineage,
  });
  assert.deepEqual(deletion.deleteData, [item.id]);
  assert.deepEqual(deletion.deletionTargets, [{ id: item.id, lineage: item.lineage }]);
  assert.equal(await readFile(originalData, "utf8"), "preserved");
  await marketplace.approve("renderer-2", deletion.token);
  await assert.rejects(readFile(originalData), { code: "ENOENT" });
  assert.equal(await readFile(otherData, "utf8"), "other");
  assert.deepEqual(deleted, [{ lineage: item.lineage, id: item.id }]);
  assert(marketplace.listInstalled().activity.some((entry) => entry.action === "Deleted data"));
  assert(!marketplace.listInstalled().retained.some((entry) => entry.lineage === item.lineage));
  for (const id of ["connected", "disconnected"]) {
    const manifest = fixture();
    manifest.name = id;
    Object.assign(manifest.extensions[namespace], {
      id: `example/${id}`,
      kinds: ["provider"],
      choices: [],
      routes: [id],
    });
    const providerFiles = fixtureFiles(manifest);
    providerFiles.set(
      `${namespace}/entry.mjs`,
      Buffer.from("export function activate() {return {version:1,hostMethods:[],methods:{}}}"),
    );
    const path = join(profile, `${id}.jaiplugin`);
    await writeFile(path, await buildPlugin(providerFiles, options));
    const sheet = await marketplace.prepareLocalSelection("renderer-2", path, false);
    await marketplace.approve("renderer-2", sheet.token);
  }
  const connected = marketplace
    .listInstalled()
    .lineages.find((item) => item.id === "example/connected");
  const lastModel = await marketplace.prepareLifecycle("renderer-2", {
    kind: "off",
    target: connected.lineage,
  });
  assert(lastModel.warnings.some((warning) => warning.includes("last connected model provider")));
  await marketplace.cancel("renderer-2", lastModel.token);
  // Replacing an ID keeps the same route string but creates a distinct, disconnected lineage.
  const replacementModel = await marketplace.prepareLocalSelection(
    "renderer-2",
    join(profile, "connected.jaiplugin"),
    false,
  );
  assert(
    replacementModel.plugins.some((item) => item.previous && item.lineage === connected.lineage),
  );
  assert(
    replacementModel.plugins.some((item) => item.current && item.lineage !== connected.lineage),
  );
  assert(
    replacementModel.warnings.some((warning) => warning.includes("last connected model provider")),
  );
  await marketplace.cancel("renderer-2", replacementModel.token);
  const old = ledger.read();
  connectedIds.add("disconnected");
  const reviewBoth = await marketplace.prepareLifecycle("renderer-2", {
    kind: "off",
    target: connected.lineage,
  });
  assert(!reviewBoth.warnings.some((warning) => warning.includes("last connected model provider")));
  await runtime.underLifecycleLock(async () => {
    connectedIds.delete("disconnected");
  });
  await assert.rejects(
    marketplace.approve("renderer-2", reviewBoth.token),
    /Model connections changed since review/,
  );
  assert.deepEqual(ledger.read(), old);
  assert.equal(ledger.journal(), null);
  connectedIds.add("disconnected");
  const duringCommit = await marketplace.prepareLifecycle("renderer-2", {
    kind: "off",
    target: connected.lineage,
  });
  disconnectOnWithdraw = true;
  await assert.rejects(
    marketplace.approve("renderer-2", duringCommit.token),
    /Model connections changed since review/,
  );
  assert.deepEqual(ledger.read(), old);
  assert.equal(ledger.journal(), null);
  disconnectOnWithdraw = false;
  connectedIds.add("disconnected");
  const unchanged = await marketplace.prepareLifecycle("renderer-2", {
    kind: "off",
    target: connected.lineage,
  });
  const done = await marketplace.approve("renderer-2", unchanged.token);
  assert.equal(done.lineages.find((item) => item.lineage === connected.lineage).desired, "off");
});
