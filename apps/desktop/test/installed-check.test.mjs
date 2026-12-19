import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The installed JAI.app is told from a run from source by `process.defaultApp` (main.ts `installed`), never by `app.isPackaged`: that is
// false in the installed app too, since its executable is still named Electron, and every feature behind it (waking the Mac, the login
// item, the packaged Gmail client) was off in the installed app because of it.

const src = new URL("../src/", import.meta.url).pathname;

test("no code in the main process asks app.isPackaged", () => {
  const found = [];
  for (const name of readdirSync(src).filter((file) => /\.(ts|cts|mts)$/.test(file))) {
    readFileSync(join(src, name), "utf8")
      .split("\n")
      .forEach((line, index) => {
        const code = line.replace(/\/\/.*$/, "").trim();
        if (code.startsWith("*") || code.startsWith("/*")) return;
        if (/\bapp\.isPackaged\b/.test(code)) found.push(`${name}:${index + 1}`);
      });
  }
  assert.deepEqual(found, []);
});

test("main decides once from process.defaultApp", () => {
  const main = readFileSync(join(src, "main.ts"), "utf8");
  assert.match(main, /const installed = process\.defaultApp !== true;/);
});
