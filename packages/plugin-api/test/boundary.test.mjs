import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { dirname, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// A stranger builds against this package alone, so it can reach nothing of JAI's engine or plugin host.
const root = fileURLToPath(new URL("../", import.meta.url));
const source = resolve(root, "src") + sep;
const json = async (name) => JSON.parse(await readFile(resolve(root, name), "utf8"));
const ALLOWED = ["@tntfx/jai-core-client", "yaml"];

test("plugin-api imports neither the engine nor the plugin host", async () => {
  const files = (await readdir(source, { recursive: true })).filter((name) => name.endsWith(".ts"));
  assert.ok(files.includes("model-runtime.ts"));
  for (const file of files) {
    const path = resolve(source, file);
    const text = await readFile(path, "utf8");
    // `import … from "x"`, `export … from "x"`, `import "x"`, `import("x")` and `require("x")`, types too.
    const named = [
      /^(?:import|export)\b[^;]*?\bfrom\s*["']([^"'\n]+)["']/gm,
      /^import\s*["']([^"'\n]+)["']/gm,
      /\b(?:import|require)\(\s*["']([^"'\n]+)["']/g,
    ].flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1]));
    for (const name of named) {
      if (name.startsWith("."))
        assert.ok(resolve(dirname(path), name).startsWith(source), `${file} leaves src: ${name}`);
      else
        assert.ok(
          isBuiltin(name) ||
            name.startsWith("@jai/plugin-api/") ||
            ALLOWED.some((item) => name === item || name.startsWith(item + "/")),
          `${file} imports ${name}`,
        );
    }
  }
  const { dependencies, devDependencies, peerDependencies } = await json("package.json");
  assert.deepEqual(
    Object.keys({ ...dependencies, ...devDependencies, ...peerDependencies }).sort(),
    ALLOWED,
  );
  const { references } = await json("tsconfig.json");
  assert.deepEqual(references, [{ path: "../core-client" }]);
});
