import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { InstalledLedger, newLineage } from "../src/ledger.ts";
import { MarketplaceRefresh } from "../src/refresh.ts";
import { admitManifest } from "../src/manifest.ts";
import { digest } from "../src/json.ts";
import {
  assertNotRevoked,
  initializeTrust,
  keyId,
  signDocument,
  trustRevision,
} from "../src/trust.ts";
import { fixture, json, options } from "./fixtures.mjs";

test("poll schedule, persisted first-observed update delay and independent revocation refresh", async () => {
  const profile = await realpath(await mkdtemp(join(tmpdir(), "jai-refresh-test-")));
  const root = generateKeyPairSync("ed25519");
  const delegate = generateKeyPairSync("ed25519");
  const publisher = generateKeyPairSync("ed25519");
  const master = keyId(root.publicKey);
  let now = Date.parse("2026-12-20T00:00:00.000Z");
  const start = now;
  const dates = {
    issuedAt: new Date(start).toISOString(),
    expiresAt: new Date(start + 6 * 86_400_000).toISOString(),
  };
  const identity = {
    publisherId: "example",
    lineageId: "example",
    keyId: keyId(publisher.publicKey),
    publicKey: publisher.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    policy: "ed25519",
  };
  const entry = {
    kind: "plugin",
    id: "example/context",
    version: "1.0.0",
    sha256: "a".repeat(64),
    size: 100,
    manifestSha256: "b".repeat(64),
    identity,
    publisher: "Example",
    proof: { policy: "ed25519", sha256: "c".repeat(64) },
  };
  const updated = { ...entry, version: "2.0.0", sha256: "d".repeat(64) };
  const packEntry = { ...entry, kind: "pack", id: "example/setup", sha256: "e".repeat(64) };
  const packUpdate = { ...packEntry, version: "2.0.0", sha256: "f".repeat(64) };
  const deleg = signDocument(
    "delegation",
    json({
      format: 1,
      root: master,
      epoch: 1,
      key: delegate.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      keyId: keyId(delegate.publicKey),
      scope: ["index", "revocations"],
      revokedKeyIds: [],
      ...dates,
    }),
    root.privateKey,
  );
  const first = signDocument(
    "revocations",
    json({ format: 1, root: master, epoch: 1, sequence: 1, decisions: [], ...dates }),
    delegate.privateKey,
  );
  const index = signDocument(
    "index",
    json({
      format: 1,
      root: master,
      epoch: 1,
      sequence: 1,
      revocations: { epoch: 1, sequence: 1, sha256: digest(first.bytes) },
      entries: [entry, updated, packEntry, packUpdate],
      ...dates,
    }),
    delegate.privateKey,
  );
  let revocations = first;
  let indexUnavailable = false;
  const calls = [];
  const origin = new URL("https://marketplace.example.test");
  const fetch = async (url) => {
    assert.equal(url.origin, origin.origin);
    calls.push(url.pathname);
    const [name, extension] = url.pathname.split("/").at(-1).split(".");
    if (name === "index" && indexUnavailable) return new Response(null, { status: 503 });
    const doc = { delegation: deleg, revocations, index }[name];
    return new Response(extension === "json" ? doc.bytes : doc.signature);
  };
  const ledger = new InstalledLedger(profile, initializeTrust(root.publicKey));
  try {
    // Polling tests use an installed ledger snapshot; lifecycle tests exercise actual files and consent.
    const old = ledger.read();
    const lineage = newLineage();
    const version = {
      version: entry.version,
      sha256: entry.sha256,
      source: "marketplace",
      entry,
      manifest: admitManifest(json(fixture()), options).manifest,
      installedAt: start,
      inventory: [],
    };
    const next = {
      revision: 1,
      packs: [
        {
          key: newLineage(),
          status: "installed",
          entry: packEntry,
          pack: {
            format: 1,
            source: "marketplace",
            id: packEntry.id,
            version: packEntry.version,
            label: "Pack",
            line: "Pack",
            members: [{ id: entry.id, version: entry.version, sha256: entry.sha256, identity }],
            choices: [],
            settings: [],
          },
          baseline: {},
          prior: {},
        },
      ],
      lineages: [
        {
          lineage,
          id: entry.id,
          identity,
          current: version,
          previous: null,
          desired: "on",
          status: "active",
          owners: ["user"],
          approvalHash: entry.sha256,
          retained: true,
        },
      ],
    };
    const journal = {
      id: newLineage(),
      phase: "intent",
      trustRevision: trustRevision(ledger.trust()),
      old,
      next,
      oldSettings: { revision: "0", values: {} },
      settings: [],
      staged: [],
      retire: [],
    };
    ledger.begin(journal);
    ledger.commit({
      ...journal,
      phase: "settings",
      committedSettings: { revision: "1", values: {} },
    });
    ledger.clear(journal.id);
    let reconciled = 0;
    const config = {
      origin,
      root: root.publicKey,
      fetch,
      now: () => now,
      underAdmissionBarrier: async (fn) => fn(),
      reconcileTrust: async () => {
        reconciled++;
      },
    };
    let service = new MarketplaceRefresh(ledger, config);
    let result = await service.refresh();
    assert.equal(result.updates[0].badge, false);
    assert.equal(result.updates[0].firstObserved, start);
    assert.equal(result.updates[1].kind, "pack");
    assert.equal(result.updates[1].badge, false);
    assert.equal(calls.filter((path) => path.startsWith("/store/v1/index")).length, 2);
    now += 60 * 60 * 1000;
    await service.refresh();
    assert.equal(calls.length, 6);
    now += 10 * 60 * 60 * 1000;
    result = await service.refresh();
    assert.equal(result.updates[0].badge, false);
    assert.equal(calls.filter((path) => path.startsWith("/store/v1/index")).length, 2);
    now += 60 * 60 * 1000 - 1;
    result = await service.refresh();
    assert(result.updates.every((item) => !item.badge));
    now += 1;
    service = new MarketplaceRefresh(ledger, config); // restart preserves first-observed time
    result = await service.refresh();
    assert.equal(result.updates[0].badge, true);
    assert.equal(result.updates[1].badge, true);
    assert.equal(result.updates[1].firstObserved, start);
    assert.equal(result.updates[0].firstObserved, start);
    revocations = signDocument(
      "revocations",
      json({
        format: 1,
        root: master,
        epoch: 1,
        sequence: 2,
        decisions: [
          {
            target: {
              kind: "version",
              id: updated.id,
              version: updated.version,
              sha256: updated.sha256,
            },
            action: "revoke",
            reason: "Fixture withdrawn",
          },
        ],
        ...dates,
      }),
      delegate.privateKey,
    );
    indexUnavailable = true;
    result = await service.refresh(true);
    assert.match(result.indexError, /download failed/);
    assert.equal(result.updates.length, 0);
    assert.throws(() => assertNotRevoked(ledger.trust(), updated), /withdrawn/);
    assert.ok(reconciled >= 3);
  } finally {
    ledger.close();
    await rm(profile, { recursive: true, force: true });
  }
});
