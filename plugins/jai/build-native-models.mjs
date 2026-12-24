// Only reviewed source entries are bundled. Vendor executables, credentials and native configs stay outside the archive.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "../../apps/desktop/node_modules/esbuild/lib/main.js";
import { buildPlugin, inspectPlugin } from "../../packages/plugin-store/src/archive.ts";
import { PLUGIN_API_VERSION } from "../../packages/plugin-api/src/marketplace.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const names = new Set(["claude", "antigravity"]);
const shared = new Set([
  "packages/plugin-api/src/runtime.ts",
  "packages/plugin-api/src/exchange.ts",
  "packages/plugin-api/src/request.ts",
  "packages/plugin-api/src/media-rules.ts",
  "packages/plugin-api/src/media.ts",
  "packages/plugin-api/src/budget.ts",
  "packages/plugin-api/src/wire-value.ts",
  "packages/plugin-api/src/model-session.ts",
  "packages/plugin-api/src/model-wire.ts",
  "packages/plugin-api/src/model-runtime.ts",
  "packages/plugin-host/src/wire.ts",
  "packages/plugin-host/src/provider-wire.ts",
  "packages/plugin-host/src/native-model-client.ts",
  "packages/engine/src/rounds.ts",
]);
export async function buildNativeModel(name, admission = { apiVersion: PLUGIN_API_VERSION }) {
  if (!names.has(name)) throw new Error("Unknown native model plugin");
  const source = join(root, "plugins/jai", name);
  const result = await build({
    absWorkingDir: root,
    entryPoints: [join(source, "src/index.ts")],
    bundle: true,
    platform: "node",
    target: "node26",
    format: "esm",
    treeShaking: true,
    write: false,
    metafile: true,
    legalComments: "eof",
  });
  const inputs = Object.keys(result.metafile.inputs).sort();
  const allowed = new Set([
    ...shared,
    `plugins/jai/${name}/src/index.ts`,
    `plugins/jai/${name}/src/${name}.ts`,
  ]);
  const unexpected = inputs.find((input) => !allowed.has(input));
  if (unexpected) throw new Error("Unreviewed native model bundle source: " + unexpected);
  if (result.outputFiles.length !== 1) throw new Error("Expected one ESM output");
  const notice = await readFile(join(root, "NOTICE"), "utf8");
  const files = new Map([
    ["plugin.json", await readFile(join(source, "plugin.json"))],
    ["io.tntfx.jai/entry.mjs", Buffer.from(result.outputFiles[0].contents)],
    ["LICENSE", await readFile(join(root, "LICENSE"))],
    [
      "NOTICE",
      Buffer.from(
        notice +
          "\nThis local adapter invokes a separately installed vendor CLI. No vendor executable or provider credential is distributed in this package. Public catalog admission remains subject to provider compliance clearance.\n",
      ),
    ],
  ]);
  const bytes = await buildPlugin(files, admission);
  return { bytes, inspected: await inspectPlugin(bytes, admission), inputs };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [name, output] = process.argv.slice(2);
  if (!name || !output || process.argv.length !== 4) {
    throw new Error(
      "Usage: node plugins/jai/build-native-models.mjs <claude|antigravity> <archive-path>",
    );
  }
  const { bytes, inspected } = await buildNativeModel(name);
  await writeFile(output, bytes, { flag: "wx" });
  console.log(`${inspected.manifest.id}: ${bytes.length} bytes`);
}
