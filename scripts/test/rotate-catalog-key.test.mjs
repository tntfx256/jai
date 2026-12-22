import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, createPrivateKey } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
  chmod,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { metadataPath } from "../../packages/plugin-api/src/marketplace-paths.ts";
import { digest } from "../../packages/plugin-store/src/json.ts";
import { InstalledLedger } from "../../packages/plugin-store/src/ledger.ts";
import { MarketplaceRefresh } from "../../packages/plugin-store/src/refresh.ts";
import {
  assertKnownArtifact,
  initializeTrust,
  keyId,
  signDocument,
} from "../../packages/plugin-store/src/trust.ts";
import { acceptMarketplaceMetadata } from "../../packages/plugin-store/src/verify.ts";
import { assertMatchesLive } from "../rotate-catalog-key.mjs";

const script = fileURLToPath(new URL("../rotate-catalog-key.mjs", import.meta.url));
const KINDS = ["delegation", "revocations", "index"];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const json = (value) => Buffer.from(JSON.stringify(value));
const spki = (key) => key.export({ format: "der", type: "spki" }).toString("base64");
const file = (catalog, kind, extension) => join(catalog, metadataPath(kind, extension).slice(1));

async function load(catalog) {
  const set = {};
  for (const kind of KINDS)
    set[kind] = {
      bytes: await readFile(file(catalog, kind, "json")),
      signature: await readFile(file(catalog, kind, "sig")),
    };
  return set;
}
const value = (document) => JSON.parse(document.bytes);

/** A catalog signed with throwaway keys. Ages are in days before now. */
async function fixture(t, { delegationAge = 1, delegationDays = 30, indexAge = 1 } = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "catalog-rotate-test-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = generateKeyPairSync("ed25519");
  const delegate = generateKeyPairSync("ed25519");
  const publisher = generateKeyPairSync("ed25519");
  const master = join(base, "master.pem");
  await writeFile(master, root.privateKey.export({ format: "pem", type: "pkcs8" }), {
    mode: 0o600,
  });
  const now = Date.now();
  const dates = (age, days) => ({
    issuedAt: new Date(now - age * DAY).toISOString(),
    expiresAt: new Date(now - age * DAY + days * DAY).toISOString(),
  });
  const identity = {
    publisherId: "example",
    lineageId: "example",
    keyId: keyId(publisher.publicKey),
    publicKey: spki(publisher.publicKey),
    policy: "ed25519",
  };
  const entry = (version, hash) => ({
    kind: "plugin",
    id: "example/context",
    version,
    sha256: hash.repeat(64),
    size: 100,
    manifestSha256: "b".repeat(64),
    identity,
    publisher: "Example",
    proof: { policy: "ed25519", sha256: "c".repeat(64) },
  });
  const installed = entry("1.0.0", "a");
  const revoked = entry("0.9.0", "d");
  const sign = (kind, data, key) => signDocument(kind, json(data), key);
  const delegation = sign(
    "delegation",
    {
      format: 1,
      root: keyId(root.publicKey),
      epoch: 1,
      key: spki(delegate.publicKey),
      keyId: keyId(delegate.publicKey),
      scope: ["index", "revocations"],
      revokedKeyIds: [],
      ...dates(delegationAge, delegationDays),
    },
    root.privateKey,
  );
  const revocations = sign(
    "revocations",
    {
      format: 1,
      root: keyId(root.publicKey),
      epoch: 1,
      sequence: 4,
      decisions: [
        {
          target: { kind: "version", id: revoked.id, version: "0.9.0", sha256: revoked.sha256 },
          action: "revoke",
          reason: "bad release",
        },
      ],
      ...dates(indexAge, 7),
    },
    delegate.privateKey,
  );
  const index = sign(
    "index",
    {
      format: 1,
      root: keyId(root.publicKey),
      epoch: 1,
      sequence: 4,
      revocations: { epoch: 1, sequence: 4, sha256: digest(revocations.bytes) },
      entries: [installed, revoked],
      ...dates(indexAge, 7),
    },
    delegate.privateKey,
  );
  const catalog = join(base, "catalog");
  await mkdir(join(catalog, "store/v1/packages"), { recursive: true });
  await writeFile(join(catalog, "store/v1/packages/kept"), "package");
  await writeFile(
    join(catalog, "root-public.pem"),
    root.publicKey.export({ format: "pem", type: "spki" }),
  );
  for (const [kind, document] of Object.entries({ delegation, revocations, index })) {
    await writeFile(file(catalog, kind, "json"), document.bytes);
    await writeFile(file(catalog, kind, "sig"), document.signature);
  }
  return { base, catalog, master, root, delegate, publisher, installed, now };
}

function run(args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
}
function rotate({ base, master, catalog }, name = "1", extra = []) {
  const keys = join(base, "keys-" + name);
  const output = join(base, "out-" + name);
  const result = run([master, catalog, keys, output, "--offline", ...extra]);
  return { ...result, keys, output };
}

test("new and existing installs accept the new set and keep what they knew", async (t) => {
  const setup = await fixture(t);
  const done = rotate(setup);
  assert.equal(done.status, 0, done.stderr);
  const before = await load(setup.catalog);
  const after = await load(done.output);
  const root = setup.root.publicKey;
  const at = Date.now();
  const seen = acceptMarketplaceMetadata(root, initializeTrust(root), before, at);
  const fresh = acceptMarketplaceMetadata(root, initializeTrust(root), after, at);
  const moved = acceptMarketplaceMetadata(root, seen.state, after, at);
  assert.equal(fresh.index.epoch, 2);
  assert.equal(moved.index.sequence, 5);
  assert.equal(value(after.revocations).sequence, 5);
  assert.deepEqual(value(after.delegation).revokedKeyIds, [keyId(setup.delegate.publicKey)]);
  assert.deepEqual(moved.state.decisions, seen.state.decisions);
  assert.deepEqual(moved.state.versions, seen.state.versions);
  const installed = seen.index.entries[0];
  assertKnownArtifact(moved.state, installed, at);
  assert.throws(
    () => acceptMarketplaceMetadata(root, moved.state, before, at),
    /rollback or root mismatch/,
  );
  assert.ok(done.stdout.includes(digest(after.delegation.bytes)));
  assert.ok(!done.stdout.includes("PRIVATE"));

  assert.equal((await stat(done.keys)).mode & 0o777, 0o700);
  assert.equal((await stat(join(done.keys, "index.pem"))).mode & 0o777, 0o600);
  const stored = createPrivateKey(await readFile(join(done.keys, "index.pem")));
  assert.equal(keyId(stored), value(after.delegation).keyId);
  assert.equal(
    keyId(createPublicKey(await readFile(join(done.keys, "master-public.pem")))),
    keyId(root),
  );

  const changed = [];
  for (const path of await readdir(setup.catalog, { recursive: true })) {
    if (!(await stat(join(setup.catalog, path))).isFile()) continue;
    const copy = await readFile(join(done.output, path));
    if (!copy.equals(await readFile(join(setup.catalog, path)))) changed.push(path);
  }
  assert.deepEqual(
    changed.sort(),
    KINDS.flatMap((kind) => ["json", "sig"].map((ext) => metadataPath(kind, ext).slice(1))).sort(),
  );
});

test("a running app moves to the new key and recovers from a half-deployed set", async (t) => {
  const setup = await fixture(t);
  const done = rotate(setup);
  assert.equal(done.status, 0, done.stderr);
  const before = await load(setup.catalog);
  const after = await load(done.output);
  let served = before;
  let now = Date.now();
  const profile = join(setup.base, "profile");
  await mkdir(profile, { mode: 0o700 });
  const root = setup.root.publicKey;
  let ledger = new InstalledLedger(profile, initializeTrust(root));
  t.after(() => ledger.close());
  const options = {
    origin: new URL("https://marketplace.example.test"),
    root,
    fetch: async (url) => {
      const [kind, extension] = url.pathname.split("/").at(-1).split(".");
      const document = served[kind];
      return new Response(extension === "json" ? document.bytes : document.signature);
    },
    now: () => now,
    underAdmissionBarrier: async (operation) => operation(),
    reconcileTrust: async () => {},
  };
  const service = new MarketplaceRefresh(ledger, options);
  const first = (await service.refresh()).index;
  assert.equal(first.epoch, 1);
  // Installed plugins are checked like this, with no clock.
  const installed = first.entries[0];
  const stillInstalled = () => assertKnownArtifact(ledger.trust(), installed);

  served = { ...before, delegation: after.delegation };
  await assert.rejects(service.refresh(true), /Invalid revocations signature/);
  stillInstalled();
  served = { ...after, index: before.index };
  const half = await service.refresh(true);
  assert.equal(half.index, null);
  assert.ok(half.indexError);
  stillInstalled();
  served = after;
  assert.equal((await service.refresh(true)).index.epoch, 2);
  stillInstalled();
  served = before;
  await assert.rejects(service.refresh(true), /rollback or root mismatch/);
  stillInstalled();

  // A restart reads the persisted state.
  ledger.close();
  ledger = new InstalledLedger(profile, initializeTrust(root));
  served = after;
  assert.equal((await new MarketplaceRefresh(ledger, options).refresh()).index.epoch, 2);

  // A revocation poll that meets the new set first shows no catalog until the next refresh.
  const second = join(setup.base, "profile-2");
  await mkdir(second, { mode: 0o700 });
  const other = new InstalledLedger(second, initializeTrust(root));
  t.after(() => other.close());
  const polling = new MarketplaceRefresh(other, options);
  served = before;
  now = Date.now();
  await polling.refresh();
  served = after;
  now += 4 * HOUR;
  assert.equal((await polling.refresh()).index, null);
  assertKnownArtifact(other.trust(), installed);
  assert.equal((await polling.refresh()).index.epoch, 2);
});

test("an expired set can still be replaced", async (t) => {
  for (const ages of [
    { delegationAge: 40, delegationDays: 45, indexAge: 10 },
    { delegationAge: 40, delegationDays: 38, indexAge: 10 },
    { delegationAge: 40, delegationDays: 30, indexAge: 8 },
  ]) {
    const setup = await fixture(t, ages);
    const done = rotate(setup);
    assert.equal(done.status, 0, done.stderr);
    const root = setup.root.publicKey;
    acceptMarketplaceMetadata(root, initializeTrust(root), await load(done.output), Date.now());
  }
});

test("a second rotation keeps both old keys retired", async (t) => {
  const setup = await fixture(t);
  const first = rotate(setup, "1", ["--days", "90"]);
  assert.equal(first.status, 0, first.stderr);
  const second = rotate({ ...setup, catalog: first.output }, "2");
  assert.equal(second.status, 0, second.stderr);
  const middle = value((await load(first.output)).delegation);
  const last = value((await load(second.output)).delegation);
  assert.equal(Date.parse(middle.expiresAt) - Date.parse(middle.issuedAt), 90 * DAY);
  assert.equal(last.epoch, 3);
  assert.deepEqual(last.revokedKeyIds, [keyId(setup.delegate.publicKey), middle.keyId]);
});

test("unsafe inputs are refused and write nothing", async (t) => {
  const setup = await fixture(t);
  const { base, catalog, master } = setup;
  const keys = join(base, "keys");
  const output = join(base, "out");
  const refused = async (args, message) => {
    const result = run(args);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, message);
    const names = await readdir(base);
    assert.ok(!names.includes("keys") && !names.includes("out") && !names.includes("out.partial"));
  };
  const args = [master, catalog, keys, output, "--offline"];

  const stranger = join(base, "stranger.pem");
  const other = generateKeyPairSync("ed25519").privateKey;
  await writeFile(stranger, other.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  await refused([stranger, ...args.slice(1)], /not the master key/);
  await chmod(master, 0o644);
  await refused(args, /only you can read/);
  await chmod(master, 0o600);
  for (const days of ["0", "367", "1.5"]) await refused([...args, "--days", days], /1 to 366/);
  await refused([master, catalog, keys, keys, "--offline"], /separate/);
  await refused([master, catalog, join(catalog, "keys"), output, "--offline"], /separate/);
  const repository = join(base, "repository");
  await mkdir(join(repository, "nested"), { recursive: true });
  await writeFile(join(repository, ".git"), "gitdir: elsewhere\n");
  await refused(
    [master, catalog, join(repository, "nested/keys"), output, "--offline"],
    /outside every Git repository/,
  );
  await mkdir(join(base, "existing"));
  await refused([master, catalog, keys, join(base, "existing"), "--offline"], /Already exists/);
  await refused([master, catalog, join(base, "existing"), output, "--offline"], /Already exists/);
  const leftover = join(base, "kept.partial");
  await mkdir(leftover);
  await refused([master, catalog, keys, join(base, "kept"), "--offline"], /Already exists/);
  assert.ok((await stat(leftover)).isDirectory());

  const signature = file(catalog, "revocations", "sig");
  const good = await readFile(signature);
  await writeFile(signature, Buffer.alloc(64));
  await refused(args, /revocations signature is invalid/);
  await writeFile(signature, good);

  // A catalog whose index key also signs a package.
  const set = await load(catalog);
  const index = value(set.index);
  index.entries[0].identity = {
    ...index.entries[0].identity,
    keyId: keyId(setup.delegate.publicKey),
    publicKey: spki(setup.delegate.publicKey),
  };
  const reused = signDocument("index", json(index), setup.delegate.privateKey);
  await writeFile(file(catalog, "index", "json"), reused.bytes);
  await writeFile(file(catalog, "index", "sig"), reused.signature);
  await refused(args, /also signs a catalog package/);
});

test("the live check compares all six files and follows no redirect", async (t) => {
  const { catalog } = await fixture(t);
  let change = () => undefined;
  const server = createServer(async (request, response) => {
    const override = change(request.url);
    if (override) return response.writeHead(...override).end();
    response.end(await readFile(join(catalog, request.url.slice(1))));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  await assertMatchesLive(origin, catalog);
  for (const kind of KINDS)
    for (const extension of ["json", "sig"]) {
      const target = metadataPath(kind, extension);
      change = (url) => (url === target ? [200] : undefined);
      await assert.rejects(assertMatchesLive(origin, catalog), /differs from the live site/);
    }
  change = () => [404];
  await assert.rejects(assertMatchesLive(origin, catalog), /differs from the live site/);
  change = (url) => (url.includes("?") ? undefined : [302, { Location: url + "?again" }]);
  await assert.rejects(assertMatchesLive(origin, catalog));
});
