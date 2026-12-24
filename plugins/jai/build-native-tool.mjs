// Builds the reviewed tool source entries to one ESM archive using the store's production reader.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../../apps/desktop/node_modules/esbuild/lib/main.js";
import { buildPlugin, inspectPlugin } from "../../packages/plugin-store/src/archive.ts";
import { PLUGIN_API_VERSION } from "../../packages/plugin-api/src/marketplace.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const names = new Set(["web", "files", "images", "browser", "bash"]);

export async function buildNativeTool(name, admission = { apiVersion: PLUGIN_API_VERSION }) {
  if (!names.has(name)) throw new Error("Unknown native tool");
  const source = join(root, "plugins", "jai", name);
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
    plugins: [
      {
        name: "portable-tool-sdk",
        setup(build) {
          build.onResolve({ filter: /^@jai\/plugin-api\/[a-z0-9-]+$/ }, (args) => ({
            path: join(root, "packages/plugin-api/src", args.path.split("/").at(-1) + ".ts"),
          }));
        },
      },
    ],
  });
  const inputs = Object.keys(result.metafile.inputs).sort();
  const unexpected = inputs.find(
    (input) =>
      !input.startsWith("packages/plugin-api/src/") &&
      !input.startsWith("packages/plugins/" + name + "/src/") &&
      !input.startsWith("plugins/jai/" + name + "/"),
  );
  if (unexpected) throw new Error("Unreviewed tool bundle source: " + unexpected);
  if (name === "bash" && inputs.some((input) => input.startsWith("packages/plugins/bash/")))
    throw new Error("Native process runner cannot be bundled into a tool process");
  if (
    ["images", "browser"].includes(name) &&
    inputs.some((input) => /\/media\.ts$|\/native-image\.ts$/.test(input))
  )
    throw new Error("Native media conversion cannot be bundled into a tool process");
  if (result.outputFiles.length !== 1) throw new Error("Expected one ESM output");
  const files = new Map([
    ["plugin.json", await readFile(join(source, "plugin.json"))],
    ["io.tntfx.jai/entry.mjs", Buffer.from(result.outputFiles[0].contents)],
    ["LICENSE", await readFile(join(root, "LICENSE"))],
    ["NOTICE", await readFile(join(root, "NOTICE"))],
  ]);
  const bytes = await buildPlugin(files, admission);
  return { bytes, inspected: await inspectPlugin(bytes, admission), inputs };
}
