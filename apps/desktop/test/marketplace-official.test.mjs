import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { marketplaceHost, publisherCatalog, signer } from "./fixtures/publisher-catalog.mjs";

const labels = (items) => items.map((item) => item.official);

/** One pack with one plugin, seen on every surface: rows, review sheet and installed list. */
async function surfaces(t, by, pinned, extra) {
  const catalog = publisherCatalog();
  const plugin = await catalog.plugin(by, "context");
  const pack = catalog.pack(by, "setup", [plugin]);
  catalog.publish([plugin, pack]);
  const host = await marketplaceHost(catalog, pinned, extra);
  t.after(host.close);
  const rows = (await host.marketplace.refresh(true)).catalog;
  const review = await host.prepare(pack);
  const installed = await host.approve(review);
  return {
    host,
    seen: {
      rows: labels(rows),
      reviewPlugins: labels(review.plugins),
      reviewPacks: labels(review.packs),
      members: labels(review.packs[0].members),
      installed: labels(installed.lineages),
      installedPacks: labels(installed.packs),
    },
  };
}
const every = (official) => ({
  rows: [official, official],
  reviewPlugins: [official],
  reviewPacks: [official],
  members: [official],
  installed: [official],
  installedPacks: [official],
});

test("the pinned publisher ID, lineage and key label a signed package on every surface", async (t) => {
  const jai = signer();
  const { host, seen } = await surfaces(t, jai, jai);
  assert.deepEqual(seen, every(true));
  // A removal shows the version that is installed, so the sheet keeps its label.
  const [{ lineage }] = host.marketplace.listInstalled().packs.map((pack) => ({
    lineage: pack.key,
  }));
  const removal = await host.marketplace.prepareLifecycle("renderer", {
    kind: "remove-pack",
    target: lineage,
  });
  assert.deepEqual(labels(removal.plugins), [true]);
  assert.deepEqual(labels(removal.packs), [true]);
});

const pinned = signer();
for (const [name, by, pin] of [
  ["the name JAI under another publisher ID", signer("example", "release", pinned.keys), pinned],
  ["the official ID with a key that is not pinned", signer("jai", "release"), pinned],
  ["the pinned key under another lineage", signer("jai", "other", pinned.keys), pinned],
  ["a host with no official publisher", pinned, null],
])
  test(`${name} stays unverified`, async (t) => {
    // Only a run from source installs a `jai/` package that is not JAI's own.
    const { seen } = await surfaces(t, by, pin, { unsignedJaiNames: true });
    assert.deepEqual(seen, every(false));
  });

test("a local copy of an official archive stays unverified", async (t) => {
  const jai = signer();
  const catalog = publisherCatalog();
  const plugin = await catalog.plugin(jai, "context");
  catalog.publish([plugin]);
  const host = await marketplaceHost(catalog, jai, { unsignedJaiNames: true });
  t.after(host.close);
  assert.deepEqual(labels((await host.marketplace.refresh(true)).catalog), [true]);
  const archive = join(host.profile, "copy.jaiplugin");
  await writeFile(archive, plugin.bytes);
  const review = await host.marketplace.prepareLocalSelection("renderer", archive, false);
  assert.equal(review.plugins[0].source, "local-copy");
  assert.equal(review.plugins[0].hash, plugin.entry.sha256);
  assert.deepEqual(labels(review.plugins), [false]);
  assert.deepEqual(labels((await host.approve(review)).lineages), [false]);
});

test("a revoked package loses the label, installed and in its pack", async (t) => {
  const jai = signer();
  const catalog = publisherCatalog();
  const plugin = await catalog.plugin(jai, "context");
  const pack = catalog.pack(jai, "setup", [plugin]);
  catalog.publish([plugin, pack]);
  const host = await marketplaceHost(catalog, jai);
  t.after(host.close);
  await host.marketplace.refresh(true);
  await host.approve(await host.prepare(pack));
  const { id, version, sha256 } = plugin.entry;
  catalog.publish(
    [plugin, pack],
    [{ target: { kind: "version", id, version, sha256 }, action: "revoke", reason: "Fixture" }],
  );
  const rows = (await host.marketplace.refresh(true)).catalog;
  assert.equal(rows.find((row) => row.kind === "plugin").official, false);
  const installed = host.marketplace.listInstalled();
  assert.deepEqual(labels(installed.lineages), [false]);
  assert.deepEqual(labels(installed.packs), [false]);
});

test("after a verified key change the installed copy keeps the label, the catalogue row does not", async (t) => {
  const jai = signer();
  const next = signer();
  const catalog = publisherCatalog();
  const first = await catalog.plugin(jai, "context");
  const firstPack = catalog.pack(jai, "setup", [first]);
  catalog.publish([first, firstPack]);
  const host = await marketplaceHost(catalog, jai);
  t.after(host.close);
  await host.marketplace.refresh(true);
  await host.approve(await host.prepare(firstPack));

  const second = await catalog.plugin(next, "context", { version: "2.0.0", previous: jai });
  const secondPack = catalog.pack(next, "setup", [second], { version: "2.0.0", previous: jai });
  catalog.publish([second, secondPack]);
  const refreshed = await host.marketplace.refresh(true);
  assert.deepEqual(labels(refreshed.catalog), [false, false]);
  assert.deepEqual(labels(refreshed.updates.map((update) => update.entry)), [false, false]);
  const review = await host.prepare(secondPack);
  assert.equal(review.plugins[0].rotated, true);
  assert.deepEqual(labels(review.plugins), [true]);
  assert.deepEqual(labels(review.packs), [true]);
  assert.deepEqual(labels(review.packs[0].members), [true]);
  const installed = await host.approve(review);
  assert.deepEqual(labels(installed.lineages), [true]);
  assert.deepEqual(labels(installed.packs), [true]);
});

test("a revoked earlier key no longer carries the label to the key it handed over to", async (t) => {
  const jai = signer();
  const next = signer();
  const catalog = publisherCatalog();
  const first = await catalog.plugin(jai, "context");
  const firstPack = catalog.pack(jai, "setup", [first]);
  catalog.publish([first, firstPack]);
  const host = await marketplaceHost(catalog, jai);
  t.after(host.close);
  await host.marketplace.refresh(true);
  await host.approve(await host.prepare(firstPack));
  const second = await catalog.plugin(next, "context", { version: "2.0.0", previous: jai });
  const secondPack = catalog.pack(next, "setup", [second], { version: "2.0.0", previous: jai });
  catalog.publish([second, secondPack]);
  await host.marketplace.refresh(true);
  await host.approve(await host.prepare(secondPack));
  assert.deepEqual(labels(host.marketplace.listInstalled().lineages), [true]);
  assert.deepEqual(labels(host.marketplace.listInstalled().packs), [true]);

  catalog.publish(
    [second, secondPack],
    [{ target: { kind: "key", keyId: jai.identity.keyId }, action: "revoke", reason: "Fixture" }],
  );
  await host.marketplace.refresh(true);
  const installed = host.marketplace.listInstalled();
  // The package itself is not withdrawn: it is signed by the new key.
  assert.notEqual(installed.lineages[0].status, "revoked");
  assert.equal(installed.lineages[0].withdrawalReason, null);
  assert.equal(installed.packs[0].withdrawalReason, null);
  assert.deepEqual(labels(installed.lineages), [false]);
  assert.deepEqual(labels(installed.packs), [false]);
  const review = await host.marketplace.prepareLifecycle("renderer", {
    kind: "remove-pack",
    target: installed.packs[0].key,
  });
  assert.deepEqual(labels(review.plugins), [false]);
  assert.deepEqual(labels(review.packs), [false]);
  assert.deepEqual(labels(review.packs[0].members), [false]);
});

test("a revoked key in the middle of a chain breaks it: the pinned key before it vouches for nothing after it", async (t) => {
  const jai = signer();
  const middle = signer();
  const last = signer();
  const catalog = publisherCatalog();
  const host = await marketplaceHost(catalog, jai);
  t.after(host.close);
  const publish = async (by, version, previous) => {
    const plugin = await catalog.plugin(by, "context", { version, previous });
    const pack = catalog.pack(by, "setup", [plugin], { version, previous });
    catalog.publish([plugin, pack]);
    await host.marketplace.refresh(true);
    await host.approve(await host.prepare(pack));
    for (const kind of ["off", "on"]) {
      const target = host.marketplace.listInstalled().lineages[0].lineage;
      await host.approve(await host.marketplace.prepareLifecycle("renderer", { kind, target }));
    }
    return [plugin, pack];
  };
  await publish(jai, "1.0.0");
  await publish(middle, "2.0.0", jai);
  const current = await publish(last, "3.0.0", middle);
  assert.deepEqual(labels(host.marketplace.listInstalled().lineages), [true]);

  catalog.publish(current, [
    { target: { kind: "key", keyId: middle.identity.keyId }, action: "revoke", reason: "Fixture" },
  ]);
  await host.marketplace.refresh(true);
  const installed = host.marketplace.listInstalled();
  assert.deepEqual(labels(installed.lineages), [false]);
  assert.deepEqual(labels(installed.packs), [false]);
});
