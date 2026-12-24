import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../../apps/desktop/node_modules/esbuild/lib/main.js";
import { buildPlugin, inspectPlugin } from "../../packages/plugin-store/src/archive.ts";
import { PLUGIN_API_VERSION } from "../../packages/plugin-api/src/marketplace.ts";
const root = fileURLToPath(new URL("../../", import.meta.url));
export async function buildMemory(admission = { apiVersion: PLUGIN_API_VERSION }) {
  const source = join(root, "plugins/jai/memory");
  const result = await build({
    absWorkingDir: root,
    entryPoints: [join(source, "entry.ts")],
    bundle: true,
    platform: "node",
    target: "node26",
    format: "esm",
    treeShaking: true,
    write: false,
    metafile: true,
    legalComments: "eof",
  });
  const inputs = Object.keys(result.metafile.inputs);
  const unexpected = inputs.find(
    (input) =>
      !input.startsWith("packages/plugin-api/src/") &&
      !input.startsWith("packages/plugins/memory/src/") &&
      !input.startsWith("plugins/jai/memory/") &&
      ![
        "packages/plugin-host/src/mutation-journal.ts",
        "packages/plugin-host/src/wire.ts",
      ].includes(input),
  );
  if (unexpected) throw new Error("Unreviewed source: " + unexpected);
  if (result.outputFiles.length !== 1) throw new Error("Expected one bundle");
  const files = new Map([
    ["plugin.json", await readFile(join(source, "plugin.json"))],
    ["io.tntfx.jai/entry.mjs", Buffer.from(result.outputFiles[0].contents)],
    ["LICENSE", await readFile(join(root, "LICENSE"))],
    ["NOTICE", await readFile(join(root, "NOTICE"))],
  ]);
  const bytes = await buildPlugin(files, admission);
  return { bytes, inspected: await inspectPlugin(bytes, admission), inputs };
}
