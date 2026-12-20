// Imports every compiled module of the engine and providers, which only the packaged app runs (tests and `pnpm start`
// load the TypeScript source). `pnpm typecheck` writes dist/ first, so `pnpm check` runs this after it.
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const root = join(import.meta.dirname, "..");
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  );
let count = 0,
  failed = 0;
const packages = [
  "engine",
  "providers",
  "plugin-api",
  "plugin-host",
  "native-shell",
  "plugin-store",
  "accounts",
  "account-auth",
  "chat-state",
  "core",
  "core-host",
  "core-client",
  "theme",
  "memory-retrieval",
].concat(
  readdirSync(join(root, "packages", "plugins"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `plugins/${entry.name}`),
);
for (const name of packages) {
  const dist = join(root, "packages", name, "dist");
  // A compiled file whose source is gone is left over from an earlier build (tsc -b does not remove it), and is not checked.
  const source = (file) =>
    file.replace(`${dist}/`, join(root, "packages", name, "src/")).replace(/\.js$/, ".ts");
  for (const file of walk(dist).filter(
    (file) =>
      file.endsWith(".js") &&
      !/(?:^|\/)(?:fixture-)?cli\.js$/.test(file) &&
      !/(?:^|\/)node-bootstrap\.js$/.test(file) &&
      existsSync(source(file)),
  )) {
    count++;
    try {
      await import(pathToFileURL(file).href);
    } catch (error) {
      failed++;
      console.error(`${relative(root, file)}: ${error.message}`);
    }
  }
}
if (!count) {
  console.error("No compiled modules found: run pnpm typecheck first.");
  process.exitCode = 1;
} else if (failed) process.exitCode = 1;
else console.log(`Imported ${count} compiled modules.`);
