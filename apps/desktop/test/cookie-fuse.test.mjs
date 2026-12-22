import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FuseState, FuseV1Options, getCurrentFuseWire } from "@electron/fuses";
import {
  assertReleaseFuses,
  checkCookieFuse,
  cookieEncryptionIsOn,
  enableCookieEncryption,
  setPackageFuses,
} from "../scripts/cookie-fuse.mjs";

// The fuse step of the build, over a file made to look like the Electron Framework binary (the fuse is a
// sentinel, a version byte, a length byte and one byte per fuse): the real @electron/fuses reads and writes it. Nothing here runs
// Electron or a signing tool. cookie-encryption-electron.test.mjs flips the fuse on a real copy of Electron and runs it.
const SENTINEL = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";
const [OFF, ON] = [FuseState.DISABLE, FuseState.ENABLE];
// Electron 45.7's wire as shipped: RunAsNode, EnableCookieEncryption, NodeOptions, NodeCliInspect, AsarIntegrity, OnlyLoadAppFromAsar,
// BrowserProcessSpecificV8Snapshot, GrantFileProtocolExtraPrivileges, WasmTrapHandlers.
const STOCK = [ON, OFF, ON, ON, OFF, OFF, OFF, ON, ON];
const COOKIES = FuseV1Options.EnableCookieEncryption;
const {
  RunAsNode: NODE_MODE,
  EnableNodeOptionsEnvironmentVariable: NODE_OPTIONS,
  EnableNodeCliInspectArguments: INSPECT,
} = FuseV1Options;
const withStates = (changes) => STOCK.map((s, i) => changes[i] ?? s);
const RELEASE = withStates({
  [NODE_MODE]: OFF,
  [COOKIES]: ON,
  [NODE_OPTIONS]: OFF,
  [INSPECT]: OFF,
});

function fakeElectron(dir, wire = STOCK) {
  const app = join(dir, "Fake.app");
  const file = join(app, "Contents/Frameworks/Electron Framework.framework/Electron Framework");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    Buffer.concat([
      Buffer.from("some code, then "),
      Buffer.from(SENTINEL),
      Buffer.from([1, wire.length, ...wire]),
      Buffer.from(" and more code"),
    ]),
  );
  return { app, file };
}
const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jai-fuse-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const wireOf = (states) => ({ version: "1", ...Object.fromEntries(states.map((s, i) => [i, s])) });

test("it turns cookie encryption on in the framework binary and leaves every other fuse and byte as they were", async (t) => {
  const { app, file } = fakeElectron(temp(t));
  const bytesBefore = readFileSync(file);
  const { before, after } = await enableCookieEncryption(app);
  assert.equal(before[COOKIES], OFF);
  assert.equal(after[COOKIES], ON);
  assert.deepEqual(
    await getCurrentFuseWire(app),
    wireOf(STOCK.map((s, i) => (i === COOKIES ? ON : s))),
  );
  const bytesAfter = readFileSync(file);
  const diffs = [...bytesAfter].flatMap((byte, i) => (byte === bytesBefore[i] ? [] : [i]));
  assert.equal(bytesAfter.length, bytesBefore.length);
  assert.equal(diffs.length, 1, "one byte of the file changed");
  assert.equal(bytesAfter[diffs[0]], ON);
  assert.equal(await cookieEncryptionIsOn(app), true);
});

test("a binary that already has the fuse on stays on", async (t) => {
  const { app } = fakeElectron(
    temp(t),
    STOCK.map((s, i) => (i === COOKIES ? ON : s)),
  );
  assert.equal(await cookieEncryptionIsOn(app), true);
  await enableCookieEncryption(app);
  assert.equal(await cookieEncryptionIsOn(app), true);
});

test("it fails the build when the fuse is not on after the flip", async () => {
  const wires = [wireOf(STOCK), wireOf(STOCK)];
  const read = async () => wires.shift();
  await assert.rejects(
    enableCookieEncryption("x.app", { read, flip: async () => 1 }),
    /EnableCookieEncryption is not on after flipping it \(it is DISABLE\).*plain text/,
  );
  // A fuse the binary has marked removed cannot be turned on either.
  const removed = [wireOf(STOCK.map((s, i) => (i === COOKIES ? FuseState.REMOVED : s)))];
  await assert.rejects(
    enableCookieEncryption("x.app", { read: async () => removed[0], flip: async () => 1 }),
    /is not on after flipping it \(it is REMOVED\)/,
  );
});

test("it fails the build when any other fuse changed, naming it", async () => {
  const flipped = (index, to) =>
    wireOf(STOCK.map((s, i) => (i === COOKIES ? ON : i === index ? to : s)));
  for (const [index, to, name] of [
    [FuseV1Options.RunAsNode, OFF, "RunAsNode"],
    [FuseV1Options.OnlyLoadAppFromAsar, ON, "OnlyLoadAppFromAsar"],
    [FuseV1Options.WasmTrapHandlers, OFF, "WasmTrapHandlers"],
  ]) {
    const wires = [wireOf(STOCK), flipped(index, to)];
    await assert.rejects(
      enableCookieEncryption("x.app", { read: async () => wires.shift(), flip: async () => 1 }),
      new RegExp(`${name} changed from .* to .*: only EnableCookieEncryption may change`),
      name,
    );
  }
  // A fuse that appeared or vanished, and a changed wire version, are changes too.
  assert.throws(
    () => checkCookieFuse(wireOf(STOCK), { ...wireOf(STOCK), [COOKIES]: ON, 9: ON }),
    /fuse 9 changed/,
  );
  assert.throws(
    () => checkCookieFuse(wireOf(STOCK), { ...wireOf(STOCK), [COOKIES]: ON, version: "2" }),
    /version changed/,
  );
  checkCookieFuse(wireOf(STOCK), wireOf(STOCK.map((s, i) => (i === COOKIES ? ON : s))));
});

test("it fails the build unless the flip wrote exactly one fuse wire (a universal Electron would be half checked)", async (t) => {
  for (const count of [2, 0, undefined]) {
    let reads = 0;
    const read = async () => (reads++, wireOf(STOCK));
    await assert.rejects(
      enableCookieEncryption("x.app", { read, flip: async () => count }),
      new RegExp(`changed ${count} copies of the fuse wire, not 1`),
      String(count),
    );
    assert.equal(reads, 1, "nothing is read back and trusted after it");
  }
  // The real library on a binary with two fuse wires, as a universal build has: it flips both and says 2, and the build refuses.
  const dir = temp(t);
  const { app, file } = fakeElectron(dir);
  const one = readFileSync(file);
  writeFileSync(file, Buffer.concat([one, one]));
  await assert.rejects(enableCookieEncryption(app), /changed 2 copies of the fuse wire, not 1/);
});

test("it asks only for cookie encryption, and re-signs ad hoc only when asked (the build signs afterwards itself)", async () => {
  const configs = [];
  const flip = async (app, config) => (configs.push([app, config]), 1);
  const wires = () => {
    const list = [wireOf(STOCK), wireOf(STOCK.map((s, i) => (i === COOKIES ? ON : s)))];
    return async () => list.shift();
  };
  await enableCookieEncryption("a.app", { read: wires(), flip });
  await enableCookieEncryption("b.app", { read: wires(), flip, resetAdHocDarwinSignature: true });
  assert.deepEqual(configs, [
    ["a.app", { version: "1", [COOKIES]: true }],
    ["b.app", { version: "1", [COOKIES]: true, resetAdHocDarwinSignature: true }],
  ]);
});

test("a package gets cookie encryption on and Node mode, NODE_OPTIONS and --inspect off, and nothing else changes", async (t) => {
  const { app, file } = fakeElectron(temp(t));
  const bytesBefore = readFileSync(file);
  await setPackageFuses(app);
  assert.deepEqual(await getCurrentFuseWire(app), wireOf(RELEASE));
  const bytesAfter = readFileSync(file);
  assert.equal([...bytesAfter].filter((byte, i) => byte !== bytesBefore[i]).length, 4);
  await assertReleaseFuses(app);
});

test("only a signed fixture build keeps NODE_OPTIONS on, and it is refused as a release", async (t) => {
  const { app } = fakeElectron(temp(t));
  await setPackageFuses(app, { signedFixture: true });
  assert.deepEqual(
    await getCurrentFuseWire(app),
    wireOf(withStates({ [NODE_MODE]: OFF, [COOKIES]: ON, [INSPECT]: OFF })),
  );
  await assert.rejects(
    assertReleaseFuses(app),
    /EnableNodeOptionsEnvironmentVariable must be off \(ENABLE\)\.$/,
  );
});

test("a release is refused unless all four fuses are right, naming the wrong ones", async () => {
  const read = async () => wireOf(RELEASE);
  await assertReleaseFuses("x.app", read);
  for (const [index, to, name] of [
    [NODE_MODE, ON, "RunAsNode must be off"],
    [COOKIES, OFF, "EnableCookieEncryption must be on"],
    [NODE_OPTIONS, ON, "EnableNodeOptionsEnvironmentVariable must be off"],
    [INSPECT, ON, "EnableNodeCliInspectArguments must be off"],
  ])
    await assert.rejects(
      assertReleaseFuses("x.app", async () =>
        wireOf(RELEASE.map((s, i) => (i === index ? to : s))),
      ),
      new RegExp(name),
      name,
    );
  await assert.rejects(
    assertReleaseFuses("x.app", async () => wireOf(STOCK)),
    /RunAsNode.*EnableCookieEncryption.*EnableNodeOptions.*EnableNodeCliInspect/,
  );
});

test("a package fails when a fuse does not take its state, when another changes, or when two wires were written", async () => {
  const run = (after, count = 1) => {
    const wires = [wireOf(STOCK), after];
    return setPackageFuses("x.app", { read: async () => wires.shift(), flip: async () => count });
  };
  await assert.rejects(
    run(wireOf(RELEASE.map((s, i) => (i === NODE_MODE ? ON : s)))),
    /RunAsNode is not off after flipping it \(it is ENABLE\)/,
  );
  await assert.rejects(
    run(wireOf(RELEASE.map((s, i) => (i === FuseV1Options.OnlyLoadAppFromAsar ? ON : s)))),
    /OnlyLoadAppFromAsar changed from DISABLE to ENABLE: only RunAsNode, /,
  );
  await assert.rejects(run(wireOf(RELEASE), 2), /changed 2 copies of the fuse wire, not 1/);
  await run(wireOf(RELEASE));
});

/* ---------- The packaging script runs it in the right place ---------- */

const desktop = join(import.meta.dirname, "..");
const read = (file) => readFileSync(join(desktop, file), "utf8");

test("package-mac.mjs flips the fuses after the copy and before it signs, and picks the identity before deleting anything", () => {
  const source = read("scripts/package-mac.mjs").replace(/\/\/.*$/gm, "");
  const at = (text) => {
    const index = source.indexOf(text);
    assert.ok(index >= 0, `${text} is in package-mac.mjs`);
    return index;
  };
  assert.ok(at("findIdentity()") < at("rmSync(destination"), "the identity is chosen first");
  const flip = "setPackageFuses(destination, { signedFixture })";
  assert.ok(at("/usr/bin/ditto") < at(flip), "after the copy");
  assert.ok(at(flip) < at("signApp(destination, identity,"), "before the signature");
  assert.equal(
    source.includes("resetAdHocDarwinSignature"),
    false,
    "the build signs itself afterwards",
  );
  assert.equal(source.includes("/usr/bin/codesign"), false, "signing goes through mac-signing.mjs");
  // Importing the script builds nothing: it only runs as the script.
  assert.match(source, /if \(runAsScript\(\)\) \{\s*packageMac\(\)/);
});

test("@electron/fuses is pinned exactly, is a development dependency, and is not bundled into the app", () => {
  const manifest = JSON.parse(read("package.json"));
  assert.equal(manifest.devDependencies["@electron/fuses"], "2.1.3");
  assert.equal(manifest.dependencies?.["@electron/fuses"], undefined);
  // The packaged app takes the dist/ folders and the workspace packages' own dependencies; nothing else is copied.
  const source = read("scripts/package-mac.mjs");
  assert.doesNotMatch(source, /copyDependencies\([^)]*desktop/);
  for (const name of ["@jai/engine", "@jai/providers"]) {
    const dependencies = JSON.parse(
      readFileSync(join(desktop, "../..", "packages", name.split("/")[1], "package.json"), "utf8"),
    ).dependencies;
    assert.equal(dependencies?.["@electron/fuses"], undefined, name);
  }
});
