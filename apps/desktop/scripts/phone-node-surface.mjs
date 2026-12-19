// The Node names the phone's build must supply (docs/mobile-step-2-plan.md, S4).
//
// The engine, the providers the phone uses and the phone's tool set run on a phone with Node's modules replaced by the phone's own
// (SQLite over WebAssembly, the Keychain behind `fs`, a native listener behind `http`: docs/adr/0002-mobile-app.md). Those
// replacements can only be as wide as what the code takes from each module. This finds what that is, from the code, so that a change
// that starts to use one more name of a Node module fails a test, with the file that did it, instead of working on the Mac and
// breaking the phone.
//
// How: esbuild bundles each entry point with `node:*` external and lists the source files reached, through relative imports and
// workspace packages alike (an import it cannot resolve fails). Each reached file is stripped of its types by esbuild, which also
// drops type-only and unused imports, and what is left is read for imports of `node:` modules: the names imported, and, for a
// namespace or default import, the properties read off it (`fs.link`; `net.isIP`). A namespace or default import that is used in any
// other way than `alias.name` (passed on, indexed, exported, put in an object) counts as the whole module, written `*`. So does a
// dynamic `import("node:x")` and a `require("node:x")` (esbuild's metafile finds those). Imports that esbuild leaves external and
// that are not `node:` (the bare `process` and `buffer` that a dependency such as `yaml` takes) are listed whole, as `*`.
// TypeScript 7 has no JavaScript parser to use here, so the reading is of esbuild's normalized output, not of a syntax tree; it can
// over-report a name (a local variable named like the import, text inside a string) but, by the rule above, not miss one the code
// uses. Dependencies' own files are not read for `node:` names (only their external imports are listed).
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const root = resolve(here, "../../..");
const require = createRequire(join(here, "../package.json"));
const esbuild = require("esbuild");

/** What runs on a phone, from the repository root. */
export const entryPoints = [
  "apps/mobile/src/app/worker.ts",
  "packages/engine/src/index.ts",
  "packages/engine/src/tools/phone-tools.ts",
  "packages/providers/src/index.ts",
  "packages/providers/src/subscription-auth.ts",
  "packages/providers/src/chatgpt.ts",
  "packages/providers/src/chatgpt-accounts.ts",
  "packages/providers/src/keyed-routers.ts",
  "packages/providers/src/oauth-loopback.ts",
  "packages/accounts/src/planner.ts",
  "packages/accounts/src/email.ts",
  "packages/accounts/src/google.ts",
  "packages/accounts/src/microsoft.ts",
  "packages/accounts/src/planner-cache.ts",
];

export const listFile = join(root, "docs/phone-node-surface.json");

/**
 * What the entry points reach: `files` (the source files, as paths from the root) and `externals` (imports esbuild leaves out
 * that are not plain `node:` imports of a source file: `{ file, path, kind }`).
 */
export async function reachedFiles(entries = entryPoints) {
  const result = await esbuild.build({
    absWorkingDir: root,
    entryPoints: entries,
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "esm",
    external: ["node:*"],
    outdir: "unused",
    logLevel: "silent",
    plugins: [
      {
        // The phone's aliases (apps/mobile/src/node) are what supplies these names, not code that takes them: an import of one stops
        // here, so the aliases and what they take from npm are not read for Node names.
        name: "aliases-are-the-supply",
        setup(build) {
          build.onResolve({ filter: /^\./ }, (args) => {
            const target = resolve(args.resolveDir, args.path).replaceAll("\\", "/");
            return target.includes("/apps/mobile/src/node/")
              ? { path: `alias:${target.split("/").at(-1)}`, external: true }
              : undefined;
          });
        },
      },
    ],
  });
  const inputs = Object.entries(result.metafile.inputs);
  const isDependency = (file) => file.includes("node_modules");
  const files = inputs
    .map(([file]) => file)
    .filter((file) => !isDependency(file))
    .sort();
  const externals = [];
  for (const [file, input] of inputs) {
    for (const item of input.imports) {
      if (!item.external || item.path.startsWith("alias:")) continue;
      const plain =
        item.path.startsWith("node:") && item.kind !== "require-call" && !isDependency(file);
      if (!plain) externals.push({ file, path: item.path, kind: item.kind });
    }
  }
  return { files, externals };
}

const escape = (text) => text.replace(/[$]/g, "\\$");
const identifier = "[A-Za-z_$][\\w$]*";

/** The Node names one file takes: `{ module: Set<name> }`. */
export const nodeNamesOf = (file) =>
  namesOfSource(readFileSync(join(root, file), "utf8"), file.endsWith(".ts") ? "ts" : "js");

/** The same for source text. */
export async function namesOfSource(source, loader = "ts") {
  const { code } = await esbuild.transform(source, { loader, format: "esm", target: "esnext" });
  const names = {};
  const take = (module, name) => (names[module] ??= new Set()).add(name);
  const properties = (alias, module) => {
    // Import statements and the text of quoted strings hold no references to the alias.
    const rest = code
      .replace(/import\s*[^"';]*?\s*from\s*"[^"]+"/g, "")
      .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
    const name = escape(alias);
    // Every reference to the alias: not after a `.` (another object's property), not a key (`{ fs: x }`).
    for (const match of rest.matchAll(
      new RegExp(
        `(?<![\\w$.])${name}(?![\\w$])(?<next>\\s*\\??\\.\\s*(?<property>${identifier}))?`,
        "g",
      ),
    )) {
      const before = rest.slice(0, match.index).trimEnd();
      const after = rest.slice(match.index + alias.length).trimStart();
      if (match.groups.property) take(module, match.groups.property);
      else if (/[{,]$/.test(before) && after.startsWith(":")) continue;
      else take(module, "*");
    }
  };
  // import a, { b as c } from "node:x"   import * as n from "node:x"   import "node:x"
  for (const match of code.matchAll(/import\s*([^"';]*?)\s*from\s*"(node:[^"]+)"/g)) {
    const [, clause, module] = match;
    const named = clause.match(/\{([^}]*)\}/)?.[1];
    for (const part of named?.split(",") ?? []) {
      const name = part.trim().split(/\s+as\s+/)[0];
      if (!name) continue;
      take(module, name);
      const alias = part.trim().split(/\s+as\s+/)[1];
      if (name === "default" && alias) properties(alias, module);
    }
    const star = clause.match(/\*\s+as\s+(\S+)/)?.[1];
    if (star) properties(star, module);
    const lead = clause
      .replace(/\{[^}]*\}/, "")
      .replace(/\*\s+as\s+\S+/, "")
      .replace(/,/g, "")
      .trim();
    if (lead) properties(lead, module);
  }
  for (const match of code.matchAll(/import\s*"(node:[^"]+)"/g)) take(match[1], "*");
  for (const match of code.matchAll(/import\(\s*"(node:[^"]+)"\s*\)/g)) take(match[1], "*");
  for (const match of code.matchAll(/export\s*(?:\*|\{[^}]*\})\s*from\s*"(node:[^"]+)"/g))
    take(match[1], "*");
  return names;
}

/**
 * The whole surface: `{ surface: { module: [name…] }, users: { "module name": [file…] } }`, both sorted, from the entry points'
 * reached files.
 */
export async function phoneNodeSurface(entries = entryPoints) {
  const { files, externals } = await reachedFiles(entries);
  const surface = {};
  const users = {};
  const add = (module, name, file) => {
    (surface[module] ??= new Set()).add(name);
    (users[`${module} ${name}`] ??= []).push(file);
  };
  for (const file of files) {
    for (const [module, set] of Object.entries(await nodeNamesOf(file)))
      for (const name of set) add(module, name, file);
  }
  for (const { file, path } of externals) add(path, "*", file);
  const sorted = Object.fromEntries(
    Object.keys(surface)
      .sort()
      .map((module) => [module, [...surface[module]].sort()]),
  );
  return { surface: sorted, users, files };
}

export const readList = () => JSON.parse(readFileSync(listFile, "utf8"));
