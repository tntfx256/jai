// Local-only M3a gate. Run in an integrated checkout after the M2 archive implementation is present:
// JAI_SIGN_IDENTITY=<selected Apple Development SHA-1> node apps/desktop/scripts/hardened-runtime-smoke.mjs /absolute/path/to/fork.app
// It signs and launches only a newly copied, separately identified, background-only fixture app.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { execRunner, findIdentity, helperSuffixes, nestedCode, signApp } from "./mac-signing.mjs";

const fixtures = path.join(import.meta.dirname, "../test/fixtures");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const xattr = "/usr/bin/xattr";
const plist = "/usr/bin/plutil";
const quarantine = "com.apple.quarantine";

async function quarantineFile(file, value) {
  await execRunner(xattr, ["-w", quarantine, value, file]);
  assert.equal((await execRunner(xattr, ["-p", quarantine, file])).stdout.trim(), value);
}

export function fixtureManifest() {
  const namespace = "io.tntfx.jai";
  const entry = `${namespace}/entry.mjs`;
  return {
    $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: "hardened-runtime",
    version: "1.0.0",
    extensions: {
      [namespace]: {
        id: "example/hardened-runtime",
        version: "1.0.0",
        apiVersion: "^1.0.0",
        label: "Hardened Runtime Fixture",
        line: "Local smoke fixture",
        publisher: "Example",
        kinds: ["context"],
        choices: [{ kind: "context", tag: "fixture@1" }],
        routes: [],
        accountPrefix: null,
        things: [],
        hosts: [],
        programs: ["/usr/bin/printf"],
        operations: [],
        settings: [],
        where: "mac",
        entry,
        assets: [],
        migrations: [],
      },
    },
  };
}

/** Generate a valid package, actually fetch it on loopback using M2's bounded hash-checked
 * download, and stage using M2's reader. Node's fetch does not assign a macOS quarantine flag;
 * explicitly give the downloaded ZIP and extracted ESM a synthetic real quarantine attribute.
 */
async function preparePlugin(profile, token) {
  const { buildPlugin, stagePlugin } =
    await import("../../../packages/plugin-store/src/archive.ts");
  const { downloadArtifact } = await import("../../../packages/plugin-store/src/download.ts");
  const options = { apiVersion: "1.0.0" };
  const manifest = fixtureManifest();
  const entry = manifest.extensions["io.tntfx.jai"].entry;
  const archive = await buildPlugin(
    new Map([
      ["plugin.json", Buffer.from(JSON.stringify(manifest))],
      [entry, await readFile(path.join(fixtures, "hardened-runtime-plugin.mjs"))],
    ]),
    options,
  );
  const server = createServer((request, response) => {
    if (request.url !== "/fixture.jaiplugin" || request.method !== "GET")
      response.writeHead(404).end();
    else
      response
        .writeHead(200, { "Content-Type": "application/zip", "Content-Length": archive.length })
        .end(archive);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  let downloaded;
  try {
    const origin = new URL(`http://127.0.0.1:${server.address().port}`);
    downloaded = await downloadArtifact(
      origin,
      new URL("/fixture.jaiplugin", origin),
      archive.length,
      hash(archive),
      fetch,
      AbortSignal.timeout(5000),
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  const download = path.join(profile, "fixture.jaiplugin");
  await writeFile(download, downloaded, { flag: "wx", mode: 0o600 });
  const quarantineValue = `0081;${Math.floor(Date.now() / 1000).toString(16)};JAI Hardened Fixture;${token}`;
  await quarantineFile(download, quarantineValue);
  const installRoot = path.join(profile, "plugins");
  await mkdir(installRoot, { mode: 0o700 });
  const staged = await stagePlugin(await readFile(download), options, installRoot);
  const installed = path.join(installRoot, "example-hardened-runtime-1.0.0");
  await rename(staged.directory, installed);
  const plugin = path.join(installed, staged.manifest.entry);
  await quarantineFile(plugin, quarantineValue);
  return { entry: plugin, download, sha256: staged.sha256, quarantineValue };
}

async function replacePlist(file, key, type, value) {
  // Plutil -replace also inserts a missing key. No shell interpolation.
  await execRunner(plist, ["-replace", key, type, value, file]);
  assert.equal(
    (await execRunner(plist, ["-extract", key, "raw", "-o", "-", file])).stdout.trim(),
    value,
  );
}

async function prepareApp(input, temporary, identity, plugin, profile, result, token) {
  const app = path.join(temporary, "JAI Hardened Fixture.app");
  const bundleId = `com.jai.hardenedfixture.t${token}`;
  await execRunner("/usr/bin/ditto", [input, app]);
  const info = path.join(app, "Contents/Info.plist");
  await replacePlist(info, "CFBundleIdentifier", "-string", bundleId);
  await replacePlist(info, "CFBundleName", "-string", "JAI Hardened Fixture");
  await replacePlist(info, "CFBundleDisplayName", "-string", "JAI Hardened Fixture");
  await replacePlist(info, "LSBackgroundOnly", "-bool", "true");
  for (const [name, suffix] of helperSuffixes)
    await replacePlist(
      path.join(app, "Contents/Frameworks", name, "Contents/Info.plist"),
      "CFBundleIdentifier",
      "-string",
      `${bundleId}.${suffix}`,
    );
  const appRoot = path.join(app, "Contents/Resources/app");
  const manifestPath = path.join(appRoot, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.name = `jai-hardened-fixture-${token}`;
  manifest.main = "dist/hardened-runtime-bootstrap.cjs";
  await writeFile(manifestPath, JSON.stringify(manifest));
  for (const name of [
    "electron-background.cjs",
    "hardened-runtime-bootstrap.cjs",
    "hardened-runtime-main.cjs",
    "hardened-runtime-worker.cjs",
  ])
    await cp(path.join(fixtures, name), path.join(appRoot, "dist", name), {
      force: false,
      errorOnExist: true,
    });
  await writeFile(
    path.join(appRoot, "dist/hardened-runtime-config.json"),
    JSON.stringify({ entry: plugin.entry, profile, result }),
    { flag: "wx" },
  );
  const signature = await signApp(app, identity, { bundleId, log: { log() {}, warn() {} } });
  assert.equal(signature.adhoc, false);
  return { app, signature, bundleId };
}

async function runFixture(app, profile, environment) {
  const executable = path.join(app, "Contents/MacOS/Electron");
  const child = spawn(executable, [`--user-data-dir=${profile}`], {
    cwd: profile,
    env: environment,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      output = (output + chunk.toString()).slice(-16000);
    });
  const stopGroup = () => {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  const timeout = setTimeout(stopGroup, 45000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    if (code !== 0) throw Error(`Fixture exit ${code}: ${output}`);
  } finally {
    clearTimeout(timeout);
    // The detached group belongs only to the disposable app. Clean up any lingering helper.
    stopGroup();
  }
}

async function main(input) {
  if (process.platform !== "darwin" || !input || !path.isAbsolute(input) || !input.endsWith(".app"))
    throw Error("Supply an absolute path to a macOS fork app.");
  const original = await realpath(input);
  const originalId = (
    await execRunner(plist, [
      "-extract",
      "CFBundleIdentifier",
      "raw",
      "-o",
      "-",
      path.join(original, "Contents/Info.plist"),
    ])
  ).stdout.trim();
  if (originalId.startsWith("io.tntfx.jai") || !originalId.includes("."))
    throw Error("Only an independent JAI fork is accepted.");
  if (
    (await readdir(path.join(original, "Contents/MacOS"))).some((name) =>
      name.startsWith("jai-wake"),
    )
  )
    throw Error("The fork must omit the wake client and service.");
  await nestedCode(original); // refuse missing or unreviewed code before copying or selecting a key
  if (!process.env.JAI_SIGN_IDENTITY?.trim())
    throw Error("Explicitly select a local development identity using JAI_SIGN_IDENTITY.");
  const identity = await findIdentity();
  if (!identity) throw Error("The runtime smoke requires an Apple Development certificate.");
  const temporary = await mkdtemp(path.join(tmpdir(), "jai-hardened-fixture-"));
  let report;
  try {
    const token = randomBytes(12).toString("hex");
    const root = await realpath(temporary);
    const profile = path.join(root, "profile");
    const home = path.join(root, "home");
    const temp = path.join(root, "tmp");
    for (const directory of [profile, home, temp]) await mkdir(directory, { mode: 0o700 });
    const result = path.join(root, "result.json");
    const plugin = await preparePlugin(profile, token);
    const { app, signature, bundleId } = await prepareApp(
      original,
      root,
      identity,
      plugin,
      profile,
      result,
      token,
    );
    const binary = path.join(app, "Contents/MacOS/Electron");
    const executableHash = hash(await readFile(binary));
    // No inherited provider/API credentials or NODE_OPTIONS. Native helper code may only access
    // synthetic profile paths in this fixture; external network is not used during the launch.
    const environment = {
      HOME: home,
      TMPDIR: temp,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      LANG: "en_US.UTF-8",
      USER: "fixture",
    };
    try {
      await runFixture(app, profile, environment);
    } catch (error) {
      const diagnostic = await readFile(result, "utf8").catch(() => "No fixture report");
      throw Error(`${error.message}\n${diagnostic}`);
    }
    const observed = JSON.parse(await readFile(result, "utf8"));
    const expectedElectron = JSON.parse(
      await readFile(new URL("../../../package.json", import.meta.url), "utf8"),
    ).devDependencies.electron;
    assert.equal(observed.electron, expectedElectron);
    assert.equal(observed.helpers, true);
    assert.equal(observed.utility.length, 2);
    for (const pid of [
      observed.ptyPid,
      ...observed.utility.flatMap((worker) => [worker.pid, worker.childPid]),
    ])
      assert.throws(
        () => process.kill(pid, 0),
        (error) => error.code === "ESRCH",
      );
    assert.equal(hash(await readFile(binary)), executableHash);
    await execRunner("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
    for (const file of [plugin.download, plugin.entry])
      assert.equal(
        (await execRunner(xattr, ["-p", quarantine, file])).stdout.trim(),
        plugin.quarantineValue,
      );
    const os = (await execRunner("/usr/bin/sw_vers", ["-productVersion"])).stdout.trim();
    report = {
      os,
      electron: observed.electron,
      certificateClass: "development",
      bundleId,
      signature,
      executableHash,
      packageSha256: plugin.sha256,
      quarantine: { synthetic: true, retained: true },
      utility: observed.utility,
      packagedNativeHelpers: true,
    };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ ...report, cleanedUp: true }, null, 2));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3)
    throw Error("Usage: hardened-runtime-smoke.mjs /absolute/path/to/fork.app");
  await main(process.argv[2]);
}
