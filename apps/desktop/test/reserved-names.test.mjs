import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import { buildPlugin, readArchive } from "@jai/plugin-store/archive";
import { ManagedFiles } from "@jai/plugin-store/managed-files";
import { buildNativeTool } from "../../../plugins/jai/build-native-tool.mjs";
import { json, namespace } from "../../../packages/plugin-store/test/fixtures.mjs";
import { startInstalledCore } from "../src/installed-core.ts";
import { isOfficialPublisher } from "../src/marketplace-config.ts";
import { publisherCatalog, signer } from "./fixtures/publisher-catalog.mjs";

// A `jai/` name opens JAI's own tool parts, so it needs JAI's signature: at install, at every start, and after Go Back.
const admission = { apiVersion: "1.0.0" };
const refused = /only plugins signed by JAI can have a name that starts with "jai\/"/;

/** `keyIds`: the publisher keys this JAI knows. */
async function setup(t, pinned = signer(), keyIds = [pinned.identity.keyId]) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-reserved-names-")));
  const catalog = publisherCatalog();
  const profile = join(dir, "profile");
  let host;
  t.after(async () => {
    const lineages = host?.ledger.read().lineages ?? [];
    await host?.close();
    // Installed versions are read-only on disk.
    const managed = new ManagedFiles(profile);
    for (const { lineage, current, previous } of lineages)
      for (const version of [current, previous])
        if (version) await managed.removeVersion(lineage, version.sha256).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return {
    catalog,
    pinned,
    /** Starts JAI on the same profile again: packaged, or run from source. */
    async open({ fromSource = false } = {}) {
      await host?.close();
      host = await startInstalledCore({
        profile,
        root: catalog.root,
        marketplaceOrigin: new URL("https://marketplace.example"),
        fetch: catalog.fetch,
        launcher: nodeLauncher(
          fileURLToPath(
            new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
          ),
        ),
        admission,
        official: (identity, predecessors) =>
          isOfficialPublisher(
            {
              officialPublisher: {
                id: pinned.identity.publisherId,
                lineage: pinned.identity.lineageId,
                keyIds,
              },
            },
            identity,
            predecessors,
          ),
        ...(fromSource ? { unsignedJaiNames: true } : {}),
        prepare: async () => ({}),
        policy: () => ({ outbound: () => new Map(), services: () => new Map(), onStatus() {} }),
        withdraw() {},
        authorizeJournal() {},
        onUnavailable() {},
      });
      return host;
    },
    async file(bytes, reuse) {
      const path = join(dir, `${Math.random()}.jaiplugin`);
      await writeFile(path, bytes);
      const review = await host.marketplace.prepareLocalSelection("renderer", path, false, reuse);
      return host.marketplace.approve("renderer", review.token);
    },
    async publish(...items) {
      catalog.publish(items);
      await host.marketplace.refresh(true);
    },
    async install({ entry: { kind, id, version, sha256 } }) {
      const review = await host.marketplace.prepareCatalog("renderer", {
        kind,
        id,
        version,
        sha256,
      });
      return host.marketplace.approve("renderer", review.token);
    },
  };
}
const state = (host) =>
  host.marketplace
    .listInstalled()
    .lineages.map(({ id, version, status, failure }) => [id, version, status, failure]);
const running = (host, id) => {
  const item = host.ledger.read().lineages.find((lineage) => lineage.id === id);
  return Boolean(item && host.runtime.bindingFor(item.lineage));
};
async function changed({ bytes }, change) {
  const files = new Map(await readArchive(bytes));
  const manifest = JSON.parse(files.get("plugin.json").toString("utf8"));
  change(manifest, manifest.extensions[namespace]);
  files.set("plugin.json", json(manifest));
  return buildPlugin(files, admission);
}

test("a file that calls itself jai/images is refused, and the same file from source installs", async (t) => {
  const jai = await setup(t);
  const { bytes } = await buildNativeTool("images");
  let host = await jai.open();
  await assert.rejects(jai.file(bytes), refused);
  assert.deepEqual(state(host), []);
  host = await jai.open({ fromSource: true });
  await jai.file(bytes);
  assert.equal(running(host, "jai/images"), true);
});

test("one an older JAI installed does not start, says why, and leaves the others running", async (t) => {
  const jai = await setup(t);
  const images = await buildNativeTool("images");
  const other = await jai.catalog.plugin(signer("example"), "context");
  let host = await jai.open({ fromSource: true });
  await jai.file(images.bytes);
  await jai.file(other.bytes);
  assert.equal(running(host, "jai/images"), true);
  host = await jai.open();
  const { version } = images.inspected.manifest;
  assert.deepEqual(state(host).sort(), [
    ["example/context", "1.0.0", "ready", null],
    ["jai/images", version, "unavailable", "reserved-name"],
  ]);
  assert.equal(running(host, "jai/images"), false);
  assert.throws(() => host.runtime.supervisor.acquire("jai/images"));
  // Nothing was removed: from source it works again.
  host = await jai.open({ fromSource: true });
  assert.equal(running(host, "jai/images"), true);
});

test("Go Back to an unsigned one does not start it", async (t) => {
  const jai = await setup(t);
  const images = await buildNativeTool("images");
  const newer = await changed(images, (manifest, own) => {
    manifest.version = own.version = "9.0.0";
  });
  let host = await jai.open({ fromSource: true });
  await jai.file(images.bytes);
  await jai.file(newer, host.ledger.read().lineages[0].lineage);
  host = await jai.open();
  const review = await host.marketplace.prepareLifecycle("renderer", { kind: "rollback" });
  await host.marketplace.approve("renderer", review.token);
  assert.deepEqual(state(host), [
    ["jai/images", images.inspected.manifest.version, "unavailable", "reserved-name"],
  ]);
});

test("JAI's own signed plugin runs, alone, in a pack and after its key changed", async (t) => {
  const jai = await setup(t);
  const next = signer();
  let host = await jai.open();
  const first = await jai.catalog.plugin(jai.pinned, "context");
  const pack = jai.catalog.pack(jai.pinned, "setup", [first]);
  await jai.publish(first, pack);
  await jai.install(pack);
  assert.equal(running(host, "jai/context"), true);
  const second = await jai.catalog.plugin(next, "context", {
    version: "2.0.0",
    previous: jai.pinned,
  });
  const secondPack = jai.catalog.pack(next, "setup", [second], {
    version: "2.0.0",
    previous: jai.pinned,
  });
  await jai.publish(second, secondPack);
  await jai.install(secondPack);
  host = await jai.open();
  assert.deepEqual(state(host), [["jai/context", "2.0.0", "ready", null]]);
});

test("when JAI's earlier key is revoked, what a later unpinned key signed stops and says why", async (t) => {
  const jai = await setup(t);
  const next = signer();
  const host = await jai.open();
  const first = await jai.catalog.plugin(jai.pinned, "context");
  await jai.publish(first);
  await jai.install(first);
  const second = await jai.catalog.plugin(next, "context", {
    version: "2.0.0",
    previous: jai.pinned,
  });
  await jai.publish(second);
  await jai.install(second);
  assert.equal(running(host, "jai/context"), true);
  jai.catalog.publish(
    [second],
    [
      {
        target: { kind: "key", keyId: jai.pinned.identity.keyId },
        action: "revoke",
        reason: "Fixture",
      },
    ],
  );
  await host.marketplace.refresh(true);
  assert.deepEqual(state(host), [["jai/context", "2.0.0", "unavailable", "reserved-name"]]);
});

test("a jai/ plugin signed with another key is refused, and so is a copy of a signed one", async (t) => {
  const jai = await setup(t);
  const host = await jai.open();
  const theirs = await jai.catalog.plugin(signer(), "context");
  await jai.publish(theirs);
  await assert.rejects(jai.install(theirs), refused);
  const own = await jai.catalog.plugin(jai.pinned, "context");
  await assert.rejects(jai.file(own.bytes), refused);
  assert.deepEqual(state(host), []);
});

test("a file with the bytes of the signed plugin that runs is refused, and the signed one keeps running", async (t) => {
  const jai = await setup(t);
  const host = await jai.open();
  const own = await jai.catalog.plugin(jai.pinned, "context");
  await jai.publish(own);
  await jai.install(own);
  await assert.rejects(jai.file(own.bytes), refused);
  assert.equal(host.ledger.read().lineages[0].current.source, "marketplace");
  assert.equal(running(host, "jai/context"), true);
});

test("a new JAI must still know the key its installed plugins were signed with", async (t) => {
  const old = signer();
  const current = signer();
  const keyIds = [old.identity.keyId];
  const jai = await setup(t, old, keyIds);
  let host = await jai.open();
  const own = await jai.catalog.plugin(old, "context");
  await jai.publish(own);
  await jai.install(own);
  keyIds.splice(0, 1, current.identity.keyId);
  host = await jai.open();
  assert.deepEqual(state(host), [["jai/context", "1.0.0", "unavailable", "reserved-name"]]);
  keyIds.push(old.identity.keyId);
  host = await jai.open();
  assert.equal(running(host, "jai/context"), true);
});

test("a refused plugin does not stop another one from being installed", async (t) => {
  const jai = await setup(t);
  await jai.open({ fromSource: true });
  await jai.file((await buildNativeTool("images")).bytes);
  const host = await jai.open();
  await jai.file((await jai.catalog.plugin(signer("example"), "context")).bytes);
  assert.equal(running(host, "example/context"), true);
});

test("one plugin is one part", async (t) => {
  const jai = await setup(t);
  const host = await jai.open();
  const other = await jai.catalog.plugin(signer("example"), "context");
  const both = await changed(other, (_manifest, own) => {
    own.kinds = ["context", "skills"];
  });
  await assert.rejects(jai.file(both), /2 parts \(context, skills\), and one plugin is one part/);
  assert.deepEqual(state(host), []);
});
