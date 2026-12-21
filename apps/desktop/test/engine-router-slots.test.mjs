// The installed desktop starts with empty slots. Preview retains its explicit bundled router composition.
// Exercise both shared constructors, and verify each desktop entry point selects the corresponding host.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createEngine } from "@tntfx/jai-core/host";
import { createEngine as createNeutralEngine } from "@jai/core-host";
import { routers } from "@jai/router-plugin/routers";

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const main = readFileSync(join(desktop, "src", "main.ts"), "utf8");

test("the installed desktop starts with no bundled router, while explicit preview retains the router plugin's slots", async () => {
  assert.match(
    main,
    /const preview =[^]*?installedPluginConfig\s*\? undefined\s*:\s*await Promise.all\(\[\s*import\("@tntfx\/jai-core\/host"\)/,
  );
  assert.match(main, /const createEngine = preview\?\.\[0\]\.createEngine/);
  assert.match(main, /else\s+engine = createEngine!\(\{/);
  assert.match(main, /installedHost = await startInstalledDesktop\(/);
  const installed = readFileSync(join(desktop, "src", "installed-core.ts"), "utf8");
  assert.match(installed, /import \{ createEngine \} from "@jai\/core-host"/);
  assert.match(installed, /const core = \(engine = createEngine\(/);
  const options = {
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
  };
  const preview = createEngine(options);
  const neutral = createNeutralEngine(options);
  try {
    assert.equal(preview.routers, routers, "explicit preview still receives the bundled router");
    assert.equal(
      Object.keys(neutral.routers ?? {}).length,
      0,
      "installed Core starts with no routers",
    );
  } finally {
    await preview.close();
    await neutral.close();
  }
});
