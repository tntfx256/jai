import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPlugin } from "@jai/plugin-store/archive";
import { InstalledLedger } from "@jai/plugin-store/ledger";
import { initializeTrust } from "@jai/plugin-store/trust";
import { approvalDigest, prepareInstallation, prepareRemoval } from "@jai/plugin-store/planner";
import { ManagedFiles } from "@jai/plugin-store/managed-files";
import { InstalledRuntime } from "../src/installed-runtime.ts";
import { InstallSettings } from "../src/install-settings.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { fixture, fixtureFiles, namespace, options } from "../../plugin-store/test/fixtures.mjs";

const text = (value) => typeof value === "string";
const method = { args: text, result: text };

test("a verified archive activates through the real installer and process host, with a coherent admission barrier and durable settings", async (t) => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-installed-runtime-")));
  const root = generateKeyPairSync("ed25519");
  const ledger = new InstalledLedger(profile, initializeTrust(root.publicKey));
  const settingsDb = new DatabaseSync(join(profile, "core-settings.sqlite"));
  const settings = new InstallSettings(settingsDb);
  const admission = [];
  const publications = [];
  const runtime = new InstalledRuntime({
    ledger,
    settings,
    launcher: nodeLauncher(fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url))),
    admission: options,
    policy: {
      outbound: () => new Map([["context.echo", method]]),
      services: () => new Map(),
      onStatus: () => {},
    },
    environment: (cwd) => ({ HOME: cwd, TMPDIR: cwd }),
    holdAdmission: (held) => admission.push(held),
    publish: (state, values, ready) => {
      assert.equal(admission.at(-1), true);
      publications.push({ state, values, ready });
    },
    withdraw: () => {},
    authorizeJournal: () => {},
    onUnavailable: (id) => assert.fail(`unexpected unavailable ${id}`),
  });
  t.after(async () => {
    const managed = new ManagedFiles(profile);
    for (const lineage of ledger.read().lineages)
      for (const version of [lineage.current, lineage.previous])
        if (version) await managed.removeVersion(lineage.lineage, version.sha256);
    await runtime.close();
    settingsDb.close();
    await rm(profile, { recursive: true, force: true });
  });
  const context = () => ({
    installed: ledger.read(),
    trust: ledger.trust(),
    settings: settings.snapshot(),
    root: root.publicKey,
    now: Date.now(),
    admission: options,
  });
  await runtime.initialize();
  assert.equal(admission.at(-1), false);
  assert.deepEqual(publications.at(-1).ready, []);
  const files = fixtureFiles(fixture());
  files.set(
    `${namespace}/entry.mjs`,
    Buffer.from(
      `export function activate() { return { version:1, hostMethods:[], methods:{ "context.echo": { args:v=>typeof v==="string", result:v=>typeof v==="string", run:v=>v } } }; }`,
    ),
  );
  const bytes = await buildPlugin(files, options);
  const plan = await prepareInstallation(context(), [{ source: "local-copy", bytes }]);
  await assert.rejects(runtime.apply(plan, "wrong"), /approval/);
  await runtime.apply(plan, approvalDigest(plan));
  assert.equal(ledger.journal(), null);
  const lineage = ledger.read().lineages[0];
  assert.equal(publications.at(-1).ready[0].principal, lineage.lineage);
  assert.equal(runtime.supervisor.status(lineage.id), "ready");
  const lease = runtime.supervisor.acquire(lineage.id);
  const authority = { chatId: "chat", ownerChatId: "chat", turnId: "turn", permissions: new Set() };
  assert.equal(await lease.call("context.echo", "fixture", authority), "fixture");
  lease.release();
  await runtime.changeSetting(settings.snapshot().revision, {
    key: "choice:context",
    before: null,
    after: `${lineage.lineage}:example@1`,
  });
  assert.equal(publications.at(-1).values.values["choice:context"], `${lineage.lineage}:example@1`);
  await assert.rejects(
    runtime.changeSetting(settings.snapshot().revision, {
      key: "choice:context",
      before: `${lineage.lineage}:example@1`,
      after: "untrusted:fake@9",
    }),
    /not declared/,
  );
  const removal = prepareRemoval(context(), lineage.lineage);
  await runtime.apply(removal, approvalDigest(removal));
  assert.deepEqual(publications.at(-1).ready, []);
  assert.equal(admission.at(-1), false);
  assert.equal(runtime.supervisor.status(lineage.id), "off");
});
