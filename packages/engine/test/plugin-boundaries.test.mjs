import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const packages = join(import.meta.dirname, "..", "..");
const slots = readdirSync(join(packages, "plugins"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

const sources = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : /\.[cm]?tsx?$/.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  );
// An import or re-export statement, a dynamic import or a require: not the word "from" in a text the code writes. Comments go first,
// so an apostrophe in one does not end a statement early.
const IMPORT =
  /^(?:import|export)\b[^;'"`=]*?\bfrom\s*["']([^"']+)["']|^import\s*["']([^"']+)["']|(?:\bimport|\brequire|\bcreateRequire)\s*(?:\([^()]*\))?\(\s*["'`]([^"'`]+)["'`]/gm;
// A `//` after a quote or a colon is part of a text or an address, so only one after a space or at the start of a line is a comment.
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const specifiers = (file) =>
  [...code(readFileSync(file, "utf8")).matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? m[3]);

/** What a package's source imports from outside itself: other packages by name, and relative paths that leave the package. */
const outside = (root) => {
  const found = [];
  const escapes = [];
  for (const file of sources(join(root, "src")))
    for (const spec of specifiers(file)) {
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith(".")) {
        const target = relative(root, resolve(dirname(file), spec));
        if (target.startsWith(`..${sep}`)) escapes.push(`${relative(root, file)}: ${spec}`);
        continue;
      }
      found.push(spec);
    }
  return { found, escapes };
};
const listed = (root) =>
  Object.keys(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies ?? {});
const packageName = (spec) =>
  spec
    .split("/")
    .slice(0, spec.startsWith("@") ? 2 : 1)
    .join("/");

test("there is a package for each plugin slot and tool family", () => {
  assert.deepEqual(slots.sort(), [
    "bash",
    "browser",
    "context",
    "files",
    "images",
    "instructions",
    "logger",
    "memory",
    "router",
    "skills",
    "web",
  ]);
});

test("a plugin imports only the plugin API, Node, its own files and what it lists", () => {
  for (const slot of slots) {
    const root = join(packages, "plugins", slot);
    const deps = listed(root);
    const { found, escapes } = outside(root);
    assert.deepEqual(escapes, [], `${slot} plugin reaches out of its package`);
    for (const spec of found) {
      const name = packageName(spec);
      assert.ok(
        deps.includes(name) && name !== "@jai/engine" && !/^@jai\/.+-plugin$/.test(name),
        `${slot} plugin imports ${spec}`,
      );
    }
    for (const name of deps)
      assert.ok(
        !name.startsWith("@jai/") ||
          name === "@jai/plugin-api" ||
          // The compatibility Bash package forwards to the neutral native host service.
          (slot === "bash" && name === "@jai/native-shell"),
        `${slot} plugin depends on ${name}`,
      );
  }
});

test("the plugin API imports only portable Core DTO types, no plugin or engine runtime", () => {
  const root = join(packages, "plugin-api");
  const deps = listed(root);
  const { found, escapes } = outside(root);
  assert.deepEqual(escapes, [], "the plugin API reaches out of its package");
  assert.deepEqual(
    deps.filter((name) => name.startsWith("@jai/") || name.startsWith("@tntfx/jai-")),
    ["@tntfx/jai-core-client"],
  );
  for (const spec of found) {
    assert.ok(deps.includes(packageName(spec)), `the plugin API imports ${spec}`);
    if (spec.startsWith("@jai/") || spec.startsWith("@tntfx/jai-"))
      assert.equal(spec, "@tntfx/jai-core-client/types");
  }
  for (const file of sources(join(root, "src"))) {
    for (const match of code(readFileSync(file, "utf8")).matchAll(IMPORT)) {
      const spec = match[1] ?? match[2] ?? match[3];
      if (spec === "@tntfx/jai-core-client/types")
        assert.match(match[0], /^(?:import|export) type\b/, `${file} imports Core at runtime`);
    }
  }
});

test("standalone Memory retrieval has no host dependencies", () => {
  const root = join(packages, "memory-retrieval");
  assert.deepEqual(listed(root), []);
  assert.deepEqual(outside(root), { found: [], escapes: [] });
});
