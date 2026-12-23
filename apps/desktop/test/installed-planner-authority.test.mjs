import assert from "node:assert/strict";
import { approvalDigest, prepareInstallation } from "@jai/plugin-store/planner";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildPlugin } from "@jai/plugin-store/archive";
import { ManagedFiles } from "@jai/plugin-store/managed-files";
import { nodeLauncher } from "@jai/plugin-host/node-launcher";
import { PlannerHostServices } from "@jai/plugin-host/planner-proxy";
import { startReviewedInstalledCore } from "../src/reviewed-installed-core.ts";
import { fixture, fixtureFiles, namespace } from "../../../packages/plugin-store/test/fixtures.mjs";

const bootstrap = fileURLToPath(
  new URL("../../../packages/plugin-host/src/node-bootstrap.ts", import.meta.url),
);
test("actual installed composition refuses an organizer without declared planner authority and closes stale Apply on lifecycle change", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-organizer-authority-")));
  const admission = { apiVersion: "1.0.0" };
  let admitted = 0;
  const root = generateKeyPairSync("ed25519").publicKey;
  const host = await startReviewedInstalledCore({
    profile: join(dir, "profile"),
    root,
    marketplaceOrigin: new URL("https://fixture.example"),
    fetch: async () => assert.fail("no external requests"),
    launcher: nodeLauncher(bootstrap),
    admission,
    authorizeJournal() {},
    onUnavailable() {},
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    models: {
      review: () => undefined,
      consent: () => ({
        allowed: false,
        billingConsent: false,
        backgroundConsent: false,
        automaticKeyBilling: false,
        incomingEmail: false,
      }),
      settingsAllowed: () => false,
    },
    planner: {
      services: new PlannerHostServices({
        accounts: async () => assert.fail("no account requests"),
        read: async () => assert.fail("no account reads"),
      }),
      authorize: () => {
        admitted++;
        return undefined;
      },
      approve: () => undefined,
    },
  });
  t.after(async () => {
    const lineages = host.ledger.read().lineages;
    await host.close();
    const files = new ManagedFiles(join(dir, "profile"));
    for (const lineage of lineages)
      for (const version of [lineage.current, lineage.previous])
        if (version) await files.removeVersion(lineage.lineage, version.sha256);
    await rm(dir, { recursive: true, force: true });
  });
  const build = async (id, ops) => {
    const raw = fixture();
    raw.name = id.split("/")[1];
    const declared = raw.extensions[namespace];
    Object.assign(declared, {
      id,
      label: raw.name,
      kinds: ["organizer"],
      choices: [],
      operations: ops,
      settings: [],
      where: "mac",
    });
    const files = fixtureFiles(raw);
    files.set(
      namespace + "/entry.mjs",
      Buffer.from("export const activate = () => ({version:1,hostMethods:[],methods:{}});"),
    );
    const path = join(dir, raw.name + ".jaiplugin");
    const bytes = await buildPlugin(files, admission);
    await writeFile(path, bytes);
    return { path, bytes };
  };
  const find = (id) => host.marketplace.listInstalled().lineages.find((item) => item.id === id);
  const install = async (id, ops) => {
    const { path } = await build(id, ops);
    const review = await host.marketplace.prepareLocalSelection("fixture-renderer", path, false);
    await host.marketplace.approve("fixture-renderer", review.token);
    return find(id);
  };
  await assert.rejects(
    install("fixture/forged", []),
    /JAI cannot use this plugin: fixture\/forged: a Planner plugin must declare/,
  );
  // One approved before that rule is still refused the Planner when it starts.
  const { bytes } = await build("fixture/forged", []);
  const plan = await prepareInstallation(
    {
      installed: host.ledger.read(),
      trust: host.ledger.trust(),
      settings: await host.runtime.settings(),
      root,
      now: Date.now(),
      admission,
    },
    [{ source: "local-copy", bytes }],
  );
  await host.runtime.apply(plan, approvalDigest(plan));
  const forged = find("fixture/forged");
  assert.equal(forged.status, "unavailable");
  assert.equal(host.organizer(forged.lineage), undefined);
  assert.equal(host.engine.planner, undefined);
  const valid = await install("fixture/planner", [
    { id: "planner.read", effect: "read", default: "ask", overrides: {} },
    { id: "planner.change", effect: "change", default: "ask", overrides: {} },
  ]);
  assert.equal(valid.status, "ready");
  assert.ok(host.engine.planner);
  const chat = host.engine.createChat("Fixture").id;
  const op = { op: "todo.create", title: "Synthetic" };
  const change = {
    v: 1,
    action: "create",
    kind: "todo",
    provider: "google",
    account: "fixture@example.test",
    container: "tasks",
    containerName: "Fixture",
    id: "fixture-item",
    key: "fixture-key",
    title: "Synthetic",
    day: "2026-01-01",
    zone: "UTC",
    after: { title: "Synthetic" },
    state: "asking",
    undoable: false,
  };
  host.engine.askPlannerCard(chat, null, op, change);
  const decisionId = host.engine.getChat(chat).decision.id;
  assert.equal(host.engine.plannerStore.byDecision(decisionId).state, "asking");
  for (const kind of ["off", "on"]) {
    const review = await host.marketplace.prepareLifecycle("fixture-renderer", {
      kind,
      target: valid.lineage,
    });
    await host.marketplace.approve("fixture-renderer", review.token);
  }
  assert.ok(host.engine.planner);
  const old = host.engine.plannerStore.byDecision(decisionId);
  assert.equal(old.state, "failed");
  assert.match(old.change.reason, /Planner plugin changed before approval/);
  assert.equal(host.engine.getChat(chat).decision, null);
  await assert.rejects(async () => host.engine.answerDecision(decisionId, 0), /already answered/);
  assert.equal(admitted, 0);
});
