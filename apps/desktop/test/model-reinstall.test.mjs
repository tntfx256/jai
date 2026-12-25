import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PICK_AGAIN } from "@jai/plugin-api/models";
import { pickOnlyPolicy } from "@jai/plugin-host/claims";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import { buildPlugin, readArchive } from "@jai/plugin-store/archive";
import { ManagedFiles } from "@jai/plugin-store/managed-files";
import { json, namespace } from "../../../packages/plugin-store/test/fixtures.mjs";
import { startReviewedInstalledCore } from "../src/reviewed-installed-core.ts";
import { publisherCatalog, signer } from "./fixtures/publisher-catalog.mjs";

// A new install of the same plugin ID. It takes the earlier one's claims over; the saved picks hold only for the same publisher.
// The provider is admitted by a review handed to the host, as a person's hand-written one would be.
const declares = {
  routes: ["sample"],
  operations: [{ id: "provider.send", effect: "reaches-others", default: "ask", overrides: {} }],
};
const review = (_binding, version) => ({
  kind: "generic",
  policy: pickOnlyPolicy(version.manifest.routes[0] ?? "none", "api-key"),
  accounts: [],
  routes: [],
});

async function setup(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-model-reinstall-")));
  const catalog = publisherCatalog();
  const profile = join(dir, "profile");
  const unavailable = [];
  const host = await startReviewedInstalledCore({
    profile,
    root: catalog.root,
    marketplaceOrigin: new URL("https://marketplace.example"),
    fetch: catalog.fetch,
    launcher: nodeLauncher(
      fileURLToPath(
        new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
      ),
    ),
    admission: { apiVersion: "1.2.0" },
    authorizeJournal() {},
    onUnavailable: (id) => unavailable.push(id),
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    models: {
      review,
      consent: () => ({
        allowed: false,
        backgroundConsent: false,
        billingConsent: false,
        automaticKeyBilling: false,
        incomingEmail: false,
      }),
      settingsAllowed: () => false,
    },
  });
  t.after(async () => {
    const lineages = host.ledger.read().lineages;
    await host.close();
    const managed = new ManagedFiles(profile);
    for (const { lineage, current, previous } of lineages)
      for (const version of [current, previous])
        if (version) await managed.removeVersion(lineage, version.sha256).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const approve = (plan) => host.marketplace.approve("renderer", plan.token);
  const lifecycle = async (kind, target) =>
    approve(await host.marketplace.prepareLifecycle("renderer", { kind, target }));
  const current = () => host.ledger.read().lineages.find((item) => item.current);
  return {
    host,
    catalog,
    unavailable,
    current,
    async install(item) {
      catalog.publish([item]);
      await host.marketplace.refresh(true);
      const { kind, id, version, sha256 } = item.entry;
      await approve(
        await host.marketplace.prepareCatalog("renderer", { kind, id, version, sha256 }),
      );
    },
    async file(bytes) {
      const path = join(dir, "plugin.jaiplugin");
      await writeFile(path, bytes);
      await approve(await host.marketplace.prepareLocalSelection("renderer", path, false));
    },
    async remove() {
      const { lineage } = current();
      await lifecycle("remove", lineage);
      await lifecycle("delete-data", lineage);
    },
    claims: (name = "sample") =>
      host.engine.db
        .prepare("SELECT principal FROM plugin_claims WHERE kind='provider' AND name=?")
        .all(name)
        .map((row) => row.principal),
  };
}

const provider = (jai, by, version = "1.0.0", { name = "model", source = "sample" } = {}) =>
  jai.catalog.plugin(by, name, {
    kind: "provider",
    version,
    choices: [],
    declares: { ...declares, routes: [source] },
  });

test("the same publisher keeps the saved picks after Delete Data; another publisher and a file do not", async (t) => {
  const jai = await setup(t);
  const theirs = signer("example");
  const first = await provider(jai, theirs);
  await jai.install(first);
  const chat = jai.host.engine.createChat().id;
  const pick = () => jai.host.engine.getChat(chat).preferredRoute;
  jai.host.engine.setPreferredRoute(chat, "sample:large");
  assert.deepEqual(jai.claims(), [jai.current().lineage]);

  const earlier = jai.current().lineage;
  await jai.remove();
  await jai.install(first);
  assert.notEqual(jai.current().lineage, earlier);
  // The claims moved to the new install, which before was refused for ever.
  assert.deepEqual(jai.claims(), [jai.current().lineage]);
  assert.equal(pick(), "sample:large");
  assert.deepEqual(jai.unavailable, []);

  // The same ID from a publisher with another key.
  await jai.remove();
  await jai.install(await provider(jai, signer("example"), "1.0.1"));
  assert.deepEqual(jai.claims(), [jai.current().lineage]);
  assert.equal(pick(), PICK_AGAIN);

  // A file has no proven maker, even with the same bytes.
  jai.host.engine.setPreferredRoute(chat, "sample:large");
  await jai.remove();
  await jai.file(first.bytes);
  assert.deepEqual(jai.claims(), [jai.current().lineage]);
  assert.equal(pick(), PICK_AGAIN);
  assert.deepEqual(jai.unavailable, []);
});

test("a name the same publisher no longer uses is asked for again, before anyone else can take it", async (t) => {
  const jai = await setup(t);
  const theirs = signer("example");
  await jai.install(await provider(jai, theirs));
  const chat = jai.host.engine.createChat().id;
  const pick = () => jai.host.engine.getChat(chat).preferredRoute;
  jai.host.engine.setPreferredRoute(chat, "sample:large");

  await jai.remove();
  await jai.install(await provider(jai, theirs, "1.0.1", { source: "renamed" }));
  assert.equal(pick(), PICK_AGAIN);
  assert.deepEqual(jai.claims(), []);

  // The name is free now: for a later install of this ID, and for another plugin ID.
  await jai.remove();
  await jai.install(await provider(jai, signer("example"), "1.0.2"));
  assert.deepEqual(jai.claims(), [jai.current().lineage]);
  assert.equal(pick(), PICK_AGAIN);
  await jai.remove();
  await jai.install(await provider(jai, signer("example"), "1.0.3", { source: "other" }));
  await jai.install(await provider(jai, signer("stranger"), "1.0.0", { name: "taker" }));
  assert.equal(jai.claims().length, 1);
  assert.equal(pick(), PICK_AGAIN);
  assert.deepEqual(jai.unavailable, []);
});

test("the claims and the saved picks change together, and the window is told afterwards", async (t) => {
  const jai = await setup(t);
  await jai.install(await provider(jai, signer("example")));
  const { engine } = jai.host;
  const chat = engine.createChat().id;
  engine.setPreferredRoute(chat, "sample:large");
  const earlier = jai.current().lineage;
  await jai.remove();
  const events = [];
  engine.on("change", (event) => {
    if (event.type === "preferredRoute") events.push(engine.db.isTransaction);
  });

  // The marking stops half way through the change.
  const mark = engine.markPicksAgain.bind(engine);
  engine.markPicksAgain = (sources) => {
    mark(sources);
    throw new Error("stopped here");
  };
  await jai.install(await provider(jai, signer("example"), "1.0.1"));
  assert.deepEqual(jai.unavailable, ["example/model"]);
  assert.deepEqual(jai.claims(), [earlier]);
  assert.equal(engine.getChat(chat).preferredRoute, "sample:large");
  assert.deepEqual(events, []);

  engine.markPicksAgain = mark;
  await jai.remove();
  await jai.install(await provider(jai, signer("example"), "1.0.2"));
  assert.equal(engine.getChat(chat).preferredRoute, PICK_AGAIN);
  assert.deepEqual(events, [false]);
});

test("a model plugin that calls itself jai/ without JAI's signature gets nothing", async (t) => {
  const jai = await setup(t);
  const item = await provider(jai, signer("example"));
  const files = new Map(await readArchive(item.bytes));
  const manifest = JSON.parse(files.get("plugin.json").toString("utf8"));
  const own = manifest.extensions[namespace];
  Object.assign(own, { id: "jai/model", apiVersion: "^1.2.0", model: { pays: "free" } });
  delete own.routes;
  delete own.accountPrefix;
  files.set("plugin.json", json(manifest));
  await assert.rejects(
    jai.file(await buildPlugin(files, { apiVersion: "1.2.0" })),
    /only plugins signed by JAI/,
  );
  assert.deepEqual(jai.host.ledger.read().lineages, []);
  assert.equal(jai.host.engine.db.prepare("SELECT 1 FROM plugin_claims").get(), undefined);
});

test("a stranger's model plugin still does not start", async (t) => {
  const jai = await setup(t);
  const item = await jai.catalog.plugin(signer("example"), "model", {
    kind: "provider",
    choices: [],
    declares: { ...declares, routes: [], apiVersion: "^1.2.0", model: { pays: "key" } },
  });
  await jai.install(item);
  assert.deepEqual(jai.unavailable, ["example/model"]);
  assert.equal(jai.host.transport.hasProviders(), false);
});
