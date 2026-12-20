// The phone's bundle: built in memory from the entry the phone's Worker will start from.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { bundle } from "../scripts/bundle.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const built = await bundle({ write: false, minify: true });
const filesOf = (output) =>
  Object.keys(built.metafile.outputs[`dist/www/${output}`].inputs).map((file) =>
    relative(repo, join(repo, "apps/mobile", file)),
  );
const inputs = filesOf("worker.js");

test("it builds the page and the Worker, with no Node import left in either", () => {
  assert.deepEqual(built.errors, []);
  for (const output of built.outputFiles) {
    assert.doesNotMatch(output.text, /["'`]node:/, `a node: specifier is left in ${output.path}`);
    assert.doesNotMatch(output.text, /require\(["']node:/);
    console.log(
      `${output.path.split("/").pop()}: ${(output.contents.length / 1024 / 1024).toFixed(2)} MB minified`,
    );
  }
});

test("the page holds the plugin's JavaScript and none of the engine", () => {
  const page = filesOf("main.js");
  assert.ok(page.some((file) => file.endsWith("packages/mobile-native/src/index.ts")));
  assert.ok(
    !page.some((file) => file.includes("packages/engine/") || file.includes("src/node/sqlite")),
  );
});

test("the Worker holds the engine, the providers, the accounts and the phone's tools, and none of the Mac's", () => {
  const has = (part) => inputs.some((file) => file.includes(part));
  for (const part of [
    "packages/engine/src/index.ts",
    "packages/core/src/phone-tools.ts",
    "packages/providers/src/chatgpt.ts",
    "packages/accounts/src/planner.ts",
    "packages/plugins/web/src/tavily.ts",
    "apps/mobile/src/node/sqlite.ts",
  ])
    assert.ok(has(part), `${part} is not in the bundle`);
  for (const part of [
    "apps/desktop/",
    "packages/core/src/mac-tools.ts",
    "packages/plugins/bash/",
    "packages/plugins/browser/",
    "packages/plugins/files/",
    "packages/plugins/images/",
    "electron",
  ])
    assert.ok(!has(part), `${part} is in the bundle`);
});

test("every alias is used by something in the bundle", () => {
  const used = new Set(inputs.filter((file) => file.startsWith("apps/mobile/src/node/")));
  for (const alias of [
    "sqlite",
    "fs",
    "fs-promises",
    "crypto",
    "path",
    "events",
    "os",
    "url",
    "util",
    "zlib",
    "child_process",
    "net",
    "http",
    "buffer",
    "process",
  ])
    assert.ok(
      used.has(`apps/mobile/src/node/${alias}.ts`),
      `${alias} is not used: is its entry in docs/phone-node-surface.json?`,
    );
});

test("the screens are their own bundle: production React, @jai/ui and the phone's parts, and none of the engine, the host or a Node alias", () => {
  const screens = filesOf("ui.js");
  const has = (part) => screens.some((file) => file.includes(part));
  for (const part of [
    "apps/mobile/src/ui/App.tsx",
    "packages/phone-ui/src/screens.tsx",
    "packages/ui/src/components/ui/empty.tsx",
    "packages/chat-state/src/store.ts",
    "packages/phone-ui/src/markdown.tsx",
    "packages/working-sign/src/jai-face.tsx",
    "node_modules/react-markdown/",
    "react-dom/cjs/react-dom-client.production.js",
  ])
    assert.ok(has(part), `${part} is not in the screens`);
  for (const part of [
    "packages/engine/",
    "packages/providers/",
    "apps/mobile/src/host/",
    "apps/mobile/src/node/sqlite",
    "apps/desktop/",
    "electron",
    ".development.js",
  ])
    assert.ok(!has(part), `${part} is in the screens`);
});

test("neither the page nor the Worker holds React, the screens or the Markdown reader", () => {
  for (const output of ["main.js", "worker.js"])
    for (const file of filesOf(output))
      assert.ok(
        !/(?:^|\/)react(?:-dom)?\/|packages\/phone-ui|packages\/working-sign|react-markdown|\/micromark|\/mdast-|apps\/mobile\/src\/ui\//.test(
          file,
        ),
        `${file} is in ${output}`,
      );
});
