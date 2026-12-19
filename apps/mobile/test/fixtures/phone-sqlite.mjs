// `node --import` this file and `node:sqlite` is the phone's alias (SQLite WebAssembly, every file in memory) for the whole process:
// the engine's own tests, run unchanged, then run on what a phone runs. Only `node:sqlite` is redirected; the rest of Node stays real.
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { aliasPath } from "../../src/node/files.ts";
import { initSqlite } from "../../src/node/sqlite.ts";

await initSqlite();
const alias = pathToFileURL(aliasPath("node:sqlite")).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "node:sqlite") return { url: alias, shortCircuit: true };
    return next(specifier, context);
  },
});
