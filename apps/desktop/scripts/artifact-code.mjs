import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { parseSync, traverse } from "@babel/core";

export const FIXTURE_MARKER = "jai-signed-fixture-adapter-v1";
const SEAL = "payload-inventory.json";
const roots = ["dist/main.js", "dist/preload.cjs", "dist/plugin-utility-bootstrap.cjs"];
const rendererRoots = [
  "dist/appearance.js",
  "dist/renderer.js",
  "dist/chunks/codemirror.js",
  "dist/chunks/pdf.js",
  "dist/chunks/xterm.js",
  "dist/dictation-worklet.js",
];
// pdf.js ships its worker and these plain-script WASM fallbacks as upstream runtime assets.
const pdfRoots = [
  "dist/pdf.worker.mjs",
  "dist/pdfjs/wasm/jbig2_nowasm_fallback.js",
  "dist/pdfjs/wasm/openjpeg_nowasm_fallback.js",
  "dist/pdfjs/wasm/quickjs-eval.js",
];
const bundled = new Set([...rendererRoots, ...pdfRoots, "dist/preload.cjs"]);
const workspaceJS =
  /^(?:dist\/|node_modules\/(?:@jai\/[^/]+|@tntfx\/jai-[^/]+|memory-retrieval)\/dist\/).*\.[cm]?js$/;
const forbidden =
  /(?:^|\/)(?:packages\/plugins|packages\/providers|packages\/core(?:\/|$)|plugins\/jai|@jai\/providers|@jai\/[^/]+-plugin|@tntfx\/jai-core)(?:\/|$)/;
const signedNative =
  /^(?:dist\/(?:file-move|speech-helper|reminders-helper)|node_modules\/node-pty\/prebuilds\/darwin-(?:arm64|x64)\/(?:pty\.node|spawn-helper))$/;

export async function digestFile(file) {
  const hash = createHash("sha256");
  for await (const data of createReadStream(file)) hash.update(data);
  return hash.digest("hex");
}

/** Inspect paths without following links. Files are named relative to the audited root. */
export async function payloadFiles(root) {
  const files = [];
  async function walk(relative) {
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const file = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) files.push(file);
      else throw Error(`Unexpected payload entry: ${file}`);
    }
  }
  await walk("");
  return files.sort();
}

/** The workspace source must account for each compiled module. Generated browser bundles and
 * upstream PDF.js worker assets are the explicit exceptions validated in the build proof. */
export async function validateCompiledOutputs(source, dist, { desktop = false } = {}) {
  for (const relative of await payloadFiles(dist)) {
    if (!/\.[cm]?js$/.test(relative)) continue;
    if (desktop && bundled.has(`dist/${relative}`)) continue;
    const expected = relative.replace(/\.([cm]?)js$/, ".$1ts");
    const candidates = [expected, relative, expected.replace(/\.ts$/, ".tsx")];
    let found = false;
    for (const candidate of candidates) {
      if (
        await lstat(path.join(source, candidate)).then(
          (stat) => stat.isFile(),
          () => false,
        )
      ) {
        found = true;
        break;
      }
    }
    if (!found) throw Error(`Unexpected compiled workspace module: ${relative}`);
  }
}

/** Build provenance names are repository-relative, with explicitly named esbuild virtual modules. */
export function buildInputs(metafiles, workingDirectory, repository) {
  const inputs = new Set();
  for (const metafile of metafiles) {
    for (const input of Object.keys(metafile.inputs)) {
      if (input === "<stdin>" || /^(?:jai-chunk-stub|jai-clean-renderer):/.test(input))
        inputs.add(input);
      else {
        const relative = path.relative(repository, path.resolve(workingDirectory, input));
        if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative))
          throw Error(`Bundle input is outside repository: ${input}`);
        inputs.add(relative);
      }
    }
  }
  return [...inputs].sort();
}

export async function writeBuildProof(dist, filename, inputs, outputs) {
  const files = [];
  for (const file of outputs.sort())
    files.push({ path: file, sha256: await digestFile(path.join(dist, file)) });
  await writeFile(
    path.join(dist, filename),
    JSON.stringify({ format: 1, inputs, files }, null, 2) + "\n",
  );
}

async function verifyBuildProof(app, name, expected) {
  const proof = JSON.parse(await readFile(path.join(app, "dist", name), "utf8"));
  if (
    proof.format !== 1 ||
    !Array.isArray(proof.inputs) ||
    !proof.inputs.length ||
    !Array.isArray(proof.files)
  )
    throw Error(`Missing bundle provenance: ${name}`);
  for (const input of proof.inputs) {
    if (
      typeof input !== "string" ||
      forbidden.test(input) ||
      path.isAbsolute(input) ||
      input.split("/").includes("..")
    )
      throw Error(`Clean Slate bundle has forbidden input: ${input}`);
  }
  if (
    JSON.stringify(proof.files.map((file) => `dist/${file.path}`).sort()) !==
    JSON.stringify([...expected].sort())
  )
    throw Error(`Incomplete bundle output provenance: ${name}`);
  for (const file of proof.files) {
    if (file.sha256 !== (await digestFile(path.join(app, "dist", file.path))))
      throw Error(`Bundle output changed: ${file.path}`);
  }
  return proof;
}

/** Reject archives even with an innocuous name, including package manifests hidden in dependencies.
 * The app uses a plain Resources/app directory and needs no embedded plugin archives. */
export async function rejectEmbeddedArchive(file, relative) {
  if (/\.(?:jaiplugin|jaipack|asar|zip|tgz|tar|jar|7z|rar|gz)$/i.test(relative))
    throw Error(`Unexpected embedded archive: ${relative}`);
  if (path.basename(relative) === "plugin.json")
    throw Error(`Unexpected embedded plugin manifest: ${relative}`);
  const handle = await open(file, "r");
  try {
    const prefix = Buffer.alloc(512);
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
    const magic = prefix.subarray(0, 4).toString("hex");
    if (
      ["504b0304", "504b0506", "504b0708", "377abcaf", "52617221"].includes(magic) ||
      prefix.subarray(0, 2).toString("hex") === "1f8b" ||
      (bytesRead >= 262 && prefix.subarray(257, 262).toString() === "ustar")
    )
      throw Error(`Unexpected embedded archive bytes: ${relative}`);
    // ASAR Pickle header: uint32 payload-size=4, header size, nested Pickle length, JSON length.
    if (
      bytesRead >= 17 &&
      prefix.readUInt32LE(0) === 4 &&
      prefix.readUInt32LE(4) >= 8 &&
      prefix.readUInt32LE(8) === prefix.readUInt32LE(4) - 4 &&
      prefix[16] === 0x7b
    )
      throw Error(`Unexpected embedded ASAR bytes: ${relative}`);
    if (
      prefix.subarray(0, bytesRead).toString("utf8").trimStart().startsWith("{") &&
      (await handle.stat()).size <= 2 * 1024 * 1024
    ) {
      // Detect a detached manifest or personal pack even when it has been renamed.
      let data;
      try {
        data = JSON.parse(await readFile(file, "utf8"));
      } catch {
        /* Not a JSON document. */
      }
      if (
        data?.extensions?.["io.tntfx.jai"] ||
        (data?.format === 1 &&
          Array.isArray(data.members) &&
          Array.isArray(data.choices) &&
          Array.isArray(data.settings) &&
          typeof data.id === "string")
      )
        throw Error(`Unexpected embedded plugin or pack manifest: ${relative}`);
    }
  } finally {
    await handle.close();
  }
}

function verifyModuleLoaders(source, relative, { strict = true } = {}) {
  const ast = parseSync(source, { babelrc: false, configFile: false, sourceType: "unambiguous" });
  const retainedLoader = relative === "node_modules/@jai/plugin-host/dist/runtime.js";
  let dynamicLoads = 0;
  function checkSpecifier(node) {
    if (node?.type === "StringLiteral") {
      if (forbidden.test(node.value))
        throw Error(`Forbidden module import in ${relative}: ${node.value}`);
      return;
    }
    if (!strict) return; // Upstream packages can use their own dynamic module loaders.
    // This one host primitive imports the separately verified installed plugin entry.
    const expression =
      node?.type === "CallExpression" && node.callee.name === "__rewriteRelativeImportExtension"
        ? node.arguments[0]
        : node;
    if (
      retainedLoader &&
      expression?.type === "MemberExpression" &&
      expression.property.name === "href" &&
      expression.object.type === "CallExpression" &&
      expression.object.callee.name === "pathToFileURL" &&
      expression.object.arguments.length === 1 &&
      expression.object.arguments[0].name === "entry" &&
      ++dynamicLoads === 1
    )
      return;
    throw Error(`Unreviewed dynamic module load: ${relative}`);
  }
  traverse(ast, {
    ImportDeclaration({ node }) {
      checkSpecifier(node.source);
    },
    ExportAllDeclaration({ node }) {
      checkSpecifier(node.source);
    },
    CallExpression({ node }) {
      if (
        node.callee.type === "Import" ||
        node.callee.name === "require" ||
        (node.callee.type === "MemberExpression" &&
          node.callee.object.name === "require" &&
          node.callee.property.name === "resolve")
      )
        checkSpecifier(node.arguments[0]);
    },
    ExportNamedDeclaration({ node }) {
      if (node.source) checkSpecifier(node.source);
      if (
        node.declaration?.id?.name === "activate" ||
        node.declaration?.declarations?.some((item) => item.id.name === "activate") ||
        node.specifiers.some(
          (item) => item.exported?.name === "activate" || item.exported?.value === "activate",
        )
      )
        throw Error(`Unexpected plugin activation implementation: ${relative}`);
    },
  });
}

/** Resolve actual copied Node entry graphs with import/require package-export conditions.
 * The other roots are already bundled browser scripts, whose input proof is checked separately. */
export async function inspectCode(app, { prune = false, allowFixture = false } = {}) {
  app = path.resolve(app);
  const { metafile, warnings } = await build({
    absWorkingDir: app,
    entryPoints: roots,
    bundle: true,
    platform: "node",
    format: "esm",
    metafile: true,
    write: false,
    outdir: "unused",
    external: ["electron", "*.node"],
    logLevel: "silent",
    treeShaking: false,
  });
  if (warnings.length)
    throw Error(`Unresolved packaged module graph: ${warnings.map(({ text }) => text).join("; ")}`);
  const inputs = Object.keys(metafile.inputs).sort();
  for (const input of inputs) {
    if (path.isAbsolute(input) || input.split("/").includes("..") || forbidden.test(input))
      throw Error(`Forbidden packaged graph input: ${input}`);
    for (const edge of metafile.inputs[input].imports) {
      if (forbidden.test(edge.path) || (!edge.external && !metafile.inputs[edge.path]))
        throw Error(`Unresolved or forbidden packaged graph edge: ${input} -> ${edge.path}`);
    }
  }
  const renderer = await verifyBuildProof(app, "renderer-build.json", rendererRoots);
  const preload = await verifyBuildProof(app, "preload-build.json", ["dist/preload.cjs"]);
  const files = await payloadFiles(app);
  const reachable = new Set(inputs);
  for (const relative of files) {
    if (forbidden.test(relative)) throw Error(`Forbidden packaged implementation: ${relative}`);
    if (relative.endsWith(".map")) throw Error(`Unexpected packaged source map: ${relative}`);
    const file = path.join(app, relative);
    await rejectEmbeddedArchive(file, relative);
    if (!workspaceJS.test(relative)) {
      if (/\.[cm]?js$/.test(relative)) {
        const source = await readFile(file, "utf8");
        if (/\bactivate\b|@jai\/|@tntfx\/jai-core|packages\/plugins/.test(source))
          verifyModuleLoaders(source, relative, { strict: false });
      }
      continue;
    }
    if (bundled.has(relative)) continue;
    if (!reachable.has(relative)) {
      if (!prune) throw Error(`Unexpected unreachable packaged workspace module: ${relative}`);
      await rm(file);
      continue;
    }
    verifyModuleLoaders(await readFile(file, "utf8"), relative);
  }
  const fixture = (await readFile(path.join(app, "dist/main.js"), "utf8")).includes(FIXTURE_MARKER);
  if (fixture !== allowFixture) throw Error(`Unexpected signed fixture adapter state: ${fixture}`);
  return { inputs, graph: metafile.inputs, renderer, preload, fixture };
}

async function payloadManifest(app) {
  const files = [];
  for (const relative of await payloadFiles(app)) {
    if (relative === SEAL) continue;
    // Codesign changes these specific Mach-O files after sealing. Their paths remain sealed and
    // the final full-app inventory records their actual signed hashes.
    files.push({
      path: relative,
      sha256: signedNative.test(relative) ? null : await digestFile(path.join(app, relative)),
    });
  }
  return files;
}

export async function sealCleanPayload(app, { allowFixture = false } = {}) {
  await inspectCode(app, { prune: true, allowFixture });
  await writeFile(
    path.join(app, SEAL),
    JSON.stringify({ format: 1, files: await payloadManifest(app) }, null, 2) + "\n",
    { flag: "wx" },
  );
}

export async function verifyCleanPayload(app, { allowFixture = false } = {}) {
  const manifest = JSON.parse(await readFile(path.join(app, SEAL), "utf8"));
  if (
    manifest.format !== 1 ||
    JSON.stringify(manifest.files) !== JSON.stringify(await payloadManifest(app))
  )
    throw Error("Packaged payload differs from the sealed build inventory");
  return inspectCode(app, { allowFixture });
}
