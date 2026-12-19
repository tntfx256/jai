// `node --import` this file and every Node module the phone replaces is the phone's alias for the whole process (SQLite WebAssembly,
// the in-memory `fs`, the `net` and `crypto` written out, ...): the host's tests run on what a phone runs, not on Node's own `fs`,
// `child_process` or `crypto`. The test runner's own modules are loaded before this and stay Node's; a test file therefore reads no
// files of its own.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { aliasFiles, aliasPath } from "../../src/node/files.ts";
import { initSqlite } from "../../src/node/sqlite.ts";

// Two files a test needs to compare, read here with Node's own `fs`, before the aliases replace it.
const repo = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
globalThis.phoneRepoText = {
  bridge: repo("../../src/host/bridge.ts"),
  preload: repo("../../../desktop/src/preload.cts"),
};

// The phone's `process` says it is not a Mac (src/node/process.ts); the engine's own code asks (the local embeddings are macOS only).
Object.defineProperty(process, "platform", { value: "phone" });

await initSqlite();
// `buffer` and `process` are not `node:` names: a dependency imports them bare, and the alias for `buffer` itself imports the npm package
// of that name, so the build maps them and Node keeps its own here.
const aliases = new Map(
  Object.keys(aliasFiles)
    .filter((name) => name.startsWith("node:"))
    .map((name) => [name, pathToFileURL(aliasPath(name)).href]),
);
registerHooks({
  resolve(specifier, context, next) {
    const url = aliases.get(specifier);
    if (url) return { url, shortCircuit: true };
    return next(specifier, context);
  },
});
