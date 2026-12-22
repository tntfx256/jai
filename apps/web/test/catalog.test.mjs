import { buildSite } from "../src/site.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile, access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { buildPlugin, inspectPlugin } from "@jai/plugin-store/archive";
import { digest } from "@jai/plugin-store/json";
import { keyId, signDocument } from "@jai/plugin-store/trust";
import { signPublisherArtifact } from "@jai/plugin-store/publisher";
import { artifactPath, metadataPath, publisherProofPath } from "@jai/plugin-api/marketplace-paths";
import { buildCatalog } from "../src/catalog.ts";
import { renderPages } from "../src/pages.ts";
import {
  fixture as pluginFixture,
  fixtureFiles,
  namespace,
  options,
  json,
} from "../../../packages/plugin-store/test/fixtures.mjs";
import { isOfficialPublisher, parseOfficialPublisher } from "../src/official-publisher.ts";

async function signedFixture(
  t,
  { publisherId = "example", lineageId = "example", publisherName = "Example" } = {},
) {
  const temp = await mkdtemp(join(tmpdir(), "jai-site-catalog-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const input = join(temp, "signed");
  const output = join(temp, "site");
  const now = Date.now();
  const validity = {
    issuedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  };
  const root = generateKeyPairSync("ed25519");
  const delegate = generateKeyPairSync("ed25519");
  const publisher = generateKeyPairSync("ed25519");
  const identity = {
    publisherId,
    lineageId,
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
    json({ format: 1, root: rootId, epoch: 1, sequence: 1, decisions: [], ...validity }),
    delegate.privateKey,
  );
  const manifest = pluginFixture();
  Object.assign(manifest.extensions[namespace], {
    id: `${publisherId}/context`,
    publisher: publisherName,
  });
  const plugin = await buildPlugin(fixtureFiles(manifest), options);
  const details = await inspectPlugin(plugin, options);
  const write = async (path, body) => {
    const destination = join(input, path.slice(1));
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, body);
  };
  async function signedEntry(kind, id, bytes, manifestSha256) {
    const entry = {
      kind,
      id,
      version: "1.0.0",
      sha256: digest(bytes),
      size: bytes.length,
      manifestSha256,
      publisher: publisherName,
      identity,
      proof: { policy: "ed25519", sha256: "0".repeat(64) },
    };
    const proof = signPublisherArtifact(entry, publisher.privateKey);
    entry.proof.sha256 = digest(proof);
    await write(artifactPath(entry), bytes);
    await write(publisherProofPath(entry), proof);
    return entry;
  }
  const entry = await signedEntry("plugin", details.manifest.id, plugin, details.manifestSha256);
  const pack = json({
    format: 1,
    source: "marketplace",
    id: `${publisherId}/setup`,
    version: "1.0.0",
    label: "Setup",
    line: "One plugin",
    members: [{ id: entry.id, version: entry.version, sha256: entry.sha256, identity }],
    choices: [{ kind: "context", member: entry.id, tag: "example@1" }],
    settings: [],
  });
  const packEntry = await signedEntry("pack", `${publisherId}/setup`, pack, digest(pack));
  const index = signDocument(
    "index",
    json({
      format: 1,
      root: rootId,
      epoch: 1,
      sequence: 1,
      entries: [entry, packEntry],
      revocations: { epoch: 1, sequence: 1, sha256: digest(revocations.bytes) },
      ...validity,
    }),
    delegate.privateKey,
  );
  for (const [kind, value] of Object.entries({ delegation, index, revocations })) {
    await write(metadataPath(kind, "json"), value.bytes);
    await write(metadataPath(kind, "sig"), value.signature);
  }
  return {
    input,
    output,
    root: root.publicKey,
    now,
    admission: options,
    mode: "fixture",
    entry,
    packEntry,
    plugin,
    identity,
  };
}

test("the site build verifies each signed artifact and pack member, and serves the exact same bytes as the installer", async (t) => {
  const fixture = await signedFixture(t);
  const listings = await buildCatalog(fixture);
  assert.deepEqual(
    listings.map((item) => item.kind),
    ["plugin", "pack"],
  );
  assert.deepEqual(
    await readFile(join(fixture.output, artifactPath(fixture.entry).slice(1))),
    fixture.plugin,
  );
  assert.deepEqual(
    await readFile(join(fixture.output, metadataPath("index", "json").slice(1))),
    await readFile(join(fixture.input, metadataPath("index", "json").slice(1))),
  );
  const pages = renderPages(listings, "fixture");
  const page = pages.get(`/marketplace/packs/${fixture.packEntry.id}/`);
  assert.ok(page.includes(`href="${artifactPath(fixture.packEntry)}" download`));
  assert.ok(page.includes(`href="${artifactPath(fixture.entry)}" download`));
  assert.ok(page.includes(`href="${publisherProofPath(fixture.entry)}" download`));
  assert.ok(page.includes(`href="${publisherProofPath(fixture.packEntry)}" download`));
  for (const kind of ["index", "delegation", "revocations"])
    for (const extension of ["json", "sig"])
      assert.ok(page.includes(`href="${metadataPath(kind, extension)}" download`));
  assert.ok(page.includes("Import Plugin"));
});

test("the built site carries the 404 page", async (t) => {
  const fixture = await signedFixture(t);
  await buildSite(fixture);
  assert.deepEqual(
    await readFile(join(fixture.output, "404.html")),
    await readFile(new URL("../404.html", import.meta.url)),
  );
});

test("tampered package or publisher proof fails before the site output is created", async (t) => {
  const fixture = await signedFixture(t);
  const bytes = Buffer.from(fixture.plugin);
  bytes[10] ^= 1;
  await writeFile(join(fixture.input, artifactPath(fixture.entry).slice(1)), bytes);
  await assert.rejects(buildCatalog(fixture), /hash|size/);
  await assert.rejects(access(fixture.output));
});

test("the built static header rules serve metadata, immutable packages and private robots policy", async (t) => {
  const { createServer } = await import("node:http");
  const fixture = await signedFixture(t);
  await buildCatalog(fixture);
  const rules = (await readFile(join(fixture.output, "_headers"), "utf8"))
    .trim()
    .split(/\n\n+/)
    .map((block) => {
      const [path, ...lines] = block.split("\n");
      return {
        path,
        headers: Object.fromEntries(
          lines.map((line) => {
            const colon = line.indexOf(":");
            return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
          }),
        ),
      };
    });
  const paths = new Set([
    metadataPath("index", "json"),
    metadataPath("index", "sig"),
    artifactPath(fixture.entry),
    publisherProofPath(fixture.entry),
    "/robots.txt",
  ]);
  const server = createServer(async (req, res) => {
    if (!paths.has(req.url)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const headers = Object.assign(
      {},
      ...rules
        .filter(({ path }) =>
          path.endsWith("*") ? req.url.startsWith(path.slice(0, -1)) : req.url === path,
        )
        .map(({ headers }) => headers),
    );
    res.writeHead(200, headers);
    res.end(await readFile(join(fixture.output, req.url.slice(1))));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const path of paths) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-security-policy"), /default-src 'none'/);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
    if (path.startsWith("/store/v1/")) {
      assert.equal(
        response.headers.get("cache-control"),
        path.includes("/packages/") || path.includes("/proofs/")
          ? "public, max-age=31536000, immutable"
          : "public, max-age=60, must-revalidate",
      );
      assert.equal(
        response.headers.get("content-type"),
        path.endsWith(".json") ? "application/json; charset=utf-8" : "application/octet-stream",
      );
    }
    const body = await response.arrayBuffer();
    assert.ok(body.byteLength > 0);
    if (path === "/robots.txt") assert.match(Buffer.from(body).toString(), /Disallow: \//);
  }
  assert.equal((await fetch(origin + "/store/v1/")).status, 404);
});

// Every page that shows a publisher label: the result rows, both detail badges, the pack member and the publisher page.
function labelledPages(listings, publisherId) {
  const pages = renderPages(listings, "fixture");
  return [
    "/marketplace/",
    `/marketplace/${publisherId}/context/`,
    `/marketplace/packs/${publisherId}/setup/`,
    `/marketplace/publishers/${publisherId}/`,
  ].map((path) => pages.get(path));
}
const labels = (page) => page.match(/By JAI|Unverified publisher/g) ?? [];

test("a listing is By JAI only when its verified identity matches the pinned ID, lineage and key", async (t) => {
  const fixture = await signedFixture(t, {
    publisherId: "jai",
    lineageId: "release",
    publisherName: "JAI",
  });
  const pin = { id: "jai", lineage: "release", keyIds: [fixture.identity.keyId] };
  const cases = [
    { name: "matching identity", officialPublisher: pin, official: true },
    { name: "no pinned identity", officialPublisher: undefined, official: false },
    { name: "another publisher ID", officialPublisher: { ...pin, id: "other" }, official: false },
    {
      name: "another key",
      officialPublisher: { ...pin, keyIds: ["a".repeat(64)] },
      official: false,
    },
    { name: "another lineage", officialPublisher: { ...pin, lineage: "other" }, official: false },
  ];
  for (const [i, { name, officialPublisher, official }] of cases.entries()) {
    const listings = await buildCatalog({
      ...fixture,
      output: `${fixture.output}-${i}`,
      officialPublisher,
    });
    assert.deepEqual(
      listings.map((item) => item.official),
      [official, official],
      name,
    );
    const [market, plugin, pack, publisher] = labelledPages(listings, "jai");
    for (const page of [market, plugin, pack, publisher]) {
      assert.ok(labels(page).length, name);
      assert.deepEqual(
        [...new Set(labels(page))],
        [official ? "By JAI" : "Unverified publisher"],
        name,
      );
    }
    for (const page of [plugin, pack, publisher])
      assert.equal(page.includes("This does not mean the code was audited."), official, name);
    assert.ok(plugin.includes("Runs with your access"), name);
  }
});

test("a publisher name of JAI does not make another publisher's listing By JAI", async (t) => {
  const fixture = await signedFixture(t, { publisherName: "JAI" });
  const listings = await buildCatalog({
    ...fixture,
    officialPublisher: { id: "jai", lineage: "example", keyIds: [fixture.identity.keyId] },
  });
  for (const page of labelledPages(listings, "example"))
    assert.deepEqual([...new Set(labels(page))], ["Unverified publisher"]);
});

test("a publisher page or a version group with one unmatched listing is not By JAI", async (t) => {
  const fixture = await signedFixture(t, { publisherId: "jai", publisherName: "JAI" });
  const [plugin, pack] = await buildCatalog({
    ...fixture,
    officialPublisher: { id: "jai", lineage: "example", keyIds: [fixture.identity.keyId] },
  });
  const older = structuredClone(plugin);
  older.entry.version = "0.9.0";
  older.official = false;
  const [market, detail, packPage, publisher] = labelledPages([plugin, older, pack], "jai");
  assert.ok(publisher.includes('<span class="badge">Unverified publisher</span>'));
  assert.ok(publisher.includes("Publisher identity has not been verified"));
  assert.ok(detail.includes('<span class="badge">Unverified publisher</span>'));
  assert.ok(!detail.includes("This does not mean the code was audited."));
  // The plugin's row covers both versions; the pack's row and its pinned member still match.
  assert.ok(market.includes("JAI · Unverified publisher"));
  assert.ok(market.includes("JAI · By JAI"));
  assert.ok(packPage.includes("JAI · Chat context · By JAI"));
});

test("only an Ed25519 identity can match the pinned publisher", () => {
  const pin = { id: "jai", lineage: "release", keyIds: ["a".repeat(64)] };
  const identity = { publisherId: "jai", lineageId: "release", keyId: "a".repeat(64) };
  assert.equal(isOfficialPublisher(pin, { ...identity, policy: "ed25519" }), true);
  assert.equal(isOfficialPublisher(pin, { ...identity, policy: "other" }), false);
});

test("the pinned publisher file is read strictly", () => {
  const good = { id: "jai", lineage: "release", keyIds: ["a".repeat(64)] };
  assert.deepEqual(parseOfficialPublisher(json(good)), good);
  for (const bad of [
    null,
    [],
    { ...good, extra: true },
    { ...good, id: "" },
    { ...good, lineage: 1 },
    { ...good, keyIds: [] },
    { ...good, keyIds: "a".repeat(64) },
    { ...good, keyIds: ["A".repeat(64)] },
    { ...good, keyIds: Array(9).fill("a".repeat(64)) },
  ])
    assert.throws(() => parseOfficialPublisher(json(bad)), /official publisher/);
  assert.throws(() => parseOfficialPublisher(Buffer.from('{"id":"a","id":"jai"}')), /Duplicate/);
});

test("the pinned publisher covers every JAI entry in the committed catalog", async () => {
  const pin = parseOfficialPublisher(
    await readFile(new URL("../official-publisher.json", import.meta.url)),
  );
  const index = JSON.parse(
    await readFile(new URL("../catalog/store/v1/index.json", import.meta.url), "utf8"),
  );
  const own = index.entries.filter((entry) => entry.identity.publisherId === "jai");
  assert.ok(own.length > 0);
  for (const entry of own) assert.equal(isOfficialPublisher(pin, entry.identity), true, entry.id);
});
