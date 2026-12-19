import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  emptyThemeStore,
  installTheme,
  parseTheme,
  removeTheme,
  selectTheme,
} from "@tntfx/jai-theme";
import { createThemeStore } from "../src/theme-store.ts";

const forest = parseTheme(
  readFileSync(new URL("../../../examples/themes/forest.jaitheme", import.meta.url), "utf8"),
);
const ocean = parseTheme(
  readFileSync(new URL("../../../examples/themes/ocean.jaitheme", import.meta.url), "utf8"),
);
function profile(t) {
  const dir = mkdtempSync(join(tmpdir(), "jai-theme-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("install, replace, select and remove persist one file and reject stale updates", (t) => {
  const dir = profile(t);
  const storage = createThemeStore(dir);
  const initial = storage.read();
  assert.deepEqual(initial, { store: emptyThemeStore(), recovered: false, revision: "missing" });
  let snapshot = storage.write(installTheme(initial.store, forest), initial.revision);
  assert.equal(snapshot.store.activeId, forest.id);
  assert.deepEqual(readdirSync(dir), ["themes.json"]);
  assert.equal(statSync(join(dir, "themes.json")).mode & 0o777, 0o600);
  assert.throws(() => storage.write(initial.store, initial.revision), /changed/);
  const replacement = { ...forest, name: "Forest Revised" };
  snapshot = storage.write(
    installTheme(snapshot.store, replacement, { replace: true }),
    snapshot.revision,
  );
  snapshot = storage.write(installTheme(snapshot.store, ocean), snapshot.revision);
  snapshot = storage.write(selectTheme(snapshot.store, forest.id), snapshot.revision);
  snapshot = storage.write(removeTheme(snapshot.store, forest.id), snapshot.revision);
  assert.equal(snapshot.store.activeId, null);
  assert.deepEqual(snapshot.store.themes, [ocean]);
  assert.deepEqual(createThemeStore(dir).read(), snapshot);
  assert.deepEqual(readdirSync(dir), ["themes.json"]);
});

test("failed atomic replacement leaves the previous document byte-for-byte intact", (t) => {
  const dir = profile(t);
  const owner = createThemeStore(dir);
  const before = owner.write(installTheme(emptyThemeStore(), forest), owner.read().revision);
  const previous = readFileSync(join(dir, "themes.json"));
  const interrupted = createThemeStore(dir, () => {
    throw new Error("simulated replacement interruption");
  });
  assert.throws(
    () => interrupted.write(installTheme(before.store, ocean), before.revision),
    /previous selection is unchanged/,
  );
  assert.deepEqual(readFileSync(join(dir, "themes.json")), previous);
  assert.deepEqual(owner.read(), before);
  writeFileSync(
    join(dir, ".jai-themes-12345678-1234-1234-1234-123456789abc.tmp"),
    "interrupted bytes",
  );
  assert.deepEqual(createThemeStore(dir).read(), before);
  assert.deepEqual(readdirSync(dir), ["themes.json"]);
});

test("broken data recovers to built-in and inaccessible files cannot overwrite another profile", (t) => {
  const dir = profile(t);
  const file = join(dir, "themes.json");
  const owner = createThemeStore(dir);
  writeFileSync(file, "{broken");
  const invalid = owner.read();
  assert.equal(invalid.recovered, true);
  assert.deepEqual(invalid.store, emptyThemeStore());
  const after = owner.write(installTheme(invalid.store, forest), invalid.revision);
  assert.equal(after.recovered, false);
  const other = profile(t);
  const otherFile = join(other, "themes.json");
  writeFileSync(otherFile, "original");
  const linked = profile(t);
  symlinkSync(otherFile, join(linked, "themes.json"));
  const unsafe = createThemeStore(linked);
  assert.throws(() => unsafe.read(), /Could not read/);
  assert.throws(() => unsafe.write(emptyThemeStore(), "missing"), /Could not read/);
  assert.equal(readFileSync(otherFile, "utf8"), "original");
});

test("a FIFO at the theme storage path is refused without blocking the synchronous pre-paint read", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const profile = await mkdtemp(join(tmpdir(), "jai-theme-fifo-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  execFileSync("mkfifo", [join(profile, "themes.json")]);
  assert.throws(() => createThemeStore(profile).read(), /not a file/);
});
