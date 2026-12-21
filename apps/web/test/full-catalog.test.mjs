import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import test from "node:test";
import { artifactPath, metadataPath, publisherProofPath } from "@jai/plugin-api/marketplace-paths";
import { digest } from "@jai/plugin-store/json";
import { signPublisherArtifact } from "@jai/plugin-store/publisher";
import { keyId, signDocument } from "@jai/plugin-store/trust";
import { buildPublicPlugins } from "../../../plugins/jai/build-public-plugins.mjs";
import { officialPacks } from "../../../plugins/jai/official-packs.mjs";
import { buildSite } from "../src/site.ts";
import { renderPages } from "../src/pages.ts";

const json = (value) => Buffer.from(JSON.stringify(value));

test("all fifteen launch packages and both official packs build a fully signed fixture Marketplace", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "jai-full-marketplace-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, "signed");
  const output = join(directory, "site");
  const root = generateKeyPairSync("ed25519"),
    delegate = generateKeyPairSync("ed25519"),
    publisher = generateKeyPairSync("ed25519");
  const rootId = keyId(root.publicKey);
  const now = Date.now();
  const dates = {
    issuedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
  };
  const identity = {
    publisherId: "jai",
    lineageId: "fixture",
    policy: "ed25519",
    keyId: keyId(publisher.publicKey),
    publicKey: publisher.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const write = async (path, bytes) => {
    const filename = join(input, path.slice(1));
    await mkdir(dirname(filename), { recursive: true });
    await writeFile(filename, bytes);
  };
  const signEntry = async (kind, id, version, bytes, manifestSha256) => {
    const entry = {
      kind,
      id,
      version,
      sha256: digest(bytes),
      size: bytes.length,
      manifestSha256,
      publisher: "JAI",
      identity,
      proof: { policy: "ed25519", sha256: "0".repeat(64) },
    };
    const proof = signPublisherArtifact(entry, publisher.privateKey);
    entry.proof.sha256 = digest(proof);
    await write(artifactPath(entry), bytes);
    await write(publisherProofPath(entry), proof);
    return entry;
  };
  const admission = { apiVersion: "1.0.0" };
  const artifacts = await buildPublicPlugins(admission);
  const members = [];
  const entries = [];
  const reproducible = await buildPublicPlugins(admission);
  for (const [i, { bytes, inspected }] of artifacts.entries()) {
    assert.deepEqual(bytes, reproducible[i].bytes);
    const manifest = inspected.manifest;
    const entry = await signEntry(
      "plugin",
      manifest.id,
      manifest.version,
      bytes,
      inspected.manifestSha256,
    );
    members.push({ entry, manifest });
    entries.push(entry);
  }
  for (const { pack, bytes } of officialPacks(members))
    entries.push(await signEntry("pack", pack.id, pack.version, bytes, digest(bytes)));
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
      ...dates,
    }),
    root.privateKey,
  );
  const revocations = signDocument(
    "revocations",
    json({ format: 1, root: rootId, epoch: 1, sequence: 1, decisions: [], ...dates }),
    delegate.privateKey,
  );
  const index = signDocument(
    "index",
    json({
      format: 1,
      root: rootId,
      epoch: 1,
      sequence: 1,
      revocations: { epoch: 1, sequence: 1, sha256: digest(revocations.bytes) },
      entries,
      ...dates,
    }),
    delegate.privateKey,
  );
  for (const [kind, value] of Object.entries({ delegation, revocations, index })) {
    await write(metadataPath(kind, "json"), value.bytes);
    await write(metadataPath(kind, "sig"), value.signature);
  }
  const { listings, paths } = await buildSite({
    input,
    output,
    root: root.publicKey,
    now,
    admission,
    mode: "fixture",
  });
  assert.equal(listings.filter(({ kind }) => kind === "plugin").length, 15);
  assert.deepEqual(
    listings.filter(({ kind }) => kind === "pack").map(({ pack }) => pack.members.length),
    [7, 12],
  );
  assert.ok(listings.every(({ entry }) => !["jai/claude", "jai/antigravity"].includes(entry.id)));
  for (const entry of entries) {
    assert.equal(digest(await readFile(join(output, artifactPath(entry).slice(1)))), entry.sha256);
    const path = `/marketplace/${entry.kind === "pack" ? "packs/" : ""}${entry.id}/`;
    const page = await readFile(join(output, path.slice(1), "index.html"), "utf8");
    assert.ok(page.includes(entry.sha256));
    assert.ok(page.includes(artifactPath(entry)));
    assert.ok(
      page.includes(`jai://${entry.kind === "pack" ? "install-pack" : "install"}/${entry.id}`),
    );
    assert.ok(page.includes(publisherProofPath(entry)));
    assert.ok(page.includes("Unverified publisher"));
    assert.ok(page.includes('href="/marketplace/publishers/jai/"'));
  }
  assert.equal(paths.length, 24);
  assert.ok(paths.includes("/marketplace/publishers/jai/"));
  const plugin = structuredClone(listings.find(({ kind }) => kind === "plugin"));
  plugin.manifest.label = '<img src=x onerror="alert(1)">';
  plugin.standard.repository = "javascript:alert(1)";
  const unsafePage = renderPages([plugin], "fixture").get(`/marketplace/${plugin.entry.id}/`);
  assert.ok(unsafePage.includes("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"));
  assert.ok(!unsafePage.includes('href="javascript:'));
  assert.ok(!unsafePage.includes("<img src=x"));

  const rules = (await readFile(join(output, "_headers"), "utf8"))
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
  const files = new Set([
    ...paths,
    ...entries.flatMap((entry) => [artifactPath(entry), publisherProofPath(entry)]),
    ...["delegation", "index", "revocations"].flatMap((kind) => [
      metadataPath(kind, "json"),
      metadataPath(kind, "sig"),
    ]),
    "/assets/site.css",
    "/assets/tokens.css",
    "/assets/site.js",
    "/assets/bird.svg",
    "/robots.txt",
    ...["Light", "Regular", "Medium", "SemiBold"].map(
      (face) => `/assets/fonts/IBMPlexSansCondensed-${face}.otf`,
    ),
  ]);
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, "http://127.0.0.1").pathname;
    if (!files.has(path)) {
      response.writeHead(404).end();
      return;
    }
    const contentType = path.endsWith("/")
      ? "text/html; charset=utf-8"
      : path.endsWith(".css")
        ? "text/css"
        : path.endsWith(".js")
          ? "text/javascript"
          : path.endsWith(".svg")
            ? "image/svg+xml"
            : path.endsWith(".otf")
              ? "font/otf"
              : "text/plain";
    const headers = Object.assign(
      { "Content-Type": contentType },
      ...rules
        .filter(({ path: rule }) =>
          rule.endsWith("*") ? path.startsWith(rule.slice(0, -1)) : rule === path,
        )
        .map(({ headers }) => headers),
    );
    response.writeHead(200, headers);
    response.end(
      await readFile(join(output, path.slice(1), path.endsWith("/") ? "index.html" : "")),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const path of paths) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.match(response.headers.get("content-security-policy"), /script-src 'self'/);
    const page = await response.text();
    assert.match(page, /<meta name="robots" content="noindex,nofollow">/);
    assert.ok(!/<script(?! src=)/.test(page));
    for (const match of page.matchAll(/(?:href|src)="(\/[^"#?]*)[^" ]*"/g)) {
      assert.ok(files.has(match[1]), `${path} links to missing ${match[1]}`);
    }
  }
  for (const entry of entries) {
    const response = await fetch(origin + artifactPath(entry));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(digest(Buffer.from(await response.arrayBuffer())), entry.sha256);
  }
  const publisherPage = await fetch(origin + "/marketplace/publishers/jai/");
  assert.equal(publisherPage.status, 200);
  const publisherHtml = await publisherPage.text();
  assert.ok(publisherHtml.includes('href="/marketplace/jai/context/"'));
  assert.equal((await fetch(origin + "/publishers/jai/")).status, 404);
  assert.equal((await fetch(origin + "/marketplace/unknown/")).status, 404);
  if (process.env.JAI_WEB_PRODUCT_EVIDENCE_DIR) {
    const { checkProduct } = await import("./product-evidence.mjs");
    await checkProduct({
      origin,
      paths,
      entries,
      evidenceDir: process.env.JAI_WEB_PRODUCT_EVIDENCE_DIR,
      driver: process.env.JAI_WEB_PLAYWRIGHT_MODULE,
    });
  }
});
