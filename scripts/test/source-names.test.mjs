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
/**
 * `routes` is also a common name for lists of models, so it counts only on what holds a manifest: something named `manifest…`, `m`,
 * `before` or `after`, or a name the file types as a JaiPluginManifest or assigns a manifest to. This matches text, not types: a
 * manifest that gets another name any other way (returned by a function not named `manifest…`, an array item, an untyped callback
 * parameter) is not seen.
 */
const holders = (text) => {
  const named = [
    ...text.matchAll(/\b(\w+)\??\s*:\s*(?:Readonly<\s*)?JaiPluginManifest\b/g),
    ...text.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*[\w.!?]*\bmanifest\b\s*[;\n]/g),
  ].map((match) => match[1]);
  return `(?:manifest\\w*|m|before|after${named.map((name) => "|" + name).join("")})`;
};
function reads(text) {
  const joined = text.replace(/\s*\n\s*\./g, ".");
  const holder = holders(joined);
  // The manifest itself, what a `manifest…()` call returns, or a cast to one.
  const receiver = `(?:\\b${holder}(?:\\([^()]*\\))?!?|as JaiPluginManifest\\))`;
  const field = "(?:routes|accountPrefix)";
  const fields = `\\{[^{}]*\\b${field}\\b[^{}]*\\}`;
  return [
    /\.accountPrefix\b/,
    new RegExp(`${receiver}\\??\\.routes\\b`),
    new RegExp(`${receiver}(?:\\?\\.)?\\[\\s*["']${field}["']\\s*\\]`),
    // Destructured from one, or in a parameter typed as one.
    new RegExp(`${fields}\\s*=\\s*[\\w.!?]*\\b${holder}\\b`),
    new RegExp(`${fields}\\s*:\\s*(?:Pick<\\s*)?JaiPluginManifest\\b`),
  ].some((pattern) => pattern.test(joined));
}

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
    "const { routes } = m;",
    "manifestFor(binding).routes",
    "(data as JaiPluginManifest).routes",
    "function of(declared: JaiPluginManifest) {\n  return declared.routes;\n}",
    "const declared = version.manifest;\n  declared.routes",
    "({ id, routes }: JaiPluginManifest) => routes",
    "({ routes }: Pick<JaiPluginManifest, 'routes'>) => routes",
  ])
    assert.equal(reads(line), true, line);
  for (const line of ["await transport.routes()", "review.routes.find(f)", "input.routes"])
    assert.equal(reads(line), false, line);
});

test("only sourceNames reads a manifest's routes and accountPrefix", () => {
  const found = ["apps", "packages", "plugins"]
    .flatMap((dir) => sources(join(root, dir)))
    .filter((path) => !allowed.has(relative(root, path)))
    .filter((path) => reads(readFileSync(path, "utf8")))
    .map((path) => relative(root, path));
  assert.deepEqual(found, [], "Use sourceNames from @jai/plugin-api/marketplace");
});
