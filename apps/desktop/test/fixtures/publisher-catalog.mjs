import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPlugin, inspectPlugin } from "@jai/plugin-store/archive";
import { digest } from "@jai/plugin-store/json";
import { InstalledLedger } from "@jai/plugin-store/ledger";
import { ManagedFiles } from "@jai/plugin-store/managed-files";
import { signPublisherArtifact, signPublisherContinuity } from "@jai/plugin-store/publisher";
import { initializeTrust, keyId, signDocument } from "@jai/plugin-store/trust";
import {
  artifactPath,
  continuityProofPath,
  metadataPath,
  publisherProofPath,
} from "@jai/plugin-api/marketplace-paths";
import { InstalledRuntime } from "@jai/plugin-host/installed-runtime";
import { InstallSettings } from "@jai/plugin-host/install-settings";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import {
  fixture,
  fixtureFiles,
  json,
  namespace,
  options,
} from "../../../../packages/plugin-store/test/fixtures.mjs";
import { PluginMarketplace } from "../../src/plugin-marketplace.ts";
import { isOfficialPublisher } from "../../src/marketplace-config.ts";

const publicKey = (key) => key.export({ format: "der", type: "spki" }).toString("base64");

/** A signer as the catalogue sees one. Every package it signs says its publisher is "JAI". */
export function signer(publisherId = "jai", lineageId = "release", keys) {
  const pair = keys ?? generateKeyPairSync("ed25519");
  return {
    keys: pair,
    identity: {
      publisherId,
      lineageId,
      policy: "ed25519",
      keyId: keyId(pair.publicKey),
      publicKey: publicKey(pair.publicKey),
    },
  };
}

/** A small signed Marketplace served from memory. Keys are made for each run and nothing leaves the process. */
export function publisherCatalog() {
  const root = generateKeyPairSync("ed25519");
  const delegate = generateKeyPairSync("ed25519");
  const rootId = keyId(root.publicKey);
  const files = new Map();
  const validity = () => ({
    issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });
  const serve = (kind, document) => {
    files.set(metadataPath(kind, "json"), document.bytes);
    files.set(metadataPath(kind, "sig"), document.signature);
  };
  serve(
    "delegation",
    signDocument(
      "delegation",
      json({
        format: 1,
        root: rootId,
        epoch: 1,
        key: publicKey(delegate.publicKey),
        keyId: keyId(delegate.publicKey),
        scope: ["index", "revocations"],
        revokedKeyIds: [],
        ...validity(),
      }),
      root.privateKey,
    ),
  );
  function artifact(
    kind,
    by,
    name,
    version,
    bytes,
    manifestSha256,
    { previous, publisher = "JAI" },
  ) {
    const entry = {
      kind,
      id: `${by.identity.publisherId}/${name}`,
      version,
      sha256: digest(bytes),
      size: bytes.length,
      manifestSha256,
      publisher,
      identity: by.identity,
      proof: { policy: "ed25519", sha256: "0".repeat(64) },
    };
    const proof = signPublisherArtifact(entry, by.keys.privateKey);
    entry.proof.sha256 = digest(proof);
    if (previous) {
      const transition = signPublisherContinuity(
        previous.identity,
        entry,
        previous.keys.privateKey,
        by.keys.privateKey,
      );
      entry.proof.continuitySha256 = digest(transition);
      files.set(continuityProofPath(entry), transition);
    }
    files.set(artifactPath(entry), bytes);
    files.set(publisherProofPath(entry), proof);
    return entry;
  }
  let sequence = 0;
  return {
    root: root.publicKey,
    async plugin(by, name, settings = {}) {
      const {
        version = "1.0.0",
        label = "Context",
        line = "Chat context",
        publisher = "JAI",
        kind = "context",
        hosts = [],
        choices = kind === "context" ? [{ kind, tag: "example@1" }] : [],
        code = "export function activate() {return {version:1,hostMethods:[],methods:{}}}",
        // Any other field of the manifest.
        declares = {},
      } = settings;
      const manifest = fixture();
      manifest.name = name;
      manifest.version = version;
      Object.assign(manifest.extensions[namespace], {
        id: `${by.identity.publisherId}/${name}`,
        version,
        label,
        line,
        publisher,
        kinds: [kind],
        choices,
        hosts,
        ...declares,
      });
      const content = fixtureFiles(manifest);
      content.set(`${namespace}/entry.mjs`, Buffer.from(code));
      const bytes = await buildPlugin(content, options);
      const inspected = await inspectPlugin(bytes, options);
      return {
        entry: artifact("plugin", by, name, version, bytes, inspected.manifestSha256, settings),
        bytes,
      };
    },
    pack(by, name, members, settings = {}) {
      const { version = "1.0.0", label = "Setup" } = settings;
      const bytes = json({
        format: 1,
        source: "marketplace",
        id: `${by.identity.publisherId}/${name}`,
        version,
        label,
        line: "A fixture pack",
        members: members.map(({ entry: { id, version, sha256, identity } }) => ({
          id,
          version,
          sha256,
          identity,
        })),
        choices: [],
        settings: [],
      });
      return {
        entry: artifact("pack", by, name, version, bytes, digest(bytes), settings),
        bytes,
      };
    },
    publish(listed, decisions = []) {
      sequence++;
      const revocations = signDocument(
        "revocations",
        json({ format: 1, root: rootId, epoch: 1, sequence, decisions, ...validity() }),
        delegate.privateKey,
      );
      serve("revocations", revocations);
      serve(
        "index",
        signDocument(
          "index",
          json({
            format: 1,
            root: rootId,
            epoch: 1,
            sequence,
            entries: listed.map((item) => item.entry),
            revocations: { epoch: 1, sequence, sha256: digest(revocations.bytes) },
            ...validity(),
          }),
          delegate.privateKey,
        ),
      );
    },
    fetch: async (url) => {
      const body = files.get(url.pathname);
      return body ? new Response(body) : new Response(null, { status: 404 });
    },
  };
}

/** The real Marketplace host over a temporary profile. `pinned` is the official signer, or null for none; `extra` are options of its own. */
export async function marketplaceHost(catalog, pinned, extra = {}) {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-official-label-")));
  const ledger = new InstalledLedger(profile, initializeTrust(catalog.root));
  const settingsDb = new DatabaseSync(join(profile, "settings.sqlite"));
  const runtime = new InstalledRuntime({
    ledger,
    settings: new InstallSettings(settingsDb),
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission: options,
    policy: { outbound: () => new Map(), services: () => new Map(), onStatus() {} },
    environment: (cwd) => ({ HOME: cwd, TMPDIR: cwd }),
    holdAdmission: () => {},
    publish: () => {},
    withdraw: () => {},
    authorizeJournal: () => {},
    onUnavailable: () => {},
    ...(extra.developerLog ? { developerLog: extra.developerLog } : {}),
  });
  const config = pinned && {
    officialPublisher: {
      id: pinned.identity.publisherId,
      lineage: pinned.identity.lineageId,
      keyIds: [pinned.identity.keyId],
    },
  };
  const marketplace = new PluginMarketplace({
    ledger,
    runtime,
    root: catalog.root,
    origin: new URL("https://marketplace.example"),
    admission: options,
    fetch: catalog.fetch,
    ...(config
      ? {
          official: (identity, predecessors) => isOfficialPublisher(config, identity, predecessors),
        }
      : {}),
    ...extra,
  });
  await runtime.initialize();
  return {
    profile,
    marketplace,
    prepare: ({ entry: { kind, id, version, sha256 } }) =>
      marketplace.prepareCatalog("renderer", { kind, id, version, sha256 }),
    approve: (review) => marketplace.approve("renderer", review.token),
    async close() {
      marketplace.close();
      const managed = new ManagedFiles(profile);
      for (const lineage of ledger.read().lineages)
        for (const version of [lineage.current, lineage.previous])
          if (version) await managed.removeVersion(lineage.lineage, version.sha256);
      await runtime.close();
      settingsDb.close();
      await rm(profile, { recursive: true, force: true });
    },
  };
}
