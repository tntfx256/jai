import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer as httpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildPublicPlugins } from "../../../../plugins/jai/build-public-plugins.mjs";
import { officialPacks } from "../../../../plugins/jai/official-packs.mjs";
import { buildPlugin, inspectPlugin, readArchive } from "@jai/plugin-store/archive";
import { digest } from "@jai/plugin-store/json";
import { keyId, signDocument } from "@jai/plugin-store/trust";
import { signPublisherArtifact, signPublisherContinuity } from "@jai/plugin-store/publisher";
import {
  artifactPath,
  metadataPath,
  publisherProofPath,
  continuityProofPath,
} from "@jai/plugin-api/marketplace-paths";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const admission = { apiVersion: "1.1.0" };
const json = (value) => Buffer.from(JSON.stringify(value));
const publicKey = (key) => key.export({ format: "der", type: "spki" }).toString("base64");
const dates = (now, lifetime) => ({
  issuedAt: new Date(now - 1000).toISOString(),
  expiresAt: new Date(now + lifetime).toISOString(),
});
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const close = async (server) => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
};
const sse = (value) => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
const delta = (content, finish_reason = null) => ({
  choices: [{ delta: content ? { content } : {}, finish_reason }],
});

/** Synthetic HTTPS catalog and isolated fake upstream. No credential or real service is contacted. */
export async function signedMarketplaceCatalog(directory, now) {
  const files = new Map();
  const rootKeys = generateKeyPairSync("ed25519"),
    delegate = generateKeyPairSync("ed25519");
  const publisher = generateKeyPairSync("ed25519"),
    rotated = generateKeyPairSync("ed25519");
  const identity = (keys) => ({
    publisherId: "jai",
    lineageId: "fixture-jai",
    policy: "ed25519",
    keyId: keyId(keys.publicKey),
    publicKey: publicKey(keys.publicKey),
  });
  const rootId = keyId(rootKeys.publicKey);
  const fixtureKey = "synthetic-marketplace-key";
  let pendingTool = null,
    nextReply = "fixture reply",
    requests = 0,
    holdNextTurn = false;
  const upstream = httpServer(async (request, response) => {
    try {
      assert.equal(request.headers.authorization, `Bearer ${fixtureKey}`);
      const url = new URL(request.url, "http://127.0.0.1");
      if (url.pathname.endsWith("/key"))
        return response.end(JSON.stringify({ data: { is_management_key: false } }));
      if (url.pathname.endsWith("/models") || url.pathname.endsWith("/models/user"))
        return response.end(
          JSON.stringify({
            data: [
              {
                id: "nvidia/nemotron-3.5-super-vl:free",
                name: "Fixture Model",
                context_length: 65536,
                architecture: { input_modalities: ["text"], output_modalities: ["text"] },
                supported_parameters: ["tools"],
                pricing: { prompt: "0", completion: "0" },
              },
            ],
          }),
        );
      assert.ok(url.pathname.endsWith("/chat/completions"));
      let body = "";
      for await (const chunk of request) body += chunk;
      const input = JSON.parse(body);
      requests++;
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      if (holdNextTurn) {
        holdNextTurn = false;
        response.write(sse(delta("in-flight fixture")));
      } else if (pendingTool) {
        const tool = pendingTool;
        pendingTool = null;
        assert.ok(input.tools.some((item) => item.function.name === tool.name));
        response.end(
          sse({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: `fixture-${requests}`,
                      function: { name: tool.name, arguments: JSON.stringify(tool.args) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          }) +
            sse(delta("", "tool_calls")) +
            sse("[DONE]"),
        );
      } else
        response.end(
          sse(delta(nextReply)) +
            sse(delta("", "stop")) +
            sse({ usage: { prompt_tokens: 20, completion_tokens: 2 }, choices: [] }) +
            sse("[DONE]"),
        );
    } catch {
      response.writeHead(500).end();
    }
  });
  await listen(upstream);
  const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`;
  const cert = join(directory, "fixture-ca.pem"),
    tlsKey = join(directory, "fixture-tls-key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=JAI Synthetic Fixture",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-keyout",
      tlsKey,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const server = httpsServer(
    { key: await readFile(tlsKey), cert: await readFile(cert) },
    (request, response) => {
      const body = files.get(new URL(request.url, "https://127.0.0.1").pathname);
      if (!body) return response.writeHead(404).end();
      response.end(body);
    },
  );
  await listen(server);
  const origin = `https://127.0.0.1:${server.address().port}`;
  const config = join(directory, "marketplace.json");
  await writeFile(
    config,
    JSON.stringify({
      origin,
      rootPublicKey: publicKey(rootKeys.publicKey),
      officialPublisher: { id: "jai", lineage: "fixture-jai", keyIds: [identity(publisher).keyId] },
    }),
    { mode: 0o600 },
  );
  const delegation = signDocument(
    "delegation",
    json({
      format: 1,
      root: rootId,
      epoch: 1,
      key: publicKey(delegate.publicKey),
      keyId: keyId(delegate.publicKey),
      scope: ["index", "revocations"],
      revokedKeyIds: [],
      ...dates(now, 5 * 86400000),
    }),
    rootKeys.privateKey,
  );
  const metadata = (kind, doc) => {
    files.set(metadataPath(kind, "json"), doc.bytes);
    files.set(metadataPath(kind, "sig"), doc.signature);
  };
  metadata("delegation", delegation);
  const artifact = async (kind, id, version, bytes, manifestSha256, keys = publisher, previous) => {
    const entry = {
      kind,
      id,
      version,
      sha256: digest(bytes),
      size: bytes.length,
      manifestSha256,
      publisher: "JAI",
      identity: identity(keys),
      proof: { policy: "ed25519", sha256: "0".repeat(64) },
    };
    const proof = signPublisherArtifact(entry, keys.privateKey);
    entry.proof.sha256 = digest(proof);
    if (previous) {
      const transition = signPublisherContinuity(
        identity(previous),
        entry,
        previous.privateKey,
        keys.privateKey,
      );
      entry.proof.continuitySha256 = digest(transition);
      files.set(continuityProofPath(entry), transition);
    }
    files.set(artifactPath(entry), bytes);
    files.set(publisherProofPath(entry), proof);
    return entry;
  };
  try {
    const built = await buildPublicPlugins(admission);
    const entries = [],
      listings = [];
    for (const source of built) {
      let { bytes, inspected } = source;
      if (inspected.manifest.id === "jai/openrouter") {
        // Same adapter and manifest, with its existing injected fetch redirected to synthetic HTTP.
        const inventory = await readArchive(bytes);
        const bundled = await build({
          stdin: {
            contents: `import { definePlugin } from './packages/plugin-api/src/runtime.ts'; import { keyedRuntime } from './plugins/jai/openrouter/src/keyed.ts'; export const activate = definePlugin(keyedRuntime('openrouter',{fetch:(url,init)=>fetch(${JSON.stringify(upstreamOrigin)}+new URL(url).pathname,init)}));`,
            resolveDir: root,
            loader: "ts",
          },
          platform: "node",
          format: "esm",
          bundle: true,
          write: false,
          target: "node26",
        });
        inventory.set(inspected.manifest.entry, bundled.outputFiles[0].contents);
        bytes = await buildPlugin(inventory, admission);
        inspected = await inspectPlugin(bytes, admission);
      }
      const entry = await artifact(
        "plugin",
        inspected.manifest.id,
        inspected.manifest.version,
        bytes,
        inspected.manifestSha256,
      );
      entries.push(entry);
      listings.push({ entry, manifest: inspected.manifest });
    }
    for (const { pack, bytes } of officialPacks(listings))
      entries.push(await artifact("pack", pack.id, pack.version, bytes, digest(bytes)));
    const initial = [...entries];
    const filesV1 = entries.find((entry) => entry.id === "jai/files");
    const changed = await readArchive(files.get(artifactPath(filesV1)));
    const manifest = JSON.parse(Buffer.from(changed.get("plugin.json")).toString());
    manifest.version = "2.0.0";
    const declaration = manifest.extensions["io.tntfx.jai"];
    declaration.version = "2.0.0";
    declaration.hosts = ["fixture.invalid"];
    declaration.operations[0].default = "allow";
    changed.set("plugin.json", json(manifest));
    const changedBytes = await buildPlugin(changed, admission),
      changedManifest = await inspectPlugin(changedBytes, admission);
    const filesV2 = await artifact(
      "plugin",
      changedManifest.manifest.id,
      "2.0.0",
      changedBytes,
      changedManifest.manifestSha256,
    );
    const revised = officialPacks(
      listings.map((item) =>
        item.entry.id === filesV2.id
          ? { entry: filesV2, manifest: changedManifest.manifest }
          : item,
      ),
      "2.0.0",
    ).find((item) => item.pack.id === "jai/pro-pack");
    const packV2 = await artifact(
      "pack",
      revised.pack.id,
      revised.pack.version,
      revised.bytes,
      digest(revised.bytes),
      rotated,
      publisher,
    );
    let sequence = 0;
    const publish = (time, listed = initial, decisions = [], lifetime = 86400000) => {
      sequence++;
      const rev = signDocument(
        "revocations",
        json({ format: 1, root: rootId, epoch: 1, sequence, decisions, ...dates(time, lifetime) }),
        delegate.privateKey,
      );
      const index = signDocument(
        "index",
        json({
          format: 1,
          root: rootId,
          epoch: 1,
          sequence,
          revocations: { epoch: 1, sequence, sha256: digest(rev.bytes) },
          entries: listed,
          ...dates(time, lifetime),
        }),
        delegate.privateKey,
      );
      metadata("revocations", rev);
      metadata("index", index);
    };
    publish(now);
    return {
      config,
      cert,
      origin,
      fixtureKey,
      initial,
      filesV1,
      filesV2,
      packV2,
      rootId,
      publish,
      wrongRoot(enabled) {
        const untrusted = generateKeyPairSync("ed25519");
        metadata(
          "delegation",
          enabled ? signDocument("delegation", delegation.bytes, untrusted.privateKey) : delegation,
        );
      },
      holdTurn() {
        holdNextTurn = true;
      },
      bytes: (entry) => files.get(artifactPath(entry)),
      turn(reply, tool = null) {
        nextReply = reply;
        pendingTool = tool;
      },
      requests: () => requests,
      async offline(folder, selectedEntries, personalPack) {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        const names = [];
        const save = async (name, body) => {
          await writeFile(join(folder, name), body, { mode: 0o600 });
          names.push(name);
        };
        for (const kind of ["delegation", "index", "revocations"])
          for (const ext of ["json", "sig"]) {
            const path = metadataPath(kind, ext);
            await save(basename(path), files.get(path));
          }
        for (const entry of selectedEntries) {
          for (const path of [
            artifactPath(entry),
            publisherProofPath(entry),
            continuityProofPath(entry),
          ].filter(Boolean))
            await save(basename(path), files.get(path));
        }
        if (personalPack) await save("personal.jaipack", json(personalPack));
        return names;
      },
      async close() {
        await Promise.all([close(server), close(upstream)]);
      },
    };
  } catch (error) {
    await Promise.all([close(server), close(upstream)]);
    throw error;
  }
}
