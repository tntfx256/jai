import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPlugin, inspectPlugin } from "@jai/plugin-store/archive";
import { InstalledLedger } from "@jai/plugin-store/ledger";
import { initializeTrust, keyId, signDocument, trustRevision } from "@jai/plugin-store/trust";
import { signPublisherArtifact } from "@jai/plugin-store/publisher";
import { digest } from "@jai/plugin-store/json";
import { ManagedFiles } from "@jai/plugin-store/managed-files";
import { artifactPath, publisherProofPath } from "@jai/plugin-api/marketplace-paths";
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
import { registerMarketplaceIpc } from "../src/plugin-marketplace-ipc.ts";
import { protectIpc } from "../src/trusted-ipc.ts";
import { isOfficialPublisher } from "../src/marketplace-config.ts";
import { InstallIntents } from "../src/plugin-install-intents.ts";

const bootstrap = fileURLToPath(
  new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
);

async function signedDownloads(directory, now) {
  const root = generateKeyPairSync("ed25519");
  const delegate = generateKeyPairSync("ed25519");
  const publisher = generateKeyPairSync("ed25519");
  const validity = {
    issuedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  };
  const identity = {
    publisherId: "example",
    lineageId: "example",
    policy: "ed25519",
    keyId: keyId(publisher.publicKey),
    publicKey: publisher.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const rootId = keyId(root.publicKey);
  const delegation = signDocument(
    "delegation",
    json({
      format: 1,
      root: rootId,
      epoch: 1,
      key: delegate.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      keyId: keyId(delegate.publicKey),
      scope: ["index", "revocations"],
      revokedKeyIds: [],
      ...validity,
    }),
    root.privateKey,
  );
  const revocations = signDocument(
    "revocations",
    json({
      format: 1,
      root: rootId,
      epoch: 1,
      sequence: 1,
      decisions: [],
      ...validity,
    }),
    delegate.privateKey,
  );

  async function artifact(kind, id, bytes, manifestSha256) {
    const entry = {
      kind,
      id,
      version: "1.0.0",
      sha256: digest(bytes),
      size: bytes.length,
      manifestSha256,
      publisher: "Example",
      identity,
      proof: { policy: "ed25519", sha256: "0".repeat(64) },
    };
    const publisherProof = signPublisherArtifact(entry, publisher.privateKey);
    entry.proof.sha256 = digest(publisherProof);
    const path = join(directory, basename(artifactPath(entry)));
    const proofPath = join(directory, basename(publisherProofPath(entry)));
    await writeFile(path, bytes);
    await writeFile(proofPath, publisherProof);
    return { entry, path, proofPath, bytes };
  }
  const plugins = [];
  for (const kind of ["context", "memory"]) {
    const manifest = fixture();
    manifest.name = kind;
    Object.assign(manifest.extensions[namespace], {
      id: "example/" + kind,
      kinds: [kind],
      choices: [{ kind, tag: kind === "memory" ? "learned@4" : "example@1" }],
    });
    const files = fixtureFiles(manifest);
    files.set(
      `${namespace}/entry.mjs`,
      Buffer.from("export function activate() {return {version:1,hostMethods:[],methods:{}}}"),
    );
    const bytes = await buildPlugin(files, options);
    const inspected = await inspectPlugin(bytes, options);
    plugins.push(await artifact("plugin", inspected.manifest.id, bytes, inspected.manifestSha256));
  }
  const packBytes = json({
    format: 1,
    source: "marketplace",
    id: "example/setup",
    version: "1.0.0",
    label: "Setup",
    line: "Two plugins",
    members: plugins.map(({ entry: { id, version, sha256, identity } }) => ({
      id,
      version,
      sha256,
      identity,
    })),
    choices: [{ kind: "context", member: "example/context", tag: "example@1" }],
    settings: [],
  });
  const pack = await artifact("pack", "example/setup", packBytes, digest(packBytes));
  async function metadata(sequence) {
    const folder = join(directory, String(sequence));
    await mkdir(folder);
    const index = signDocument(
      "index",
      json({
        format: 1,
        root: rootId,
        epoch: 1,
        sequence,
        entries: [...plugins, pack].map(({ entry }) => entry),
        revocations: { epoch: 1, sequence: 1, sha256: digest(revocations.bytes) },
        ...validity,
      }),
      delegate.privateKey,
    );
    const paths = [];
    for (const [kind, signed] of Object.entries({ delegation, revocations, index })) {
      for (const [extension, bytes] of [
        ["json", signed.bytes],
        ["sig", signed.signature],
      ]) {
        const path = join(folder, kind + "." + extension);
        await writeFile(path, bytes);
        paths.push(path);
      }
    }
    return paths;
  }
  return {
    root: root.publicKey,
    plugins,
    pack,
    initial: await metadata(1),
    newer: await metadata(2),
  };
}

test("native-selected complete signed downloads reach review and approval through the real offline IPC, never Local", async (t) => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-offline-import-")));
  const directory = join(profile, "downloads");
  await mkdir(directory);
  let now = Date.now();
  const fixture = await signedDownloads(directory, now);
  const ledger = new InstalledLedger(profile, initializeTrust(fixture.root));
  const settingsDb = new DatabaseSync(join(profile, "settings.sqlite"));
  const runtime = new InstalledRuntime({
    ledger,
    settings: new InstallSettings(settingsDb),
    launcher: nodeLauncher(bootstrap),
    admission: options,
    policy: { outbound: () => new Map(), services: () => new Map(), onStatus() {} },
    environment: (cwd) => ({ HOME: cwd, TMPDIR: cwd }),
    holdAdmission: () => {},
    publish: () => {},
    withdraw: () => {},
    authorizeJournal: () => {},
    onUnavailable: (id) => assert.fail(`unexpected unavailable ${id}`),
  });
  const marketplace = new PluginMarketplace({
    ledger,
    runtime,
    root: fixture.root,
    origin: new URL("https://offline.example"),
    admission: options,
    now: () => now,
    fetch: async () => assert.fail("offline import cannot use the network"),
    official: (identity, predecessors) => {
      const { publisherId: id, lineageId: lineage, keyId } = fixture.plugins[0].entry.identity;
      return isOfficialPublisher(
        { officialPublisher: { id, lineage, keyIds: [keyId] } },
        identity,
        predecessors,
      );
    },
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
  const documentUrl = "file:///fixture/renderer.html";
  const frame = { url: documentUrl };
  const contents = { mainFrame: frame, isDestroyed: () => false };
  const handlers = new Map();
  const ipc = protectIpc(
    {
      handle: (channel, fn) => handlers.set(channel, fn),
      removeHandler: (channel) => handlers.delete(channel),
      on() {},
    },
    () => contents,
    documentUrl,
  );
  let selection = null,
    session = "renderer-1";
  const [plugin, member] = fixture.plugins;
  const complete = [...fixture.initial, plugin.path, plugin.proofPath];
  const packFiles = [
    ...fixture.newer,
    ...fixture.plugins.flatMap((item) => [item.path, item.proofPath]),
    fixture.pack.path,
    fixture.pack.proofPath,
  ];
  registerMarketplaceIpc({
    ipc,
    marketplace,
    intents: new InstallIntents(),
    sessionFor: () => session,
    pickLocal: async () => plugin.path,
    pickOffline: async () => selection,
  });
  const invoke = (name, input) =>
    handlers.get("jai:marketplace-" + name)({ sender: contents, senderFrame: frame }, input);
  const importSigned = () =>
    invoke("local", { mode: "offline", linked: false, paths: ["/renderer/path/ignored"] });
  assert.equal(await importSigned(), null);
  const oldTrust = trustRevision(ledger.trust());
  const wrongProof = join(directory, "wrong.sig");
  await writeFile(wrongProof, randomBytes(64));
  const wrongArchive = join(directory, "wrong.jaiplugin");
  const tampered = Buffer.from(plugin.bytes);
  tampered[10] ^= 1;
  await writeFile(wrongArchive, tampered);
  const alias = join(directory, "link.jaiplugin");
  await symlink(plugin.path, alias);
  for (const [files, reason] of [
    [[plugin.path], /metadata|index|delegation/i],
    [[...fixture.initial, plugin.path], /signature is missing/i],
    [[...fixture.initial, plugin.path, wrongProof], /signature is missing/i],
    [[...fixture.initial, wrongArchive, plugin.proofPath], /does not match/i],
    [[...fixture.initial, alias, plugin.proofPath], /actual Marketplace files/i],
    [
      [...fixture.newer, plugin.path, plugin.proofPath, fixture.pack.path, fixture.pack.proofPath],
      /Missing or unexpected pack members/,
    ],
    [[...complete, wrongProof], /does not belong/i],
  ]) {
    selection = files;
    await assert.rejects(importSigned(), reason);
    assert.equal(trustRevision(ledger.trust()), oldTrust);
    assert.deepEqual(marketplace.listInstalled().lineages, []);
  }
  const forgedFolder = join(directory, "forged");
  await mkdir(forgedFolder);
  const forged = join(forgedFolder, "delegation.sig");
  await writeFile(forged, randomBytes(64));
  selection = complete.map((path) => (basename(path) === "delegation.sig" ? forged : path));
  await assert.rejects(importSigned(), /delegation signature/);
  assert.equal(trustRevision(ledger.trust()), oldTrust);

  selection = complete;
  const review = await importSigned();
  assert.equal(review.plugins[0].source, "marketplace");
  assert.equal(review.plugins[0].hash, plugin.entry.sha256);
  assert.equal(review.plugins[0].currentArtifact.keyId, plugin.entry.identity.keyId);
  assert.equal(
    review.plugins[0].currentArtifact.publisherLineageId,
    plugin.entry.identity.lineageId,
  );
  assert.equal(review.plugins[0].currentArtifact.publisherProofSha256, plugin.entry.proof.sha256);
  assert.equal(review.plugins[0].official, true);
  assert.deepEqual(marketplace.listInstalled().lineages, []);
  session = "renderer-other";
  await assert.rejects(invoke("approve", review.token), /expired/);
  session = "renderer-1";
  const installed = await invoke("approve", review.token);
  assert.equal(installed.lineages[0].status, "ready");
  assert.equal(installed.lineages[0].source, "marketplace");
  assert.equal(installed.lineages[0].hash, plugin.entry.sha256);
  assert.equal(installed.lineages[0].official, true);
  assert.equal((await invoke("list")).lineages[0].official, true);
  await assert.rejects(invoke("approve", review.token), /expired/);
  // Selecting the same signed archive as a plain local import proposes a distinct lineage.
  // The signed current installation is unchanged until a replacement sheet is approved.
  const replacement = await invoke("local", { mode: "archive", linked: false });
  assert.equal(replacement.plugins.length, 2);
  assert(replacement.warnings.some((warning) => warning.includes("replacement")));
  assert.equal(marketplace.listInstalled().lineages[0].source, "marketplace");
  // The same official bytes as a local copy are not labelled.
  const local = replacement.plugins.find((item) => item.current);
  assert.equal(local.source, "local-copy");
  assert.equal(local.official, false);
  await invoke("cancel", replacement.token);

  selection = packFiles;
  const packReview = await importSigned();
  assert.equal(packReview.packs[0].pack.source, "marketplace");
  assert.equal(packReview.packs[0].currentArtifact.sha256, fixture.pack.entry.sha256);
  assert.equal(packReview.packs[0].currentArtifact.keyId, fixture.pack.entry.identity.keyId);
  assert.deepEqual(
    packReview.packs[0].pins.map((pin) => pin.after),
    JSON.parse(fixture.pack.bytes).members,
  );
  const packed = await invoke("approve", packReview.token);
  assert.equal(packed.packs[0].status, "installed");
  assert.equal(packed.lineages.length, 2);
  assert.ok(
    packed.lineages.every((item) => item.source === "marketplace" && item.status === "ready"),
  );
  assert.ok(packed.lineages.find((item) => item.id === member.entry.id));
  const personal = join(directory, "personal.jaipack");
  await writeFile(
    personal,
    json({ ...JSON.parse(fixture.pack.bytes), source: "personal", id: "person/own-list" }),
  );
  selection = [...fixture.newer, plugin.path, plugin.proofPath, personal];
  await assert.rejects(importSigned(), /Missing or unexpected pack members/);
  selection = [
    ...fixture.newer,
    ...fixture.plugins.flatMap((item) => [item.path, item.proofPath]),
    personal,
  ];
  const personalReview = await importSigned();
  assert.equal(personalReview.personalList, true);
  assert.equal(personalReview.packs[0].pack.source, "personal");
  assert.equal(personalReview.packs[0].official, false);
  assert.ok(personalReview.packs[0].members.every((member) => member.official));
  assert.equal(personalReview.packs[0].currentArtifact.keyId, null);
  assert.match(personalReview.packs[0].currentArtifact.sha256, /^[a-f0-9]{64}$/);
  assert(personalReview.plugins.every((item) => item.source === "marketplace"));
  const personalInstalled = await invoke("approve", personalReview.token);
  assert.equal(personalInstalled.packs.length, 2);
  assert(personalInstalled.lineages.every((item) => item.source === "marketplace"));
  selection = complete; // earlier valid signature set must still respect the durable high-water mark.
  await assert.rejects(importSigned(), /rollback|older|sequence/i);
  selection = packFiles;
  now += 120_000;
  await assert.rejects(importSigned(), /expired|validity/i);
  assert.equal(marketplace.listInstalled().lineages.length, 2);
});
