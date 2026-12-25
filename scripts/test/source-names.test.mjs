import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// What a plugin's model addresses start with is answered in one place, sourceNames (plugin-api marketplace.ts): a manifest with
// `model` has names of JAI's making. Code that reads the manifest's `routes` or `accountPrefix` itself would miss that.
const root = fileURLToPath(new URL("../../", import.meta.url));
/** The function itself, and the reader that checks the fields. */
const allowed = new Set([
  "packages/plugin-api/src/marketplace.ts",
  "packages/plugin-store/src/manifest.ts",
]);
/** `routes` is also a common name for lists of models, so it counts only on what holds a manifest. */
const direct = [
  /\.accountPrefix\b/,
  /\b(?:manifest|m|before|after)!?\??\.routes\b/,
  /\b(?:manifest|m)!?(?:\?\.)?\[\s*["'](?:routes|accountPrefix)["']\s*\]/,
  /\{[^{}]*\b(?:routes|accountPrefix)\b[^{}]*\}\s*=\s*[\w.!?]*\bmanifest\b/,
];
const reads = (text) => direct.some((pattern) => pattern.test(text));

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      return ["node_modules", "dist", "test"].includes(entry.name) ? [] : sources(path);
    return /\.(?:ts|tsx|cts|mts|mjs|js|astro)$/.test(entry.name) ? [path] : [];
  });
}

test("the check sees the ways of reading the two fields", () => {
  for (const line of [
    "item.manifest.routes.includes(id)",
    "version.manifest?.routes",
    "manifest!.routes[0]",
    "m.routes.length",
    "compare(before.routes, after.routes)",
    "lineage.current.manifest\n  .routes",
    "plugin.accountPrefix",
    'manifest["routes"]',
    "const { id, routes } = version.manifest;",
  ])
    assert.equal(reads(line.replace(/\s*\n\s*\./g, ".")), true, line);
  for (const line of ["await transport.routes()", "review.routes.find(f)", "input.routes"])
    assert.equal(reads(line), false, line);
});

test("only sourceNames reads a manifest's routes and accountPrefix", () => {
  const found = ["apps", "packages", "plugins"]
    .flatMap((dir) => sources(join(root, dir)))
    .filter((path) => !allowed.has(relative(root, path)))
    .filter((path) => reads(readFileSync(path, "utf8").replace(/\s*\n\s*\./g, ".")))
    .map((path) => relative(root, path));
  assert.deepEqual(found, [], "Use sourceNames from @jai/plugin-api/marketplace");
});
