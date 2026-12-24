import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "../../apps/desktop/node_modules/esbuild/lib/main.js";
import { buildPlugin, inspectPlugin } from "../../packages/plugin-store/src/archive.ts";
import { PLUGIN_API_VERSION } from "../../packages/plugin-api/src/marketplace.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const providers = new Set(["chatgpt", "openrouter", "orcarouter"]);

/** Make a reproducible, unsigned package from a reviewed model adapter. Signing is a separate step. */
export async function buildProvider(name, admission = { apiVersion: PLUGIN_API_VERSION }) {
  if (!providers.has(name)) throw new Error("Unknown public Models package");
  const source = join(root, "plugins/jai", name);
  const result = await build({
    absWorkingDir: root,
    entryPoints: [join(source, "src/index.ts")],
    platform: "node",
    target: "node26",
    bundle: true,
    format: "esm",
    write: false,
    metafile: true,
    legalComments: "eof",
  });
  const inputs = Object.keys(result.metafile.inputs).sort();
  const permitted = (input) =>
    input.startsWith("packages/plugin-api/src/") ||
    input === "packages/engine/src/rounds.ts" ||
    [
      "packages/providers/src/chatgpt.ts",
      "packages/providers/src/keyed-routers.ts",
      "packages/providers/src/multimodal.ts",
      "packages/providers/src/native-tools.ts",
    ].includes(input) ||
    input.startsWith(`plugins/jai/${name}/`) ||
    (name === "orcarouter" && input === "plugins/jai/openrouter/src/keyed.ts") ||
    [
      "packages/plugin-host/src/provider-runtime.ts",
      "packages/plugin-host/src/provider-wire.ts",
      "packages/plugin-host/src/wire.ts",
    ].includes(input);
  const unexpected = inputs.find((input) => !permitted(input));
  if (unexpected) throw new Error(`Unreviewed provider bundle source: ${unexpected}`);
  if (
    inputs.some((input) =>
      /(?:account-files|chatgpt-accounts|oauth-loopback|subscription-auth|credential|router-key-store)\.ts$/.test(
        input,
      ),
    )
  )
    throw new Error("Provider bundle contains host-owned account code");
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
