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
import { initializeTrust, keyId, signDocument } from "@jai/plugin-store/trust";
import { digest } from "@jai/plugin-store/json";
import { ManagedFiles } from "@jai/plugin-store/managed-files";
import { InstalledRuntime } from "@jai/plugin-host/installed-runtime";
import { InstallSettings } from "@jai/plugin-host/install-settings";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import {
  fixture,
  fixtureFiles,
  json,
  namespace,
  options,
} from "../../../packages/plugin-store/test/fixtures.mjs";
import { PluginMarketplace } from "../src/plugin-marketplace.ts";

test("native local selection needs one exact renderer-bound review, and Off retains the approved package", async (t) => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-marketplace-review-")));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  let signedMetadata;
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
    onUnavailable: (id) => {
      assert.ok(signedMetadata && id === "example/disconnected", `unexpected unavailable ${id}`);
    },
  });
  const marketplace = new PluginMarketplace({
    ledger,
    runtime,
    root: publicKey,
    origin: new URL("https://marketplace.example"),
    admission: options,
    fetch: async (url) => {
      assert.ok(signedMetadata, "local import must stay offline");
      const [name, extension] = url.pathname.split("/").at(-1).split(".");
      const document = signedMetadata[name];
      return new Response(extension === "json" ? document.bytes : document.signature);
    },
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
  await runtime.withConnectionMutation(async () => {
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
  const deferred = Promise.withResolvers();
  const mutation = runtime.withConnectionMutation(() => deferred.promise);
  try {
    await assert.rejects(
      runtime.withConnectionMutation(async () => {}),
      /busy/,
    );
    await assert.rejects(marketplace.approve("renderer-2", unchanged.token), /busy/);
    await assert.rejects(
      marketplace.prepareLifecycle("renderer-2", { kind: "off", target: connected.lineage }),
      /busy/,
    );
  } finally {
    deferred.resolve();
    await mutation;
  }
  const readyReview = await marketplace.prepareLifecycle("renderer-2", {
    kind: "off",
    target: connected.lineage,
  });
  const approval = marketplace.approve("renderer-2", readyReview.token);
  await assert.rejects(
    runtime.withConnectionMutation(async () => {}),
    /busy/,
  );
  const done = await approval;
  assert.equal(done.lineages.find((item) => item.lineage === connected.lineage).desired, "off");

  // A real signed withdrawal must be accepted while an interactive connection mutation is pending.
  const other = done.lineages.find((item) => item.id === "example/disconnected");
  const delegate = generateKeyPairSync("ed25519");
  const now = Date.now();
  const dates = {
    issuedAt: new Date(now - 1_000).toISOString(),
    expiresAt: new Date(now + 600_000).toISOString(),
  };
  const root = keyId(publicKey);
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
    privateKey,
  );
  const revocations = signDocument(
    "revocations",
    json({
      format: 1,
      root,
      epoch: 1,
      sequence: 1,
      decisions: [
        {
          target: { kind: "version", id: other.id, version: other.version, sha256: other.hash },
          action: "revoke",
          reason: "Fixture withdrawal",
        },
      ],
      ...dates,
    }),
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
      entries: [],
      ...dates,
    }),
    delegate.privateKey,
  );
  signedMetadata = { delegation, revocations, index };
  const login = Promise.withResolvers();
  const pendingLogin = runtime.withConnectionMutation(() => login.promise);
  let timer;
  try {
    await Promise.race([
      marketplace.refresh(true),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("Revocation blocked behind sign-in")), 5_000);
      }),
    ]);
    assert.equal(
      marketplace.listInstalled().lineages.find((item) => item.lineage === other.lineage).status,
      "revoked",
    );
    assert.equal(runtime.bindingFor(other.lineage), undefined);
  } finally {
    clearTimeout(timer);
    login.resolve();
    await pendingLogin;
  }
});
