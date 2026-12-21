import { cp, mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { writeRendererNotices } from "./notices.mjs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { bundle, buildChunks, buildCss, design, rendererEntry, rendererShell } from "./bundle.mjs";
import { buildInputs, writeBuildProof } from "../scripts/artifact-code.mjs";

// The renderer source lives here. The build writes the Electron renderer to apps/desktop/dist (not committed)
// The benchmark hooks (`__JAI_BENCH__`, src/mac/bench.ts) are off in the shipped app.
const desktop = resolve(design, "../dist");
const temp = await mkdtemp(join(tmpdir(), "jai-ui-"));
try {
  const css = await buildCss(temp);
  const page = await readFile(join(design, "src/index.html"), "utf8");
  const metafiles = [];
  const onMetafile = (metafile) => metafiles.push(metafile);
  const [renderer, chunks, appearance, worklet] = await Promise.all([
    bundle(rendererEntry, {
      split: true,
      cleanSlate: Boolean(process.env.JAI_MARKETPLACE_CONFIG),
      onMetafile,
    }),
    buildChunks({ onMetafile }),
    bundle(
      'import { bootstrapThemeAppearance } from "./src/mac/themeAppearance"; bootstrapThemeAppearance();',
      { onMetafile },
    ),
    // Dictation's AudioWorklet is its own file: the CSP lets the page load scripts only from the app ('self').
    readFile(join(design, "src/dictation-worklet.js"), "utf8"),
  ]);
  const shell = rendererShell(page, undefined, '<script src="appearance.js"></script>');
  await mkdir(join(desktop, "chunks"), { recursive: true });
  await Promise.all([
    ...[
      ["renderer.js", renderer],
      ["appearance.js", appearance],
      ["renderer.css", css],
      ["renderer.html", shell],
      ["dictation-worklet.js", worklet],
      [
        "renderer-mode.json",
        JSON.stringify({ cleanSlate: Boolean(process.env.JAI_MARKETPLACE_CONFIG) }),
      ],
    ].map(([name, body]) => writeFile(join(desktop, name), body)),
    ...Object.entries(chunks).map(([name, body]) =>
      writeFile(join(desktop, "chunks", `${name}.js`), body),
    ),
  ]);
  await writeBuildProof(
    desktop,
    "renderer-build.json",
    buildInputs(metafiles, design, resolve(design, "../../..")),
    [
      "renderer.js",
      "appearance.js",
      "dictation-worklet.js",
      ...Object.keys(chunks).map((name) => `chunks/${name}.js`),
    ],
  );
  // pdf.js's worker is its own file (the page's policy lets workers start only from the app), beside the page as pdf.worker.mjs; its fonts,
  // CMaps and decoders go in dist/pdfjs, where the main process reads them for the page (it may not fetch).
  const pdfjs = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  await cp(join(pdfjs, "build/pdf.worker.min.mjs"), join(desktop, "pdf.worker.mjs"));
  for (const folder of ["standard_fonts", "cmaps", "wasm", "iccs"])
    await cp(join(pdfjs, folder), join(desktop, "pdfjs", folder), { recursive: true });
  await writeRendererNotices({
    desktop,
    design,
    metafiles,
    extraPackages: [
      pdfjs,
      dirname(createRequire(import.meta.url).resolve("@xterm/xterm/package.json")),
      dirname(createRequire(import.meta.url).resolve("tailwindcss/package.json")),
    ],
  });
  console.log("Built Electron renderer.");
} finally {
  await rm(temp, { force: true, recursive: true });
}
