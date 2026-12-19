// Only the phone application consumes the phone screen library.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { root } from "../scripts/phone-node-surface.mjs";

const src = join(root, "packages/phone-ui/src");
const files = readdirSync(src).filter((file) => file.endsWith(".tsx"));
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");
const importsOf = (text) =>
  [...text.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map((match) => match[1]);

test("the phone-ui package is its files, and imports only itself, @jai/ui, the shared packages, the Markdown reader, lucide-react and react", () => {
  assert.deepEqual(files.sort(), [
    "accounts-parts.tsx",
    "chat-parts.tsx",
    "markdown.tsx",
    "parts.tsx",
    "picture-parts.tsx",
    "planner-parts.tsx",
    "screens.tsx",
    "settings-parts.tsx",
    "tool-choice.tsx",
  ]);
  for (const file of files)
    for (const name of importsOf(read("packages/phone-ui/src", file)))
      assert.ok(
        name.startsWith("./") ||
          name.startsWith("@jai/ui/") ||
          name.startsWith("@jai/chat-state/") ||
          name.startsWith("@jai/working-sign/") ||
          name === "react-markdown" ||
          name === "remark-gfm" ||
          name === "lucide-react" ||
          name === "react",
        `${file} imports ${name}`,
      );
});

test("the phone-ui package does not touch the window, the document or the bridge, and holds no invented name", () => {
  for (const file of files) {
    const text = read("packages/phone-ui/src", file);
    assert.doesNotMatch(
      text,
      /\b(window|document|localStorage|navigator|jaiPhone|electron)\b/,
      file,
    );
    assert.doesNotMatch(text, /Nick|MacBook/, `${file} holds an invented name`);
  }
});

test("only the phone consumes the phone screens and scans their Tailwind classes", () => {
  const app = "apps/mobile";
  assert.equal(
    JSON.parse(read(app, "package.json")).dependencies?.["@jai/phone-ui"] ??
      JSON.parse(read(app, "package.json")).devDependencies?.["@jai/phone-ui"],
    "workspace:*",
    app,
  );
  assert.doesNotMatch(read("apps/desktop/package.json"), /@jai\/phone-ui/);
  assert.doesNotMatch(read("apps/desktop/renderer/src/app.css"), /phone-ui|src\/web/);
  assert.match(read("apps/mobile/src/ui/app.css"), /packages\/phone-ui\/src/);
  assert.match(read("AGENTS.md"), /packages\/phone-ui/);
});

test("no module of the shipped renderer imports the phone's parts or boards", () => {
  const mac = join(root, "apps/desktop/renderer/src/mac");
  for (const file of readdirSync(mac).filter((f) => /\.tsx?$/.test(f))) {
    const text = readFileSync(join(mac, file), "utf8");
    assert.doesNotMatch(text, /phone-ui|\.\.\/phone\//, file);
  }
});
