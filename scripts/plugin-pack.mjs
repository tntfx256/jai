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
import { digest } from "../packages/plugin-store/src/json.ts";
import { parsePack } from "../packages/plugin-store/src/pack.ts";
import { signDocument, validateMetadata } from "../packages/plugin-store/src/trust.ts";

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
  if (rest.length || !input || !output)
    throw new Error(
      "Usage: plugin-pack <plugin|pack|delegation|index|revocations> <input> <new output directory> [API version or signing key]",
    );
  let files;
  if (command === "plugin") {
    if (!extra) throw new Error("Plugin packaging requires API version");
    const options = { apiVersion: extra };
    const archive = await buildPlugin(await readPluginFolder(input), options);
    const inspected = await inspectPlugin(archive, options);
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
  } else if (command === "pack") {
    if (extra) throw new Error("Pack is data only");
    const bytes = await readBounded(input, 256 * 1024);
    const pack = parsePack(bytes);
    files = [
      [pack.id.replace("/", "-") + "-" + pack.version + ".jaipack", bytes],
      ["inventory.json", JSON.stringify({ sha256: digest(bytes), size: bytes.length }) + "\n"],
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
} catch {
  console.error("Packaging failed. Check inputs, format, and output directory.");
  process.exitCode = 1;
}
