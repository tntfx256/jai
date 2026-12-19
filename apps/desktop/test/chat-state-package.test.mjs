// @jai/chat-state is what the Mac's window and the phone's screens share (docs/mobile-step-3-plan.md, P3a): the chats' store, its hooks and
// the delta helpers. It takes nothing from the desktop app, no Electron, no Node module and no DOM, and it is registered wherever a
// workspace package must be for the installed app to hold it (tests run from source would not show one missing).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { root } from "../scripts/phone-node-surface.mjs";

const src = join(root, "packages/chat-state/src");
const files = readdirSync(src).filter((file) => file.endsWith(".ts"));
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");

/** The module names a file imports or re-exports from (static, dynamic and type-only alike). */
function importsOf(text) {
  return [...text.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((match) => match[1]);
}

test("the chat-state package imports only its own files, plugin-api, Core DTOs and the browser-safe session protocol (react only in hooks.ts)", () => {
  assert.deepEqual(files.sort(), [
    "delta-coalescer.ts",
    "delta-sync.ts",
    "desktop-session.ts",
    "hooks.ts",
    "links.ts",
    "ordered-session.ts",
    "store.ts",
    "streaming-markdown.ts",
    "types.ts",
  ]);
  for (const file of files) {
    const text = readFileSync(join(src, file), "utf8");
    const imports = importsOf(text);
    const coreTypes = imports.filter((name) => name === "@tntfx/jai-core-client/types");
    const typeOnlyCoreImports = [
      ...text.matchAll(
        /(?:import|export)\s+type\s+\{[^}]*\}\s+from\s+"@tntfx\/jai-core-client\/types"/g,
      ),
    ];
    assert.equal(coreTypes.length, typeOnlyCoreImports.length, `${file} uses only Core DTO types`);
    for (const name of imports) {
      const ok =
        name.startsWith("./") ||
        (name === "react" && file === "hooks.ts") ||
        name.startsWith("@jai/plugin-api/") ||
        name === "@tntfx/jai-core-client/types" ||
        (name === "@tntfx/jai-core-client/protocol" && file === "ordered-session.ts");
      assert.ok(ok, `${file} imports ${name}`);
    }
  }
});

test("the chat-state package does not touch the window, the document or Electron", () => {
  for (const file of files) {
    const text = readFileSync(join(src, file), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    for (const banned of [/\bwindow\./, /\bdocument\./, /\blocalStorage\b/, /\bipcRenderer\b/])
      assert.ok(!banned.test(text), `${file} uses ${banned}`);
  }
});

test("every workspace package the desktop depends on is in the packaged app's list, and chat-state is built and checked", () => {
  const desktop = JSON.parse(read("apps/desktop/package.json"));
  const listed = new Set(
    [
      ...read("apps/desktop/scripts/package-mac.mjs").matchAll(
        /^\s*"(@(?:jai|tntfx)\/[\w-]+)",\s*$/gm,
      ),
    ].map((match) => match[1]),
  );
  // The UI package is bundled into the renderer, not copied; the others are imported by the main process.
  for (const name of Object.keys(desktop.dependencies ?? {}).filter(
    (n) => n.startsWith("@jai/") || n.startsWith("@tntfx/jai-"),
  ))
    if (name !== "@jai/ui") assert.ok(listed.has(name), `${name} is not in package-mac.mjs`);
  assert.ok(listed.has("@jai/chat-state"));
  assert.match(read("scripts/check-dist.mjs"), /"chat-state"/);
  assert.ok(
    JSON.parse(read("apps/desktop/tsconfig.json")).references.some((ref) =>
      ref.path.endsWith("packages/chat-state"),
    ),
  );
});
