import { build, transform } from "esbuild";
import { transformAsync } from "@babel/core";
import babelPluginReactCompiler from "babel-plugin-react-compiler";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

// How the renderer is bundled, shared by build.mjs and scripts/bench-scale.mjs, whose
// renderer must differ from the shipped one only in `__JAI_BENCH__` (src/mac/bench.ts).
export const design = dirname(fileURLToPath(import.meta.url));

/** Heavy pane-only chunks loaded on demand in the shipped Electron renderer (`__JAI_SPLIT__ === true`). */
export const chunkNames = ["pdf", "codemirror", "xterm"];

/** The Electron renderer entry point. */
export const rendererEntry =
  'import {createRoot} from "react-dom/client"; import {JaiApp} from "./src/mac/JaiApp"; import {initializeAppearance} from "./src/mac/SettingsDialog"; initializeAppearance();createRoot(document.getElementById("root")).render(<JaiApp/>);';

const reactCompilerPlugin = {
  name: "react-compiler",
  setup(b) {
    const srcDir = join(design, "src");
    b.onLoad({ filter: /\.(tsx|ts)$/ }, async (args) => {
      if (args.path.includes("/node_modules/")) return null;
      if (
        !args.path.startsWith(srcDir) &&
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

const splitChunksPlugin = {
  name: "split-chunks",
  setup(b) {
    b.onResolve({ filter: /^\.\/chunks\/(pdf|codemirror|xterm)$/ }, (args) => ({
      path: args.path,
      namespace: "jai-chunk-stub",
    }));
    b.onLoad({ filter: /.*/, namespace: "jai-chunk-stub" }, () => ({
      contents: "export {};",
      loader: "js",
    }));
  },
};

/** Bundles `source` for the browser. `bench` turns the benchmark hooks on (`__JAI_BENCH__`); `split` externalises heavy pane chunks. */
export async function bundle(
  source,
  { bench = false, split = false, cleanSlate = false, onMetafile } = {},
) {
  const plugins = [reactCompilerPlugin];
  if (split) plugins.push(splitChunksPlugin);
  if (cleanSlate)
    plugins.push({
      name: "no-preview-router",
      setup(b) {
        b.onResolve({ filter: /^@jai\/router-plugin\/model-catalog$/ }, () => ({
          path: "preview-router",
          namespace: "jai-clean-renderer",
        }));
        b.onLoad({ filter: /.*/, namespace: "jai-clean-renderer" }, () => ({
          contents:
            "export function classifyTask(){ throw new Error('Preview Router is unavailable') }; export function automaticRouteAdmission(){ throw new Error('Preview Router is unavailable') }",
          loader: "js",
        }));
      },
    });
  const result = await build({
    absWorkingDir: design,
    stdin: { contents: source, resolveDir: design, loader: "tsx" },
    bundle: true,
    metafile: Boolean(onMetafile),
    write: false,
    jsx: "automatic",
    minify: true,
    legalComments: "inline",
    loader: { ".svg": "text" },
    define: {
      "process.env.NODE_ENV": '"production"',
      __JAI_BENCH__: String(bench),
      __JAI_SPLIT__: String(split),
      __JAI_CLEAN_SLATE_RENDERER__: String(cleanSlate),
    },
    plugins,
    target: ["chrome120", "safari17"],
    tsconfig: join(design, "tsconfig.json"),
  });
  if (
    cleanSlate &&
    Object.keys(result.metafile?.inputs ?? {}).some((input) =>
      /(?:^|\/)packages\/plugins\//.test(input),
    )
  )
    throw new Error("Clean renderer bundles an optional plugin implementation");
  onMetafile?.(result.metafile);
  return result.outputFiles[0].text.replace(/^[ \t]+$/gm, "");
}

/** Builds each heavy pane-only chunk as a classic IIFE script safe to load over `file://` under `script-src 'self'`. */
export async function buildChunks({ onMetafile } = {}) {
  const entries = await Promise.all(
    chunkNames.map(async (name) => {
      const result = await build({
        absWorkingDir: design,
        stdin: {
          contents: `import * as m from "./src/mac/chunks/${name}";(globalThis.__jaiChunks||(globalThis.__jaiChunks={}))[${JSON.stringify(name)}]=m;`,
          resolveDir: design,
          loader: "ts",
        },
        bundle: true,
        metafile: Boolean(onMetafile),
        write: false,
        format: "iife",
        minify: true,
        legalComments: "inline",
        define: { "process.env.NODE_ENV": '"production"' },
        target: ["chrome120", "safari17"],
        tsconfig: join(design, "tsconfig.json"),
      });
      onMetafile?.(result.metafile);
      return [name, result.outputFiles[0].text.replace(/^[ \t]+$/gm, "")];
    }),
  );
  return Object.fromEntries(entries);
}

/** The renderer's stylesheet: Tailwind's output, the tokens and the layout. `temp` is a folder the build may write to. */
export async function buildCss(temp) {
  const output = join(temp, "ui.css");
  execFileSync(
    join(design, "../node_modules/.bin/tailwindcss"),
    ["-i", "src/app.css", "-o", output, "--minify"],
    { cwd: design, stdio: "inherit" },
  );
  const raw = (
    await Promise.all(
      [
        output,
        createRequire(import.meta.url).resolve("@jai/ui/tokens.css"),
        // The terminal screen's own stylesheet (xterm.js): its layout and scrollbar; the colours come from the theme the pane gives it.
        createRequire(import.meta.url).resolve("@xterm/xterm/css/xterm.css"),
        // The working line's own stylesheet (the face and its words), shared with the phone.
        createRequire(import.meta.url).resolve("@jai/working-sign/working-sign.css"),
        join(design, "src/mac/styles/01-shell-chat.css"),
        join(design, "src/mac/styles/01b-settings-composer.css"),
        join(design, "src/mac/styles/02-inspector.css"),
        join(design, "src/mac/styles/03-browser.css"),
        join(design, "src/mac/styles/03b-browser-tools.css"),
        join(design, "src/mac/styles/04-settings-chat.css"),
        join(design, "src/mac/styles/05-files-terminal.css"),
        join(design, "src/mac/styles/06-cards-refs.css"),
        join(design, "src/mac/styles/07-notifications-schedules.css"),
        join(design, "src/mac/styles/08-planner.css"),
        join(design, "src/mac/styles/08b-planner-chat.css"),
        join(design, "src/mac/styles/09-app-overrides.css"),
      ].map((p) => readFile(p, "utf8")),
    )
  ).join("\n");
  const minified = await transform(raw, {
    loader: "css",
    minify: true,
    target: ["chrome120", "safari17"],
  });
  return minified.code;
}

/** The page the Electron renderer loads. `scripts` are the script tags that come last; the content security policy allows only the page's own files. */
export function rendererShell(
  page,
  scripts = '<script src="renderer.js"></script>',
  beforeStyles = "",
) {
  const csp =
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
  return page
    .replace(
      "<!--styles-->",
      () =>
        '<meta http-equiv="Content-Security-Policy" content="' +
        csp +
        '">' +
        beforeStyles +
        '<link rel="stylesheet" href="renderer.css">',
    )
    .replace("<!--scripts-->", () => scripts)
    .replace("<body>", '<body class="desktop-app">');
}
