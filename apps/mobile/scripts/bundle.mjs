// The phone's bundle: the repository's sources, bundled for a web view's Worker (Safari 17 and the Android WebView), with each Node
// module the code imports replaced by its alias in src/node (the Node names the phone needs are listed in docs/phone-node-surface.json).
import * as esbuild from "esbuild";
import { transformAsync } from "@babel/core";
import babelPluginReactCompiler from "babel-plugin-react-compiler";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { aliasFiles, aliasPath } from "../src/node/files.ts";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nodeDir = join(root, "src/node");
const uiDir = join(root, "src/ui");

const reactCompilerPlugin = {
  name: "react-compiler",
  setup(build) {
    build.onLoad({ filter: /\.(tsx|ts)$/ }, async (args) => {
      if (args.path.includes("/node_modules/")) return null;
      if (
        !args.path.startsWith(uiDir) &&
        !args.path.includes("/packages/ui/src/") &&
        !args.path.includes("/packages/phone-ui/src/") &&
        !args.path.includes("/packages/working-sign/src/")
      )
        return null;
      const source = await readFile(args.path, "utf8");
      const isTsx = args.path.endsWith(".tsx");
      if (!isTsx && !source.includes('"react"') && !source.includes("'react'")) return null;
      const out = await transformAsync(source, {
        filename: args.path,
        babelrc: false,
        configFile: false,
        parserOpts: {
          plugins: isTsx ? ["typescript", "jsx"] : ["typescript"],
        },
        plugins: [[babelPluginReactCompiler, { target: "19" }]],
      });
      if (!out?.code) return null;
      return { contents: out.code, loader: isTsx ? "tsx" : "ts" };
    });
  },
};

const aliasPlugin = {
  name: "phone-node-aliases",
  setup(build) {
    // `node:x` always; the bare `buffer` and `process` only from outside src/node (the alias for `buffer` imports the package itself).
    build.onResolve({ filter: /^(node:.*|buffer|process)$/ }, ({ path, importer }) => {
      if (!(path in aliasFiles))
        return {
          errors: [{ text: `The phone has no alias for ${path} (imported by ${importer})` }],
        };
      if (!path.startsWith("node:") && importer.startsWith(nodeDir)) return undefined;
      return { path: aliasPath(path) };
    });
  },
};

/** The page and the screens: no engine, no accounts, and so no OAuth client. */
const pageEntries = {
  main: join(root, "src/app/main.ts"),
  ui: join(root, "src/ui/main.tsx"),
  appearance: join(root, "src/ui/appearance-bootstrap.ts"),
};
/** The Worker: everything the phone's engine reaches, and the one place a client id or secret may be built in. */
const workerEntries = { worker: join(root, "src/app/worker.ts") };

export function bundleOptions(entryPoints, define, extra = {}) {
  const { plugins = [], ...rest } = extra;
  return {
    // The page (no engine in it), the screens (React, no engine in them: they reach it through the page's bridge client) and the Worker
    // (everything the phone's engine reaches) are built apart, so what only the Worker may hold is defined for it alone.
    entryPoints,
    outdir: join(root, "dist/www"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "safari17",
    metafile: true,
    absWorkingDir: root,
    keepNames: true,
    jsx: "automatic",
    // React's production build: the injected `process` alias would otherwise let it ship its development one.
    define: { "process.env.NODE_ENV": '"production"', ...define },
    inject: [join(nodeDir, "globals.ts")],
    plugins: [aliasPlugin, ...plugins],
    logLevel: "silent",
    ...rest,
  };
}

/**
 * Builds the bundle. With `write: false` nothing is written (the tests). `clients` (see clients.mjs) is built into the Worker only: the
 * page and the screens are built with none, and a build with none says "not set up in this build".
 */
export async function bundle({ clients = null, applicationName = "JAI", ...extra } = {}) {
  const [page, worker] = await Promise.all([
    esbuild.build(
      bundleOptions(
        pageEntries,
        {},
        { ...extra, plugins: [reactCompilerPlugin, ...(extra.plugins ?? [])] },
      ),
    ),
    esbuild.build(
      bundleOptions(
        workerEntries,
        {
          __JAI_CLIENTS__: JSON.stringify(clients),
          __JAI_APP_NAME__: JSON.stringify(applicationName),
        },
        extra,
      ),
    ),
  ]);
  return {
    errors: [...page.errors, ...worker.errors],
    warnings: [...page.warnings, ...worker.warnings],
    outputFiles: [...(page.outputFiles ?? []), ...(worker.outputFiles ?? [])],
    metafile: {
      inputs: { ...page.metafile.inputs, ...worker.metafile.inputs },
      outputs: { ...page.metafile.outputs, ...worker.metafile.outputs },
    },
  };
}
