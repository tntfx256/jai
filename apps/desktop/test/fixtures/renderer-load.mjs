// Shared by the renderer tests: bundle some of the renderer's modules the way the app does (esbuild, React left external) and load them in
// node, so a test can render them with react-dom/server or into a DOM (fixtures/dom.mjs).
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build as esbuild } from "esbuild";

export const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export async function load(...files) {
  const compiled = await esbuild({
    stdin: {
      contents: files.map((file) => `export * from "./${file}"`).join("\n"),
      resolveDir: join(desktopRoot, "renderer", "src", "mac"),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react"],
    jsx: "automatic",
    // The app's own images (the mark in the menu) are data URLs here, as in its bundle.
    loader: { ".svg": "dataurl" },
    tsconfig: join(desktopRoot, "renderer", "tsconfig.json"),
  });
  const req = createRequire(join(desktopRoot, "package.json"));
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports;
}
