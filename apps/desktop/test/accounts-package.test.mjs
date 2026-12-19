// @jai/accounts is what the phone's Planner and accounts run on (docs/mobile-step-2-plan.md, S3): no Electron, no child process, and
// nothing from the desktop app. What it reaches is also in the phone's Node-name list (phone-node-surface.test.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { nodeNamesOf, reachedFiles, root } from "../scripts/phone-node-surface.mjs";

const src = join(root, "packages/accounts/src");
const entries = readdirSync(src)
  .filter((file) => file.endsWith(".ts"))
  .map((file) => `packages/accounts/src/${file}`);

test("the accounts package's files import no electron and no node:child_process", () => {
  assert.ok(entries.length >= 13, `only ${entries.length} files`);
  for (const file of entries) {
    const text = readFileSync(join(root, file), "utf8");
    for (const banned of ["electron", "node:child_process", "child_process"])
      assert.ok(
        !new RegExp(`(?:from|import)\\s*\\(?\\s*"${banned}"`).test(text),
        `${file} imports ${banned}`,
      );
  }
});

test("everything the accounts package reaches is outside the desktop app and imports no electron or child process", async () => {
  const { files, externals } = await reachedFiles(entries);
  assert.ok(files.length > entries.length);
  assert.deepEqual(
    files.filter((file) => file.startsWith("apps/")),
    [],
  );
  for (const file of files) {
    const names = await nodeNamesOf(file);
    assert.ok(!names["node:child_process"], `${file} imports node:child_process`);
  }
  assert.deepEqual(
    externals.filter(({ path }) => path === "electron" || /child_process/.test(path)),
    [],
  );
});
