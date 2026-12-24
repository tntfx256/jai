import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { fixture, fixtureFiles, namespace } from "../../packages/plugin-store/test/fixtures.mjs";

const cli = fileURLToPath(new URL("../plugin-pack.mjs", import.meta.url));

test("the packager refuses what the installer would refuse, and writes nothing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "jai-pack-refusal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, change, reason] of [
    ["tool", { kinds: ["tool"], choices: [] }, /adds a tool/],
    ["both", { kinds: ["context", "skills"] }, /one plugin is one part/],
  ]) {
    const manifest = fixture();
    Object.assign(manifest.extensions[namespace], change);
    const source = join(root, name);
    for (const [file, bytes] of fixtureFiles(manifest)) {
      await mkdir(dirname(join(source, file)), { recursive: true });
      await writeFile(join(source, file), bytes);
    }
    await assert.rejects(
      promisify(execFile)(process.execPath, [cli, "plugin", source, join(root, "out"), "1.0.0"]),
      (error) => reason.test(error.stderr),
    );
  }
  assert.deepEqual((await readdir(root)).sort(), ["both", "tool"]);
});
