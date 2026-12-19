// Automatic needs the router plugin's slots. The desktop now builds its engine through the shared
// Core host. Check the desktop-to-Core binding and exercise the actual shared constructor.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createEngine } from "@tntfx/jai-core/host";
import { routers } from "@jai/router-plugin/routers";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const main = readFileSync(join(desktop, "src", "main.ts"), "utf8");

test("the desktop uses Core's engine constructor and Automatic receives the router plugin's routers", async () => {
  const imports = main.match(/const \[([\s\S]*?)\] = await Promise\.all\(\[([\s\S]*?)\]\);/);
  assert.ok(imports, "main.ts loads startup modules in parallel");
  const bindings = [...imports[1].matchAll(/\{([^}]+)\}/g)].map((match) => match[1].trim());
  const modules = [...imports[2].matchAll(/import\("([^"]+)"\)/g)].map((match) => match[1]);
  assert.equal(bindings.length, modules.length);
  assert.equal(
    modules[bindings.findIndex((binding) => binding.split(/,\s*/).includes("createEngine"))],
    "@tntfx/jai-core/host",
  );
  const options = main.match(/engine = createEngine\(\{([^]*?)\n  \}\);/);
  assert.ok(options, "main.ts uses the shared Core constructor");
  assert.doesNotMatch(
    options[1],
    /^ {4}routers(?:,|:)/m,
    "desktop does not override the shared router slots",
  );
  const engine = createEngine({
    dbPath: ":memory:",
    transport: {
      run() {
        throw new Error("unexpected model call");
      },
    },
    routes: [],
    retriever: null,
    knowledgeRoot: null,
    spillRoot: null,
  });
  try {
    assert.equal(
      engine.routers,
      routers,
      "the actual Core engine receives the router plugin's slots",
    );
  } finally {
    await engine.close();
  }
});
