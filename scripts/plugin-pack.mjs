// Local-only packaging. Every input/output (including any private signing key) is explicit.
import { createPrivateKey } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildPlugin,
  inspectPlugin,
  readPluginFolder,
} from "../packages/plugin-store/src/archive.ts";
import { unservedReason } from "../packages/plugin-host/src/served-claims.ts";
import { digest, fields, parseJson } from "../packages/plugin-store/src/json.ts";
import { parsePack, publisherIdentity } from "../packages/plugin-store/src/pack.ts";
import {
  catalogEntry,
  signDocument,
  validateMetadata,
} from "../packages/plugin-store/src/trust.ts";
import {
  signPublisherArtifact,
  signPublisherContinuity,
} from "../packages/plugin-store/src/publisher.ts";

async function readBounded(path, max) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > max) throw new Error("Input too large or not regular file");
    const data = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    if (bytesRead !== info.size || (await file.stat()).size !== info.size)
      throw new Error("Input changed");
    return data;
  } finally {
    await file.close();
  }
}
async function write(path, bytes) {
  await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
}

async function main([command, input, output, extra, ...rest]) {
  if (rest.length > (command === "continuity" ? 1 : 0) || !input || !output)
    throw new Error(
      "Usage: plugin-pack <plugin|pack|official|official-packs|publisher|continuity|delegation|index|revocations> <input> <new output directory> [API version or signing key]",
    );
  let files;
  if (command === "plugin") {
    if (!extra) throw new Error("Plugin packaging requires API version");
    const options = { apiVersion: extra };
    const archive = await buildPlugin(await readPluginFolder(input), options);
    const inspected = await inspectPlugin(archive, options);
    // The installer refuses the same package: say it here, before it is signed or shared.
    const reason = unservedReason(inspected.manifest);
    if (reason) throw new Error(`JAI cannot use this plugin: ${reason}.`);
    const name =
      inspected.manifest.id.replace("/", "-") + "-" + inspected.manifest.version + ".jaiplugin";
    files = [
      [name, archive],
      [
        "inventory.json",
        JSON.stringify(
          {
            sha256: inspected.sha256,
            manifestSha256: inspected.manifestSha256,
            files: inspected.inventory,
          },
          null,
          2,
        ) + "\n",
      ],
    ];
  } else if (command === "official") {
    if (!extra || !["public", "local-models"].includes(input))
      throw new Error("Official packaging requires public or local-models and an API version");
    const admission = { apiVersion: extra };
    const artifacts =
      input === "public"
        ? await (
            await import("../plugins/jai/build-public-plugins.mjs")
          ).buildPublicPlugins(admission)
        : await Promise.all(
            ["claude", "antigravity"].map(async (name) =>
              (await import("../plugins/jai/build-native-models.mjs")).buildNativeModel(
                name,
                admission,
              ),
            ),
          );
    files = [];
    const inventory = [];
    for (const { bytes, inspected } of artifacts) {
      const { id, version } = inspected.manifest;
      const name = id.replace("/", "-") + "-" + version + ".jaiplugin";
      files.push([name, bytes]);
      inventory.push({
        name,
        id,
        version,
        sha256: inspected.sha256,
        manifestSha256: inspected.manifestSha256,
        files: inspected.inventory,
      });
    }
    files.push(["inventory.json", JSON.stringify(inventory, null, 2) + "\n"]);
  } else if (command === "official-packs") {
    const listings = parseJson(await readBounded(input, 4 * 1024 * 1024));
    if (!Array.isArray(listings)) throw new Error("Verified plugin listings required");
    const { officialPacks } = await import("../plugins/jai/official-packs.mjs");
    const packs = officialPacks(listings, extra ?? "1.0.0");
    files = packs.map(({ pack, bytes }) => [
      pack.id.replace("/", "-") + "-" + pack.version + ".jaipack",
      bytes,
    ]);
    files.push([
      "inventory.json",
      JSON.stringify(
        files.map(([name, bytes]) => ({ name, sha256: digest(bytes), size: bytes.length })),
        null,
        2,
      ) + "\n",
    ]);
  } else if (command === "pack") {
    if (extra) throw new Error("Pack is data only");
    const bytes = await readBounded(input, 256 * 1024);
    const pack = parsePack(bytes);
    files = [
      [pack.id.replace("/", "-") + "-" + pack.version + ".jaipack", bytes],
      ["inventory.json", JSON.stringify({ sha256: digest(bytes), size: bytes.length }) + "\n"],
    ];
  } else if (command === "publisher") {
    if (!extra) throw new Error("Publisher signing requires a private key file");
    const inputEntry = parseJson(await readBounded(input, 256 * 1024));
    const data = fields(inputEntry, [
      "kind",
      "id",
      "version",
      "sha256",
      "size",
      "manifestSha256",
      "publisher",
      "identity",
    ]);
    const entry = catalogEntry({ ...data, proof: { policy: "ed25519", sha256: "0".repeat(64) } });
    const proof = signPublisherArtifact(
      entry,
      createPrivateKey(await readBounded(extra, 16 * 1024)),
    );
    entry.proof.sha256 = digest(proof);
    files = [
      ["publisher.sig", proof],
      ["entry.json", JSON.stringify(entry, null, 2) + "\n"],
    ];
  } else if (command === "continuity") {
    if (!extra || rest.length !== 1)
      throw new Error("Continuity requires previous and next private key files");
    const data = fields(parseJson(await readBounded(input, 256 * 1024)), ["previous", "entry"]);
    const entry = catalogEntry(data.entry);
    const proof = signPublisherContinuity(
      publisherIdentity(data.previous),
      entry,
      createPrivateKey(await readBounded(extra, 16 * 1024)),
      createPrivateKey(await readBounded(rest[0], 16 * 1024)),
    );
    entry.proof.continuitySha256 = digest(proof);
    files = [
      ["continuity.sig", proof],
      ["entry.json", JSON.stringify(entry, null, 2) + "\n"],
    ];
  } else if (["delegation", "index", "revocations"].includes(command)) {
    if (!extra) throw new Error("Signing requires an explicit private key file");
    const bytes = await readBounded(input, 4 * 1024 * 1024);
    validateMetadata(command, bytes, Date.now());
    const key = createPrivateKey(await readBounded(extra, 16 * 1024));
    const signed = signDocument(command, bytes, key);
    files = [
      [command + ".json", signed.bytes],
      [command + ".sig", signed.signature],
    ];
  } else {
    throw new Error("Unknown packaging command");
  }
  // The output directory has to be new, so existing packages and proofs are never overwritten.
  await mkdir(output, { mode: 0o700 });
  for (const [name, bytes] of files) await write(join(output, name), bytes);
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  // A JSON parse error quotes the file it read, which may be a key.
  const reason =
    error instanceof SyntaxError ? "An input file is not valid JSON." : (error?.message ?? error);
  console.error(`Packaging failed: ${reason}`);
  process.exitCode = 1;
}
