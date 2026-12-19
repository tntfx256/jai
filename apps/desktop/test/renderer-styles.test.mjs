import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
const source = (path) => readFileSync(new URL("../renderer/" + path, import.meta.url), "utf8");

test("renderer styles are scoped to the app and loaded once in cascade order", () => {
  const bundle = source("bundle.mjs");
  const files = readdirSync(new URL("../renderer/src/mac/styles/", import.meta.url))
    .filter((f) => f.endsWith(".css"))
    .sort();
  assert.deepEqual(
    [...bundle.matchAll(/"src\/mac\/styles\/([^"]+\.css)"/g)].map((m) => m[1]),
    files,
  );
  for (const file of readdirSync(new URL("../renderer/src/", import.meta.url), {
    recursive: true,
  }).filter((f) => f.endsWith(".css"))) {
    const css = source("src/" + file);
    assert.ok(css.trimEnd().split("\n").length <= 1000, file);
    assert.doesNotMatch(css, /\.design-(?:boards|tools)|docs\/design\/src|\.part-cell\b/);
  }
  assert.doesNotMatch(bundle + source("build.mjs"), /docs\/design|index\.dc\.html|previewPage/);
});

test("queued message actions keep their keyboard outline without preview selectors", () => {
  assert.match(
    source("src/mac/styles/04-settings-chat.css"),
    /\.mq-actions button:focus-visible\s*\{\s*outline: 2px solid var\(--accent\);\s*outline-offset: 2px;\s*box-shadow: none;/,
  );
});
