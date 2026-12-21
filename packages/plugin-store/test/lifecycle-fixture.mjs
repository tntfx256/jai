import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildPlugin, inspectPlugin } from "../src/archive.ts";
import { InstalledLedger, newLineage } from "../src/ledger.ts";
import { InstallerLifecycle } from "../src/lifecycle.ts";
import { initializeTrust, trustRevision } from "../src/trust.ts";
import { fixtureFiles, options } from "./fixtures.mjs";

/** Durable stand-in for Core's settings transaction and supervisor contract. */
export class HostFixture {
  constructor(profile) {
    this.db = new DatabaseSync(join(profile, "host-fixture.sqlite"));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS effects (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS published (id TEXT PRIMARY KEY);
      INSERT OR IGNORE INTO settings VALUES (1, '{"revision":"0","values":{}}');
    `);
    this.held = false;
  }
  async holdAdmission() {
    this.held = true;
  }
  async releaseAdmission() {
    this.held = false;
  }
  async settings() {
    return JSON.parse(this.db.prepare("SELECT value FROM settings WHERE id=1").get().value);
  }
  settingsWrite(value) {
    this.db.prepare("UPDATE settings SET value=? WHERE id=1").run(JSON.stringify(value));
  }
  async settingsCommit(id) {
    const row = this.db.prepare("SELECT value FROM operations WHERE id=?").get(id);
    return row ? JSON.parse(row.value) : null;
  }
  async applySettings(id, revision, changes) {
    assert(this.held);
    const existing = await this.settingsCommit(id);
    if (existing) return existing;
    const old = await this.settings();
    assert.equal(old.revision, revision);
    const next = { revision: String(Number(old.revision) + 1), values: { ...old.values } };
    for (const change of changes) {
      assert.equal(old.values[change.key] ?? null, change.before);
      next.values[change.key] = change.after;
    }
    const commit = { snapshot: next, effects: ["settings-changed"], status: "applied" };
    this.db.exec("BEGIN");
    this.settingsWrite(next);
    this.db.prepare("INSERT INTO operations VALUES (?, ?)").run(id, JSON.stringify(commit));
    this.db.exec("COMMIT");
    return commit;
  }
  async revertSettings(id, revision, old) {
    assert(this.held);
    const current = await this.settings();
    assert.equal(current.revision, revision);
    const snapshot = { revision: String(Number(revision) + 1), values: old.values };
    const commit = { snapshot, effects: [], status: "reverted" };
    this.db.exec("BEGIN");
    this.settingsWrite(snapshot);
    this.db.prepare("UPDATE operations SET value=? WHERE id=?").run(JSON.stringify(commit), id);
    this.db.exec("COMMIT");
    return commit;
  }
  async runEffect(id, effect) {
    assert(this.held);
    this.db.prepare("INSERT OR IGNORE INTO effects VALUES (?)").run(id + ":" + effect);
  }
  async publish(id) {
    assert(this.held);
    this.db.prepare("INSERT OR IGNORE INTO published VALUES (?)").run(id);
  }
  async deactivate() {
    assert(this.held);
  }
  counts() {
    return {
      effects: this.db.prepare("SELECT COUNT(*) n FROM effects").get().n,
      published: this.db.prepare("SELECT COUNT(*) n FROM published").get().n,
    };
  }
  close() {
    this.db.close();
  }
}

export async function createFixture(profile, fault, existing = false) {
  const host = new HostFixture(profile);
  const ledger = new InstalledLedger(
    profile,
    existing ? undefined : initializeTrust(generateKeyPairSync("ed25519").publicKey),
  );
  const lifecycle = new InstallerLifecycle(ledger, host, options, async () => {}, fault);
  await lifecycle.initialize();
  return { host, ledger, lifecycle };
}
export async function installPlan({ ledger, host }) {
  const bytes = await buildPlugin(fixtureFiles(), options);
  const inspected = await inspectPlugin(bytes, options);
  const lineage = newLineage();
  const version = {
    version: inspected.manifest.version,
    sha256: inspected.sha256,
    manifest: inspected.manifest,
    inventory: inspected.inventory,
    source: "local-copy",
    installedAt: 0,
  };
  const next = {
    revision: 1,
    packs: [],
    lineages: [
      {
        lineage,
        id: inspected.manifest.id,
        identity: null,
        current: version,
        previous: null,
        desired: "on",
        status: "inactive",
        owners: ["user"],
        approvalHash: inspected.sha256,
        retained: true,
      },
    ],
  };
  return {
    oldRevision: 0,
    trustRevision: trustRevision(ledger.trust()),
    next,
    oldSettings: await host.settings(),
    settings: [{ key: "choice:context", before: null, after: lineage }],
    artifacts: [{ lineage, sha256: inspected.sha256, bytes }],
    retire: [],
  };
}
