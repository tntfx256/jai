import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
const design = fileURLToPath(new URL("../", import.meta.url));
const read = (path) => readFileSync(path, "utf8");

test("the design builds offline from just its own editable sources", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "jai-drawings-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const path of ["src", "build.mjs"])
    cpSync(join(design, path), join(cwd, path), { recursive: true });
  function build() {
    execFileSync(process.execPath, ["build.mjs"], { cwd });
    return read(join(cwd, "index.dc.html"));
  }
  const original = build();
  assert.ok(
    original === read(join(design, "index.dc.html")),
    "run pnpm build:design and commit the result",
  );
  assert.doesNotMatch(
    original.slice(0, original.indexOf("<script>")),
    /@import\s|url\(\s*['"]?(?:https?:|file:|\.\.\/)/i,
  );
  function change(path, from, to) {
    const file = join(cwd, "src", path);
    writeFileSync(file, read(file).replace(from, to));
  }
  change(
    "parts/mac-2.html",
    "<!-- mac/window -->\n<div",
    "<!-- mac/window -->\n<div data-new-frame",
  );
  change(
    "boards/desktop/chat.html",
    "<!-- board/conversation -->",
    "<!-- board/conversation -->\n<strong>Edited fixture</strong>",
  );
  const win = new Window({ url: "https://design.invalid/#desktop/chat/conversation" });
  t.after(() => win.close());
  win.document.write(build().replace(/<style>[\s\S]*?<\/style>/, ""));
  win.eval(win.document.querySelector("script").textContent);
  for (const screen of ["conversation", "workspace"]) {
    win.go("desktop", "chat", screen);
    assert.ok(win.document.querySelector("[data-new-frame]"), screen);
    assert.equal(
      win.document.querySelector(".board").textContent.includes("Edited fixture"),
      screen === "conversation",
    );
  }
});

test("design sources stay in focused files", () => {
  const src = join(design, "src");
  for (const name of readdirSync(src, { recursive: true })) {
    if (/\.(css|html|js)$/.test(name))
      assert.ok(read(join(src, name)).trimEnd().split("\n").length <= 1000, name);
  }
});
