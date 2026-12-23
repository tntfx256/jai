import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cookieEncryptionIsOn, enableCookieEncryption } from "../scripts/cookie-fuse.mjs";
import { root, runElectron, skipReason } from "./fixtures/run-electron.mjs";

// E1: with the cookie-encryption fuse on, the cookies Electron stores are encrypted at rest, and still come back after a relaunch.
//
// The same function the packaging script calls (enableCookieEncryption) flips the fuse on a temporary copy of Electron.app, never on
// the one in node_modules. That copy runs only through runElectron, only with --use-mock-keychain, only with its own user-data folder
// and an app name that is not `jai-desktop`, and the fixture (test/fixtures/cookie-encryption-main.cjs) exits before the app is ready
// without the switch, so the run cannot reach the person's Keychain: the key is the mock's. Nothing here runs `security` or signs with
// an identity (the copy is re-signed ad hoc, which uses no Keychain), reads any browser's data, or shows a window.
//
// No cookie value is printed: the test's own sentinel is looked for in the files, and the database is asked for lengths and a prefix.
//
// What keeps the fused copy off the person's Keychain is that Chromium honours --use-mock-keychain for the cookie key. The test proves
// it on every run (the stored cookie must decrypt with the mock's constant key, which the person's Keychain key never would), and it
// has been shown only on the Electron below: another version is re-checked by hand before this test may run the fused copy at all.
// Electron v45.8.2 (Chromium 156.0.8078.159) gets the cookie key from Chromium's KeychainKeyProvider
// (components/os_crypt/async/browser/keychain_key_provider.mm), which uses FakeKeychainV2 when kUseMockKeychain is present, before
// reaching the system Keychain. The sync GetKeychain (revert_oscrypt_remove_sync_backend.patch) has the same check.
const CHECKED_ELECTRON = "45.8.2";
const fixture = join(root, "test", "fixtures", "cookie-encryption-main.cjs");
const stockBinary = createRequire(join(root, "package.json"))("electron");
const stockApp = resolve(String(stockBinary), "../../..");

const stripComments = (text) => text.replace(/\/\/.*$/gm, "");

/** What is wrong with running the fused copy under this Electron version, or null. */
const versionProblem = (installed) =>
  installed === CHECKED_ELECTRON
    ? null
    : `Electron ${installed} is installed, and this test was checked against ${CHECKED_ELECTRON}: re-check that --use-mock-keychain is honoured ` +
      `(otherwise the fused copy would use the person's Keychain), then update CHECKED_ELECTRON.`;
const installedVersion = () =>
  execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleVersion", join(stockApp, "Contents", "Info.plist")],
    { encoding: "utf8" },
  ).trim();

test("the Electron the test was checked against is the one the desktop app pins", () => {
  assert.equal(versionProblem(CHECKED_ELECTRON), null);
  assert.match(versionProblem("0.0.0"), /Electron 0\.0\.0 is installed.*checked against 45\.8\.2/);
  assert.match(
    versionProblem("0.0.0"),
    /re-check that --use-mock-keychain is honoured.*update CHECKED_ELECTRON/,
  );
  // A bump of the pin in package.json fails here even where the Electron test skips, so the re-check is not forgotten.
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(manifest.devDependencies.electron, CHECKED_ELECTRON);
});

test("the fixture's guard is the first thing it does: before the app is ready and before any session", () => {
  const source = stripComments(readFileSync(fixture, "utf8"));
  const guard = source.indexOf('hasSwitch("use-mock-keychain")');
  assert.ok(guard > 0, "the fixture checks for --use-mock-keychain");
  for (const later of [
    "whenReady",
    "fromPartition",
    "defaultSession",
    "electron-background.cjs",
    "createServer",
  ])
    assert.ok(
      source.indexOf(later) === -1 || source.indexOf(later) > guard,
      `${later} comes after the guard`,
    );
  // Nothing but the electron module is loaded before it, and a refusal ends the process before anything else can run.
  const before = source.slice(0, guard);
  assert.deepEqual([...before.matchAll(/require\(([^)]*)\)/g)].map((m) => m[1]).sort(), [
    '"electron"',
    '"node:fs"',
    '"node:http"',
    '"node:path"',
  ]);
  assert.match(source.slice(guard, guard + 400), /app\.exit\(3\)[^]*else\s*\{\s*run\(\);/);
});

const findFiles = (dir, name, found = []) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) findFiles(file, name, found);
    else if (entry.name === name) found.push(file);
  }
  return found;
};

// The mock keychain's key is a constant (Chromium's fake keychain password), so a cookie encrypted with it decrypts here, and one
// encrypted with a key from the person's Keychain would not: that is the proof the run never used the Keychain.
const MOCK_PASSWORD = "mock_password";
function decryptWithMockKey(blob, host) {
  const key = pbkdf2Sync(MOCK_PASSWORD, "saltysalt", 1003, 16, "sha1");
  const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  const plain = Buffer.concat([decipher.update(Buffer.from(blob).subarray(3)), decipher.final()]);
  // Newer cookie databases put the SHA-256 of the host in front of the value.
  const digest = createHash("sha256").update(host).digest();
  return (plain.subarray(0, 32).equals(digest) ? plain.subarray(32) : plain).toString("utf8");
}

test(
  "cookie encryption on: a stored cookie is encrypted in the database and still reads back after a relaunch",
  { skip: skipReason, timeout: 300_000 },
  async (t) => {
    // Nothing is launched under an Electron this was not checked against.
    assert.equal(versionProblem(installedVersion()), null, versionProblem(installedVersion()));
    // The stock Electron must be unfused: it is where the guard is shown to work, and it is what every other test runs.
    assert.equal(
      await cookieEncryptionIsOn(stockApp),
      false,
      "the Electron in node_modules has the fuse on",
    );
    const temp = await mkdtemp(join(tmpdir(), "jai-e1-"));
    const NAME = `e1_${randomBytes(4).toString("hex")}`;
    const VALUE = `E1_SENTINEL_${randomBytes(12).toString("hex")}`;
    const env = (phase) => ({ JAI_E1_PHASE: phase, JAI_E1_NAME: NAME, JAI_E1_VALUE: VALUE });
    try {
      // 1. Without the switch the fixture exits before the app is ready and never reaches cookies. Run on the stock Electron, where
      //    the fuse is off, so that a guard that failed would still reach no Keychain.
      const refusedData = join(temp, "refused-data");
      await mkdir(refusedData);
      const refused = await runElectron({
        main: fixture,
        env: env("set"),
        userDataDir: refusedData,
        exitCode: 3,
        appName: "jai-e1-guard-fixture",
        timeoutMs: 60_000,
      });
      assert.equal(refused.result.refused, "no --use-mock-keychain");
      assert.equal(refused.result.ready, undefined, "it never got ready");
      assert.equal(refused.code, 3);
      assert.deepEqual(findFiles(refusedData, "Cookies"), [], "it never opened a cookie store");

      // 2. A temporary copy of Electron with the fuse on, flipped by the packaging function.
      const copy = join(temp, "Electron.app");
      execFileSync("/usr/bin/ditto", [stockApp, copy]);
      const { before, after } = await enableCookieEncryption(copy, {
        resetAdHocDarwinSignature: true,
      });
      assert.equal(String.fromCharCode(before[1]), "0");
      assert.equal(String.fromCharCode(after[1]), "1");
      assert.equal(await cookieEncryptionIsOn(copy), true);
      assert.equal(await cookieEncryptionIsOn(stockApp), false, "the copy is not the original");

      // Only this function starts the fused copy, and always with the switch.
      const userData = join(temp, "data");
      await mkdir(userData);
      const launch = (phase) =>
        runElectron({
          main: fixture,
          env: env(phase),
          binary: join(copy, "Contents", "MacOS", "Electron"),
          args: ["--use-mock-keychain"],
          userDataDir: userData,
          appName: "jai-e1-cookie-fixture",
          timeoutMs: 110_000,
        });

      // 3. Store the cookie.
      const set = await launch("set");
      assert.equal(set.result.error, undefined, set.result.error);
      assert.equal(set.result.ready, true);
      assert.notEqual(set.result.appName, "jai-desktop");
      assert.equal(set.result.stored, 1, "the session took the cookie");
      t.diagnostic(
        `launch 1: app name ${set.result.appName}, run from source (defaultApp) ${set.result.defaultApp}, exit ${set.code}`,
      );

      // 4. What reached the disk: the plaintext column is empty and the value is a v10 blob, and the sentinel is nowhere in the files.
      const databases = findFiles(userData, "Cookies");
      const rows = [];
      for (const file of databases) {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          const found = db
            .prepare(
              "SELECT host_key, COALESCE(length(value), 0) AS value_length, length(encrypted_value) AS encrypted_length, " +
                "hex(substr(encrypted_value, 1, 3)) AS prefix, encrypted_value AS blob FROM cookies WHERE name = ?",
            )
            .all(NAME);
          rows.push(...found);
        } finally {
          db.close();
        }
      }
      assert.equal(rows.length, 1, `one stored cookie, in ${databases.length} cookie database(s)`);
      const [row] = rows;
      assert.equal(row.value_length, 0, "the plaintext value column is empty");
      assert.equal(row.prefix, Buffer.from("v10").toString("hex"), "the stored value starts v10");
      assert.ok(
        row.encrypted_length > 3 + VALUE.length,
        "the stored value holds the encrypted bytes",
      );
      for (const file of databases)
        for (const name of [file, `${file}-journal`, `${file}-wal`])
          try {
            assert.equal(
              readFileSync(name).includes(VALUE),
              false,
              "the sentinel is not in the file",
            );
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
      // The proof that the mock keychain's key was used, not the person's. The test stops here if it was not, before the relaunch.
      let opened = null;
      try {
        opened = decryptWithMockKey(row.blob, row.host_key);
      } catch {
        // wrong key: a padding or length error
      }
      assert.ok(
        opened === VALUE,
        "the stored cookie does not decrypt with the mock keychain's key: --use-mock-keychain was not honoured, so the run may have used the person's Keychain",
      );
      t.diagnostic(
        `stored: value column ${row.value_length} bytes, encrypted_value ${row.encrypted_length} bytes starting ${Buffer.from(row.prefix, "hex")}; ` +
          "decrypts with the mock keychain's key: the person's Keychain was not used",
      );

      // 5. Relaunch: the encrypted cookie is read back, and a page is sent it.
      const get = await launch("get");
      assert.equal(get.result.error, undefined, get.result.error);
      assert.equal(get.result.stored, 1, "the cookie is there after the relaunch");
      assert.equal(get.result.readBack, true, "its value reads back as it was");
      assert.equal(get.result.sent, true, "a page is sent the decrypted cookie");
      t.diagnostic(`launch 2: read back ${get.result.readBack}, sent to a page ${get.result.sent}`);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
    assert.equal(
      await cookieEncryptionIsOn(stockApp),
      false,
      "the Electron in node_modules is untouched",
    );
  },
);
