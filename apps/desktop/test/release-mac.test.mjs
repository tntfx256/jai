import assert from "node:assert/strict";
import test from "node:test";
import {
  assertCleanSlateInventory,
  assertReleaseApp,
  releaseMac,
  validateReleaseMarketplace,
} from "../scripts/release-mac.mjs";
import { nestedCode } from "../scripts/mac-signing.mjs";
import {
  archiveVersion,
  packageVersion,
  parseVersion,
  setBundleVersion,
} from "../scripts/release-version.mjs";
import { FuseState } from "@electron/fuses";
import { appFixture, fakeSigner, DEVELOPER_ID } from "./fixtures/mac-signing.mjs";
import path from "node:path";
import { generateKeyPairSync, createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { digestFile, sealCleanPayload, writeBuildProof } from "../scripts/artifact-code.mjs";

async function setup(t, options = {}) {
  const { app, root } = await appFixture(t);
  const { run, calls } = fakeSigner({ app, identity: DEVELOPER_ID, ...options });
  return {
    app,
    identity: DEVELOPER_ID.name,
    notaryProfile: "fixture",
    archive: path.join(root, "JAI.zip"),
    run,
    calls,
  };
}

test("release signing rejects invalid inputs before executing commands", async (t) => {
  const options = await setup(t);
  await assert.rejects(releaseMac({ ...options, identity: "Apple Development: Example" }));
  assert.equal(options.calls.length, 0);
});

test("release shares the development signing inventory with secure timestamps, then notarizes and staples before making the final ZIP", async (t) => {
  const options = await setup(t);
  await releaseMac(options);
  const { calls, app } = options;
  const signs = calls.filter((call) => call.includes("--sign"));
  assert.deepEqual(
    signs.map((call) => call.at(-1)),
    [...(await nestedCode(app)), app],
  );
  for (const call of signs) {
    assert.deepEqual(call.slice(1, 7), [
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--sign",
      DEVELOPER_ID.sha1,
    ]);
    assert.ok(!call.includes("--deep"));
  }
  const submit = calls.findIndex((call) => call.includes("submit"));
  const staple = calls.findIndex((call) => call.includes("staple"));
  const validate = calls.findIndex((call) => call.includes("validate"));
  assert.ok(submit < staple && staple < validate);
  assert.equal(calls.at(-1)[0], "/usr/bin/ditto");
});

test("notary failure stops release before stapling", async (t) => {
  const options = await setup(t);
  await assert.rejects(
    releaseMac({
      ...options,
      run: async (file, args, config) => {
        if (args.includes("submit")) throw Error("notary failed");
        return options.run(file, args, config);
      },
    }),
    /notary failed/,
  );
  assert.ok(!options.calls.some((call) => call.includes("staple")));
});

test("a completed but rejected notary submission never staples", async (t) => {
  const options = await setup(t, { notaryStatus: "Invalid" });
  await assert.rejects(releaseMac(options), /did not accept/);
  assert.ok(!options.calls.some((call) => call.includes("staple")));
});

test("Clean Slate release inventory refuses compatibility and bundled plugin code", () => {
  const required = [
    "@jai/core-host",
    "@jai/plugin-store",
    "@jai/plugin-host",
    "@jai/native-shell",
    "@jai/account-auth",
  ].map((name) => ({
    name,
  }));
  const production = {
    packages: required,
    code: { fixture: false, dependencies: [] },
    content: [{}],
  };
  assert.doesNotThrow(() => assertCleanSlateInventory(production));
  assert.throws(() => assertCleanSlateInventory({ packages: required }), /complete code inventory/);
  assert.throws(
    () => assertCleanSlateInventory({ ...production, code: { fixture: true } }),
    /production payload/,
  );
  for (const name of ["@jai/providers", "@tntfx/jai-core", "@jai/memory-plugin"])
    assert.throws(
      () => assertCleanSlateInventory({ packages: [...required, { name }] }),
      /bundles plugin/,
    );
  assert.throws(() => assertCleanSlateInventory({ packages: required.slice(0, 2) }), /missing/);
});

test("existing-app rehearsal CLI reports its inspected inventory without a release-only variable", async (t) => {
  const { app } = await appFixture(t);
  const resources = path.join(app, "Contents/Resources");
  const payload = path.join(resources, "app");
  const put = async (relative, content) => {
    const file = path.join(resources, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  await put("app/package.json", '{"type":"module"}');
  for (const file of ["main.js", "preload.cjs", "plugin-utility-bootstrap.cjs"])
    await put(`app/dist/${file}`, file.endsWith(".cjs") ? "module.exports = {};" : "export {};");
  const renderer = [
    "appearance.js",
    "renderer.js",
    "chunks/codemirror.js",
    "chunks/pdf.js",
    "chunks/xterm.js",
    "dictation-worklet.js",
  ];
  for (const file of renderer) await put(`app/dist/${file}`, "export {};");
  await writeBuildProof(
    path.join(payload, "dist"),
    "renderer-build.json",
    ["renderer.ts"],
    renderer,
  );
  await writeBuildProof(
    path.join(payload, "dist"),
    "preload-build.json",
    ["preload.cts"],
    ["preload.cjs"],
  );
  for (const name of [
    "@jai/core-host",
    "@jai/account-auth",
    "@jai/plugin-store",
    "@jai/plugin-host",
    "@jai/native-shell",
  ])
    await put(
      `app/node_modules/${name}/package.json`,
      JSON.stringify({ name, version: "1.0.0", license: "Apache-2.0" }),
    );
  const pty = "app/node_modules/node-pty";
  await put(`${pty}/package.json`, '{"name":"node-pty","version":"1.0.0","license":"MIT"}');
  await put(`${pty}/LICENSE`, "fixture MIT");
  const files = [];
  for (const file of [
    "package.json",
    "LICENSE",
    "prebuilds/darwin-arm64/pty.node",
    "prebuilds/darwin-arm64/spawn-helper",
  ])
    files.push({ path: file, sha256: await digestFile(path.join(resources, pty, file)) });
  for (const file of [
    "THIRD_PARTY_NOTICES.md",
    "LICENSE.jai",
    "LICENSE.electron",
    "LICENSES.chromium.html",
    "electron-version",
  ])
    await put(file, "fixture notice");
  await put("app/dist/renderer-licenses/fixture/LICENSE", "fixture MIT");
  await put(
    "app/dist/renderer-licenses/inventory.json",
    JSON.stringify([
      { name: "fixture", version: "1.0.0", license: "MIT", notices: ["fixture/LICENSE"] },
    ]),
  );
  await sealCleanPayload(payload, {
    dependencies: [{ name: "node-pty", version: "1.0.0", integrity: "sha512-Zml4dHVyZQ==", files }],
  });
  const result = JSON.parse(
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL("../scripts/release-mac.mjs", import.meta.url)), "--rehearse", app],
      { encoding: "utf8" },
    ),
  );
  assert.equal(result.app, app);
  assert.equal(result.inventory.code.dependencies[0].name, "node-pty");
  assert.ok(result.nestedCode.length > 0);
});

test("production release refuses fixture origins and unapproved public trust configuration", async (t) => {
  const { root } = await appFixture(t);
  const filename = path.join(root, "marketplace.json");
  const key = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
  const pin = createHash("sha256").update(key).digest("hex");
  const config = {
    origin: "https://127.0.0.1:9",
    rootPublicKey: key.toString("base64"),
    officialPublisher: { id: "jai", lineage: "test", keyIds: [pin] },
  };
  await writeFile(filename, JSON.stringify(config));
  const hash = await validateReleaseMarketplace(filename, true);
  await assert.rejects(validateReleaseMarketplace(filename, false, hash), /approved/);
  await writeFile(filename, JSON.stringify({ ...config, origin: "https://jai.tntfx.io" }));
  await assert.rejects(validateReleaseMarketplace(filename, false, hash), /approved/);
  const approved = await validateReleaseMarketplace(filename, true);
  assert.equal(await validateReleaseMarketplace(filename, false, approved), approved);
});

test("a release version comes from the ZIP name, with a three-number CFBundleVersion", () => {
  assert.deepEqual(archiveVersion("/out/JAI-v0.1.0-preview.1-mac-arm64.zip"), {
    version: "0.1.0-preview.1",
    short: "0.1.0",
    build: "0.100.1",
  });
  assert.equal(archiveVersion("JAI-v1.2.3-preview.12-mac-arm64.zip").build, "1.203.12");
  assert.deepEqual(parseVersion("0.1.0"), { version: "0.1.0", short: "0.1.0", build: "0.100.999" });
  assert.equal(parseVersion("0.1.1-preview.2").build, "0.101.2");
  assert.equal(parseVersion("0.1.99-preview.998").build, "0.199.998");
  for (const name of ["JAI.zip", "JAI-mac-arm64.zip", "JAI-v0.1.0-mac-x64.zip"])
    assert.throws(() => archiveVersion(name), /JAI-v<version>-mac-arm64\.zip/, name);
  for (const version of ["", "0.1", "v0.1.0", "01.1.0", "0.1.0-preview", "0.1.0-rc.1", "0.1.0+1"])
    assert.throws(() => parseVersion(version), /A release version is/, version);
  assert.throws(() => parseVersion("0.1.0-preview.999"), /preview number up to 998/);
  assert.throws(() => parseVersion("0.1.100"), /patch number up to 99/);
});

test("CFBundleVersion rises from each release to the next, the final one above its previews", () => {
  const releases = ["0.1.0-preview.1", "0.1.0-preview.998", "0.1.0", "0.1.1-preview.1", "0.1.99"];
  releases.push("0.2.0-preview.1", "0.10.0", "1.0.0-preview.1", "1.0.0");
  const builds = releases.map((version) => parseVersion(version).build);
  assert.ok(builds.every((build) => /^\d+\.\d+\.\d+$/.test(build)));
  const ordered = [...builds].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  assert.deepEqual(builds, ordered);
  assert.equal(new Set(builds).size, builds.length);
});

test("only the official package requires a version, and a given one is never ignored", () => {
  assert.throws(() => packageVersion(undefined, { official: true }), /JAI_RELEASE_VERSION/);
  assert.throws(() => packageVersion("", { official: true }), /JAI_RELEASE_VERSION/);
  assert.equal(packageVersion(undefined, { official: false }).version, "0.1.0");
  for (const official of [true, false]) {
    assert.equal(packageVersion("0.1.0-preview.2", { official }).build, "0.100.2");
    assert.throws(() => packageVersion("next", { official }), /A release version is/);
  }
});

test("both bundle versions are written to Info.plist and read back", () => {
  const written = {};
  const run = (_file, [action, key, , value]) => {
    if (action === "-replace") written[key] = value;
    return `${written[key]}\n`;
  };
  setBundleVersion("Info.plist", parseVersion("0.1.0-preview.1"), run);
  assert.deepEqual(written, { CFBundleShortVersionString: "0.1.0", CFBundleVersion: "0.100.1" });
  assert.throws(
    () => setBundleVersion("Info.plist", parseVersion("0.1.0"), () => "45.7.0"),
    /CFBundleShortVersionString is not in Info\.plist as set/,
  );
});

test("a release app is refused with a missing or different version, or with the wrong fuses", async (t) => {
  const { app } = await appFixture(t);
  const release = parseVersion("0.1.0-preview.1");
  const manifest = path.join(app, "Contents/Resources/app/package.json");
  await mkdir(path.dirname(manifest), { recursive: true });
  const [off, on] = [FuseState.DISABLE, FuseState.ENABLE];
  // RunAsNode, cookie encryption, NODE_OPTIONS, --inspect.
  const fuses = async () => [off, on, off, off];
  const plist = { CFBundleShortVersionString: "0.1.0", CFBundleVersion: "0.100.1" };
  const check = async (version, keys = {}, read = fuses) => {
    await writeFile(manifest, JSON.stringify(version ? { version } : {}));
    const values = { ...plist, ...keys };
    return assertReleaseApp(app, release, { read, run: (_file, args) => values[args[1]] });
  };
  await check("0.1.0-preview.1");
  await assert.rejects(check(undefined), /version undefined, not 0\.1\.0-preview\.1/);
  await assert.rejects(check("0.1.0"), /version 0\.1\.0, not 0\.1\.0-preview\.1/);
  await assert.rejects(check("0.1.0-preview.2"), /version 0\.1\.0-preview\.2/);
  await assert.rejects(
    check("0.1.0-preview.1", { CFBundleShortVersionString: "45.7.0" }),
    /CFBundleShortVersionString is 45\.7\.0, not 0\.1\.0/,
  );
  await assert.rejects(
    check("0.1.0-preview.1", { CFBundleVersion: "0.100.999" }),
    /CFBundleVersion is 0\.100\.999, not 0\.100\.1/,
  );
  await assert.rejects(
    check("0.1.0-preview.1", {}, async () => [on, on, off, off]),
    /RunAsNode must be off/,
  );
});

test("the release CLI refuses a ZIP whose name has no version before it does anything", () => {
  const script = fileURLToPath(new URL("../scripts/release-mac.mjs", import.meta.url));
  for (const mode of ["--release", "--rehearse"])
    assert.throws(
      () => execFileSync(process.execPath, [script, mode, "/nowhere/JAI.zip"], { stdio: "pipe" }),
      (error) => /named JAI-v<version>-mac-arm64\.zip/.test(String(error.stderr)),
      mode,
    );
});
