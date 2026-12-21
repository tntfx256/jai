import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, cp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { decodePnpmIndex } from "../scripts/pnpm-store-index.mjs";
import {
  FIXTURE_MARKER,
  validateCompiledOutputs,
  inspectCode,
  sealCleanPayload,
  verifyCleanPayload,
  writeBuildProof,
  dependencySourceInventory,
  digestFile,
} from "../scripts/artifact-code.mjs";

async function fixture(t) {
  const app = await mkdtemp(path.join(tmpdir(), "jai-payload-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  const put = async (relative, contents = "export {};\n") => {
    const file = path.join(app, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents);
  };
  await put("package.json", '{"type":"module"}');
  for (const file of ["main.js", "preload.cjs", "plugin-utility-bootstrap.cjs"])
    await put(`dist/${file}`, file.endsWith(".cjs") ? "module.exports = {};" : "export {};\n");
  const renderer = [
    "appearance.js",
    "renderer.js",
    "chunks/codemirror.js",
    "chunks/pdf.js",
    "chunks/xterm.js",
    "dictation-worklet.js",
  ];
  for (const file of renderer) await put(`dist/${file}`);
  await writeBuildProof(
    path.join(app, "dist"),
    "renderer-build.json",
    ["apps/desktop/renderer/src/mac/JaiApp.tsx"],
    renderer,
  );
  await writeBuildProof(
    path.join(app, "dist"),
    "preload-build.json",
    ["apps/desktop/src/preload.cts"],
    ["preload.cjs"],
  );
  return { app, put };
}

async function tarballIndex(source, names) {
  const index = {};
  for (const name of names) {
    const file = await readFile(path.join(source, name));
    index[name] = { digest: createHash("sha512").update(file).digest("hex"), size: file.length };
  }
  return index;
}

test("pinned pnpm store record decoder reads record definitions and references, rejecting invalid data", () => {
  const encoded = Buffer.from("92d4724092a161a1620102400304", "hex");
  assert.deepEqual(
    decodePnpmIndex(encoded).map((item) => ({ ...item })),
    [
      { a: 1, b: 2 },
      { a: 3, b: 4 },
    ],
  );
  assert.throws(() => decodePnpmIndex(encoded.subarray(0, -1)), /Truncated/);
  assert.throws(() => decodePnpmIndex(Buffer.concat([encoded, Buffer.of(0)])), /Trailing/);
});

test("clean payload proof binds files to graph and rejects unexpected copied code and hidden archives", async (t) => {
  const { app, put } = await fixture(t);
  await sealCleanPayload(app, { dependencies: [] });
  const result = await verifyCleanPayload(app);
  assert.ok(result.inputs.includes("dist/main.js"));
  await put("node_modules/legitimate/nested/image.png", Buffer.from("PK\x03\x04"));
  await assert.rejects(inspectCode(app), /archive bytes/);
  await assert.rejects(verifyCleanPayload(app), /Unexpected copied dependency file/);
  await rm(path.join(app, "node_modules/legitimate/nested/image.png"));
  await put(
    "node_modules/legitimate/nested/asset.dat",
    JSON.stringify({ extensions: { "io.tntfx.jai": { id: "example/hidden" } } }),
  );
  await assert.rejects(inspectCode(app), /plugin or pack manifest/);
  await rm(path.join(app, "node_modules/legitimate/nested/asset.dat"));
  await put("node_modules/legitimate/nested/helper.js", "export const activate = () => ({});");
  await assert.rejects(inspectCode(app), /plugin activation implementation/);
  await rm(path.join(app, "node_modules/legitimate/nested/helper.js"));
  await put("dist/unknown.js");
  await assert.rejects(inspectCode(app), /unreachable packaged workspace module/);
  await assert.rejects(verifyCleanPayload(app), /sealed build inventory/);
  await rm(path.join(app, "dist/unknown.js"));
  await put("dist/main.js", `export const other = true;`);
  await assert.rejects(verifyCleanPayload(app), /sealed build inventory/);
});

test("workspace build and the actual graph reject new names, activation code and unresolved imports", async (t) => {
  const { app, put } = await fixture(t);
  await put("src/main.ts");
  await put("src/plugin-utility-bootstrap.cts");
  await put("dist/shadow.js");
  await assert.rejects(
    validateCompiledOutputs(path.join(app, "src"), path.join(app, "dist"), { desktop: true }),
    /shadow.js/,
  );
  await put("dist/main.js", `import './shadow.js';`);
  await put("dist/shadow.js", `export function activate() {}`);
  await assert.rejects(inspectCode(app), /plugin activation implementation/);
  await put("dist/main.js", `import '@jai/memory-plugin';`);
  await assert.rejects(inspectCode(app), /Could not resolve/);
  await put("dist/main.js", `await import(process.env.UNKNOWN_PATH);`);
  await assert.rejects(inspectCode(app), /Unreviewed dynamic module load/);
});

test("bundle proof and the signed-fixture marker are independently checked", async (t) => {
  const { app, put } = await fixture(t);
  await put("dist/main.js", `console.log(${JSON.stringify(FIXTURE_MARKER)});`);
  await assert.rejects(inspectCode(app), /signed fixture adapter state/);
  assert.equal((await inspectCode(app, { allowFixture: true })).fixture, true);
  await put("dist/renderer.js", "export const injected = true;");
  await assert.rejects(inspectCode(app, { allowFixture: true }), /Bundle output changed/);
  await symlink("/tmp", path.join(app, "unexpected"));
  await assert.rejects(sealCleanPayload(app, { allowFixture: true, dependencies: [] }));
});

test("pre-copy dependency provenance rejects unreviewed CommonJS and renamed resources before and after sealing", async (t) => {
  const { app, put } = await fixture(t);
  const source = await mkdtemp(path.join(tmpdir(), "jai-dependency-source-"));
  t.after(() => rm(source, { recursive: true, force: true }));
  await writeFile(
    path.join(source, "package.json"),
    JSON.stringify({ name: "legitimate", version: "1.0.0" }),
  );
  await writeFile(path.join(source, "safe.cjs"), "module.exports = {};");
  const index = await tarballIndex(source, ["package.json", "safe.cjs"]);
  const snapshot = () =>
    dependencySourceInventory(source, "sha512-Zml4dHVyZQ==", () => true, index);
  await writeFile(path.join(source, "innocent.cjs"), "module.exports={activate(){return {}}}");
  await assert.rejects(snapshot(), /Unexpected installed dependency source file.*innocent.cjs/);
  await rm(path.join(source, "innocent.cjs"));
  await writeFile(path.join(source, "image.dat"), "unindexed arbitrary resource");
  await assert.rejects(snapshot(), /Unexpected installed dependency source file.*image.dat/);
  await rm(path.join(source, "image.dat"));
  await writeFile(path.join(source, "safe.cjs"), "module.exports={activate(){return {}}}");
  await assert.rejects(snapshot(), /Installed dependency differs from verified tarball/);
  await writeFile(path.join(source, "safe.cjs"), "module.exports = {};");
  const expected = await snapshot();
  const destination = path.join(app, "node_modules/legitimate");
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(source, destination, { recursive: true });
  const injection = "node_modules/legitimate/innocent.cjs";
  await put(injection, "module.exports={activate(){return {}}}");
  await assert.rejects(
    sealCleanPayload(app, { dependencies: [expected] }),
    /Unexpected copied dependency file.*innocent.cjs/,
  );
  await rm(path.join(app, injection));
  await put("node_modules/legitimate/nested/picture.dat", "arbitrary bytes with an innocuous name");
  await assert.rejects(
    sealCleanPayload(app, { dependencies: [expected] }),
    /Unexpected copied dependency file.*picture.dat/,
  );
  await rm(path.join(app, "node_modules/legitimate/nested/picture.dat"));
  await put("node_modules/legitimate/nested/picture.dat", Buffer.from("PK\x03\x04"));
  await assert.rejects(
    sealCleanPayload(app, { dependencies: [expected] }),
    /Unexpected copied dependency file.*picture.dat/,
  );
  await rm(path.join(app, "node_modules/legitimate/nested/picture.dat"));
  await put("node_modules/legitimate/safe.cjs", "module.exports={activate(){return {}}}");
  await assert.rejects(
    sealCleanPayload(app, { dependencies: [expected] }),
    /Copied dependency file changed/,
  );
  await cp(path.join(source, "safe.cjs"), path.join(destination, "safe.cjs"));
  // Even a file present in an otherwise legitimate source inventory must pass the independent
  // archive checks. The dependency proof does not grant permission to ship plugin packages.
  await writeFile(path.join(source, "archive.data"), Buffer.from("PK\x03\x04"));
  await cp(path.join(source, "archive.data"), path.join(destination, "archive.data"));
  const archivedSource = await dependencySourceInventory(
    source,
    "sha512-Zml4dHVyZQ==",
    () => true,
    await tarballIndex(source, ["package.json", "safe.cjs", "archive.data"]),
  );
  await assert.rejects(sealCleanPayload(app, { dependencies: [archivedSource] }), /archive bytes/);
  await rm(path.join(source, "archive.data"));
  await rm(path.join(destination, "archive.data"));
  await assert.rejects(sealCleanPayload(app), /pre-copy dependency inventory/);
  await sealCleanPayload(app, { dependencies: [expected] });
  assert.deepEqual((await verifyCleanPayload(app)).dependencies, [expected]);
  // Re-sealing the broad payload inventory alone must not bless an extra dependency file.
  await put(injection, "module.exports={activate(){return {}}}");
  const seal = path.join(app, "payload-inventory.json");
  const manifest = JSON.parse(await readFile(seal, "utf8"));
  manifest.files.push({ path: injection, sha256: await digestFile(path.join(app, injection)) });
  manifest.files.sort((a, b) => a.path.localeCompare(b.path));
  await writeFile(seal, JSON.stringify(manifest));
  await assert.rejects(verifyCleanPayload(app), /Unexpected copied dependency file.*innocent.cjs/);
});
