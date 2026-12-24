// Build only the reviewed source entries into standalone ESM. The store's production package reader
// validates the resulting bundle, manifest and inventory. There is no activation or publication here.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../../apps/desktop/node_modules/esbuild/lib/main.js";
import { buildPlugin, inspectPlugin } from "../../packages/plugin-store/src/archive.ts";
import { PLUGIN_API_VERSION } from "../../packages/plugin-api/src/marketplace.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const slots = new Set(["router", "skills", "instructions"]);
const yaml = join(root, "packages/plugin-api/node_modules/yaml");

export async function buildNativeSlot(name, admission = { apiVersion: PLUGIN_API_VERSION }) {
  if (!slots.has(name)) throw new Error("Unknown native slot");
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
        name: "portable-slot-sdk",
        setup(build) {
          build.onResolve({ filter: /^@jai\/plugin-api\/[a-z0-9-]+$/ }, (args) => ({
            path: join(root, "packages/plugin-api/src", args.path.split("/").at(-1) + ".ts"),
          }));
          // YAML provides a pure ESM build. Use that instead of embedding a CommonJS loader.
          build.onResolve({ filter: /^yaml$/ }, () => ({ path: join(yaml, "browser/index.js") }));
        },
      },
    ],
  });
  const inputs = Object.keys(result.metafile.inputs).sort();
  const permitted = (input) =>
    input.startsWith("packages/plugin-api/src/") ||
    input.startsWith("packages/plugins/" + name + "/src/") ||
    input.startsWith("plugins/jai/" + name + "/") ||
    (name === "instructions" &&
      (input.startsWith("packages/plugin-api/node_modules/yaml/browser/") ||
        input.startsWith("node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/browser/")));
  const unexpected = inputs.find((input) => !permitted(input));
  if (unexpected) throw new Error("Unreviewed plugin bundle source: " + unexpected);
  if (
    name === "instructions" &&
    JSON.parse(await readFile(join(yaml, "package.json"), "utf8")).version !== "2.9.1"
  )
    throw new Error("Unexpected bundled YAML version");
  if (result.outputFiles.length !== 1) throw new Error("Expected one ESM output");
  const notice = await readFile(join(root, "NOTICE"), "utf8");
  let attribution = notice;
  if (name === "instructions") {
    const thirdParty = await readFile(join(root, "THIRD_PARTY_NOTICES.md"), "utf8");
    const start = thirdParty.indexOf("## OpenAI Codex");
    const end = thirdParty.indexOf("## shadcn/ui");
    if (start < 0 || end <= start) throw new Error("Missing instructions attribution");
    attribution +=
      "\n" +
      thirdParty.slice(start, end) +
      "\nYAML 2.9.1 (ISC)\n\n" +
      (await readFile(join(yaml, "LICENSE"), "utf8"));
  }
  const files = new Map([
    ["plugin.json", await readFile(join(source, "plugin.json"))],
    ["io.tntfx.jai/entry.mjs", Buffer.from(result.outputFiles[0].contents)],
    ["LICENSE", await readFile(join(root, "LICENSE"))],
    ["NOTICE", Buffer.from(attribution)],
  ]);
  const bytes = await buildPlugin(files, admission);
  return { bytes, inspected: await inspectPlugin(bytes, admission), inputs };
}
