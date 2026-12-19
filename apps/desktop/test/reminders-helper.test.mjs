// Apple Reminders' helper (reminders-helper/) without running it: it has no call that changes anything, and the build and the package
// carry it. macOS grants Reminders as full access only, so the first is what "JAI only reads" rests on.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the helper only reads: nothing in it saves, removes or commits", () => {
  const source = read("../reminders-helper/reminders-helper.swift").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(source, /\.(save|remove|commit|saveCalendar|removeCalendar|reset)\s*\(/);
  assert.doesNotMatch(source, /EKReminder\s*\(|EKCalendar\s*\(/);
  // No reminder, list or store is written to through a property either.
  assert.doesNotMatch(source, /\b(reminder|list|store)\.\w+\s*=[^=]/);
});

test("pnpm build compiles it, and the package requires it and signs it before the app", () => {
  const build = JSON.parse(read("../package.json")).scripts.build;
  assert.match(build, /node scripts\/build-reminders-helper\.mjs/);
  const source = read("../scripts/package-mac.mjs").replace(/\/\/.*$/gm, "");
  assert.match(source, /path\.join\(desktop, "dist\/reminders-helper"\),/);
  const sign = source.indexOf('signHelper(path.join(target, "dist/reminders-helper"), identity)');
  assert.ok(sign > 0);
  assert.ok(sign < source.indexOf("signApp(destination, identity)"));
});
