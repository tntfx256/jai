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
import { fixtureFiles, options, json } from "../../../packages/plugin-store/test/fixtures.mjs";

async function signedFixture(t) {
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
    publisherId: "example",
    lineageId: "example",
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
  const plugin = await buildPlugin(fixtureFiles(), options);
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
      publisher: "Example",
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
    id: "example/setup",
    version: "1.0.0",
    label: "Setup",
    line: "One plugin",
    members: [{ id: entry.id, version: entry.version, sha256: entry.sha256, identity }],
    choices: [{ kind: "context", member: entry.id, tag: "example@1" }],
    settings: [],
  });
  const packEntry = await signedEntry("pack", "example/setup", pack, digest(pack));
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
