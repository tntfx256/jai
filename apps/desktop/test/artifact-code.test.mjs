import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FIXTURE_MARKER,
  validateCompiledOutputs,
  inspectCode,
  sealCleanPayload,
  verifyCleanPayload,
  writeBuildProof,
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

test("clean payload proof binds files to graph and rejects unexpected copied code and hidden archives", async (t) => {
  const { app, put } = await fixture(t);
  await sealCleanPayload(app);
  const result = await verifyCleanPayload(app);
  assert.ok(result.inputs.includes("dist/main.js"));
  await put("node_modules/legitimate/nested/image.png", Buffer.from("PK\x03\x04"));
  await assert.rejects(inspectCode(app), /archive bytes/);
  await assert.rejects(verifyCleanPayload(app), /sealed build inventory/);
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
  await assert.rejects(sealCleanPayload(app, { allowFixture: true }));
});
