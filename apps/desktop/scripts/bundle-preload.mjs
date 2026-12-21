import { build } from "esbuild";
import path from "node:path";
import { buildInputs, writeBuildProof } from "./artifact-code.mjs";

const result = await build({
  entryPoints: ["src/preload.cts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
  outfile: "dist/preload.cjs",
  metafile: true,
});
await writeBuildProof(
  "dist",
  "preload-build.json",
  buildInputs([result.metafile], process.cwd(), path.resolve(import.meta.dirname, "../../..")),
  ["preload.cjs"],
);
