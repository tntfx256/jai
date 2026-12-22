import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { artifactInventory } from "./artifact-inventory.mjs";
import {
  cleanWorkspacePackages,
  dependencySourceInventory,
  sealCleanPayload,
  validateCompiledOutputs,
} from "./artifact-code.mjs";
import { parseAllDocuments } from "yaml";
import { readPnpmPackageIndex } from "./pnpm-store-index.mjs";
import { setPackageFuses } from "./cookie-fuse.mjs";
import { packageVersion, setBundleVersion } from "./release-version.mjs";
import { findIdentity, helperSuffixes, signApp } from "./mac-signing.mjs";
import { readMarketplaceConfig } from "../src/marketplace-config.ts";

// Run by `pnpm package:mac` after `pnpm build`, which compiles the TypeScript to dist/ and builds the renderer there.
const desktop = path.resolve(import.meta.dirname, "..");
const root = path.resolve(desktop, "../..");
export { packageIdentity } from "./app-identity.mjs";
import { packageIdentity } from "./app-identity.mjs";
const require = createRequire(path.join(desktop, "package.json"));
// The workspace packages the app imports. Only their compiled dist/ is copied, with a package.json that points at it,
// so the bundle holds no TypeScript (Node will not strip types under node_modules), no tests and no pnpm symlinks.
const workspacePackages = [
  "@tntfx/jai-core",
  "@jai/core-host",
  "@tntfx/jai-core-client",
  "@tntfx/jai-theme",
  "@jai/engine",
  "@jai/providers",
  "@jai/accounts",
  "@jai/account-auth",
  "@jai/chat-state",
  "@jai/plugin-api",
  "@jai/plugin-host",
  "@jai/native-shell",
  "@jai/plugin-store",
  "@jai/logger-plugin",
  "@jai/context-plugin",
  "@jai/memory-plugin",
  "memory-retrieval",
  "@jai/skills-plugin",
  "@jai/instructions-plugin",
  "@jai/router-plugin",
  "@jai/web-plugin",
  "@jai/images-plugin",
  "@jai/browser-plugin",
  "@jai/files-plugin",
  "@jai/bash-plugin",
];
// Inventory reads package metadata even when the package does not export package.json.
function dependencyDirectory(fromDir, name) {
  const resolver = createRequire(path.join(fromDir, "package.json"));
  for (const lookup of resolver.resolve.paths(name) ?? []) {
    const manifest = path.join(lookup, name, "package.json");
    if (!existsSync(manifest)) continue;
    if (JSON.parse(readFileSync(manifest, "utf8")).name !== name)
      throw new Error(`Unexpected package metadata for ${name}`);
    return realpathSync(path.dirname(manifest));
  }
  throw new Error(`Cannot locate dependency ${name}`);
}
const packageDir = (name) =>
  name === "memory-retrieval"
    ? path.join(root, "packages/memory-retrieval")
    : name === "@jai/account-auth"
      ? path.join(root, "packages/account-auth")
      : dependencyDirectory(desktop, name);

// Files in src/ that are not TypeScript (embedding.swift) are read next to the compiled modules.
function copyAssets(source, dest) {
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name),
      to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyAssets(from, to);
    else if (!/\.[cm]?ts$/.test(entry.name)) {
      mkdirSync(dest, { recursive: true });
      cpSync(from, to);
    }
  }
}

function copyCompiled(source, dest, excluded = () => false, clean = false) {
  cpSync(source, dest, {
    recursive: true,
    // Build hashes and the deferred wake programs are excluded from the public package.
    filter: (file) =>
      !excluded(file) &&
      !(clean && file.endsWith(".map")) &&
      !/(\.d\.[cm]?ts|\.tsbuildinfo|\.sha256)$/.test(file) &&
      !/(^|\/)(jai-wake|jai-wake-helper)$/.test(file),
  });
}

// Third-party packages the workspace packages import (picomatch, ignore, yaml), with their own dependencies. They are copied from
// the pnpm store as real directories, because the bundle has no symlinks and no install step.
const includeDependency = (relative, clean) =>
  !/(^|\/)(test|tests|\.github)(\/|$)/.test(relative) &&
  // pnpm generates nested .bin wrappers after extraction. The app resolves real runtime
  // dependencies from its own node_modules, so these generated files are not copied.
  !(clean && (relative.endsWith(".map") || /(^|\/)node_modules(\/|$)/.test(relative)));

function includeNodePty(relative) {
  if (relative === "") return true;
  const [top, second] = relative.split(path.sep);
  if (top === "package.json" || top === "LICENSE") return true;
  if (top === "lib") return !/\.(test\.js|d\.ts|map)$/.test(relative);
  if (top === "prebuilds") return second === undefined || second.startsWith("darwin-");
  return false;
}

/** The frozen release checkout uses a fresh pnpm install. Verify each copied package's exact
 * identity against both the source lockfile and the installed virtual-store lockfile. */
function dependencyRecorder() {
  const lockPackages = (filename) => {
    const packages = new Map();
    // pnpm catalogs can use a multi-document lockfile. Check every package identity without
    // letting a later document silently change an earlier package's integrity.
    for (const document of parseAllDocuments(readFileSync(filename, "utf8"))) {
      if (document.errors.length) throw document.errors[0];
      for (const [key, value] of Object.entries(document.toJS()?.packages ?? {})) {
        const integrity = value.resolution?.integrity;
        if (packages.has(key) && packages.get(key) !== integrity)
          throw Error(`Conflicting lockfile integrity: ${key}`);
        packages.set(key, integrity);
      }
    }
    return packages;
  };
  const projectLock = lockPackages(path.join(root, "pnpm-lock.yaml"));
  const store = realpathSync(path.join(root, "node_modules/.pnpm"));
  const installedLock = lockPackages(path.join(store, "lock.yaml"));
  const contentStore = execFileSync("pnpm", ["store", "path"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const entries = [];
  return {
    entries,
    async record(source, include) {
      if (!source.startsWith(store + path.sep))
        throw Error("Dependency is outside the installed pnpm store");
      const { name, version } = JSON.parse(readFileSync(path.join(source, "package.json"), "utf8"));
      const key = `${name}@${version}`;
      const integrity = projectLock.get(key);
      if (!integrity || installedLock.get(key) !== integrity)
        throw Error(`Copied dependency does not match the frozen lockfile: ${key}`);
      const indexedFiles = readPnpmPackageIndex(contentStore, { name, version, integrity });
      entries.push(await dependencySourceInventory(source, integrity, include, indexedFiles));
    },
  };
}

async function copyDependencies(fromDir, target, copied = new Map(), clean = false, recorder) {
  const manifest = JSON.parse(readFileSync(path.join(fromDir, "package.json"), "utf8"));
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (workspacePackages.includes(name)) continue;
    const source = dependencyDirectory(fromDir, name);
    if (copied.has(name)) {
      if (clean && copied.get(name) !== source)
        throw Error(`Conflicting copied dependency source: ${name}`);
      continue;
    }
    copied.set(name, source);
    const include = (relative) => includeDependency(relative, clean);
    if (recorder) await recorder.record(source, include);
    cpSync(source, path.join(target, "node_modules", name), {
      recursive: true,
      filter: (file) => include(path.relative(source, file)),
    });
    await copyDependencies(source, target, copied, clean, recorder);
  }
}

/**
 * The Terminal's pty (docs/terminal-plan.md): `node-pty`, which the main process imports, so it must be in the app's own node_modules. The
 * package is 64 MB unpacked, most of it for Windows; what the app needs is its `lib`, its package.json and the macOS prebuilds, which are
 * N-API (one binary for any Electron). The tarball ships `spawn-helper` without the executable bit, so it is set here. Returns the native
 * code paths for inspection; the shared signer inventories and signs them in Resources.
 */
function nodePtySource(fromDir) {
  return realpathSync(
    path.dirname(
      createRequire(path.join(fromDir, "package.json")).resolve("node-pty/package.json"),
    ),
  );
}
export function copyNodePty(target, fromDir = desktop) {
  const source = nodePtySource(fromDir);
  const dest = path.join(target, "node_modules", "node-pty");
  cpSync(source, dest, {
    recursive: true,
    filter: (file) => includeNodePty(path.relative(source, file)),
  });
  const programs = [];
  for (const arch of ["darwin-arm64", "darwin-x64"]) {
    const folder = path.join(dest, "prebuilds", arch);
    if (!existsSync(folder)) continue;
    chmodSync(path.join(folder, "spawn-helper"), 0o755);
    programs.push(path.join(folder, "pty.node"), path.join(folder, "spawn-helper"));
  }
  if (programs.length === 0)
    throw new Error("node-pty has no macOS prebuilds: the Terminal would not start.");
  return programs;
}

// What macOS shows when a command JAI's agents run asks for the microphone, to control another app, or to reach a device on the local network
// (Settings > Permissions). Electron's own Info.plist has the first (about "this app") and neither of the others, which macOS needs before it
// will ask at all: without the local network text it never asks, JAI is not in Privacy & Security > Local Network, and a connection to a
// machine on the network (ssh to a Surface) fails with "No route to host".
/** Notification buttons show only with the alert style, in which a notification stays until it is closed (docs/design/notifications.md). */
export const NOTIFICATION_STYLE = { NSUserNotificationAlertStyle: "alert" };

export const USAGE_DESCRIPTIONS = {
  NSMicrophoneUsageDescription:
    "JAI listens when you dictate into a chat, and commands that JAI's agents run can record sound.",
  NSAppleEventsUsageDescription: "Commands that JAI's agents run can control other apps.",
  NSLocalNetworkUsageDescription:
    "Commands that JAI's agents run can reach other devices on your local network.",
  // The Reminders helper (reminders-helper/) reads them; macOS grants full access only, and to the app, so to everything it starts.
  NSRemindersFullAccessUsageDescription:
    "JAI lists your reminders, and commands that JAI's agents run can read and change them.",
};

// `plutil -replace` takes the value as an argument of its own (PlistBuddy reads quotes in its command and answers "Unclosed Quotes", with exit
// status 0, for an apostrophe) and adds the key when it is not there. Each value is read back: a build that does not have it fails.
export function setUsageDescriptions(plist, run = execFileSync) {
  for (const [key, text] of Object.entries({ ...USAGE_DESCRIPTIONS, ...NOTIFICATION_STYLE })) {
    run("/usr/bin/plutil", ["-replace", key, "-string", text, plist]);
    const back = String(
      run("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", plist], { encoding: "utf8" }),
    ).trim();
    if (back !== text) throw new Error(`${key} is not in Info.plist as set (it reads "${back}")`);
  }
}

async function packageMac() {
  const appIdentity = packageIdentity();
  const release = packageVersion(process.env.JAI_RELEASE_VERSION, appIdentity);
  const cleanConfig = process.env.JAI_MARKETPLACE_CONFIG
    ? path.resolve(process.env.JAI_MARKETPLACE_CONFIG)
    : undefined;
  if (appIdentity.official && !cleanConfig)
    throw new Error("Official packages require JAI_MARKETPLACE_CONFIG");
  const config = cleanConfig ? readMarketplaceConfig(cleanConfig, false) : null;
  const signedFixture = process.env.JAI_SIGNED_FIXTURE === "1";
  if (
    signedFixture &&
    (appIdentity.official ||
      !config ||
      config.origin.protocol !== "https:" ||
      !["127.0.0.1", "[::1]"].includes(config.origin.hostname))
  )
    throw Error(
      "Signed fixture adapters require a separate fork with an HTTPS loopback Marketplace.",
    );
  const rendererMode = path.join(desktop, "dist", "renderer-mode.json");
  if (
    !existsSync(rendererMode) ||
    JSON.parse(readFileSync(rendererMode, "utf8")).cleanSlate !== Boolean(cleanConfig)
  )
    throw new Error(
      "Renderer build does not match the requested Marketplace package mode. Rebuild with the same configuration.",
    );
  const packagedWorkspaces = cleanConfig ? cleanWorkspacePackages : workspacePackages;
  const destination = path.join(root, "release", `${appIdentity.display}.app`);
  const rehearsal = process.env.JAI_UNSIGNED_PACKAGE === "1";
  for (const required of [
    path.join(desktop, "dist/main.js"),
    path.join(desktop, "dist/renderer.html"),
    // Apple Reminders' helper, compiled by `pnpm build` (scripts/build-reminders-helper.mjs).
    path.join(desktop, "dist/reminders-helper"),
    // Dictation's helper, compiled by `pnpm build` (scripts/build-speech-helper.mjs): the app does not compile it at run time.
    path.join(desktop, "dist/speech-helper"),
    path.join(desktop, "dist/file-move"),
  ]) {
    if (!existsSync(required))
      throw new Error(`${path.relative(root, required)} is missing: run pnpm build first.`);
  }
  // The identity is chosen before anything is deleted: a signing setup that cannot be used (two certificates and no
  // JAI_SIGN_IDENTITY, a certificate that is not valid) must not cost the app that is already in release/.
  const identity = rehearsal ? null : await findIdentity();
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(path.dirname(destination), { recursive: true });
  // Requiring electron returns its executable (.../Electron.app/Contents/MacOS/Electron) and downloads it on first use.
  const electronApp = path.resolve(require("electron"), "../../..");
  execFileSync("/usr/bin/ditto", [electronApp, destination]);
  cpSync(
    path.join(path.dirname(electronApp), "LICENSE"),
    path.join(destination, "Contents/Resources/LICENSE.electron"),
  );
  cpSync(
    path.join(path.dirname(electronApp), "LICENSES.chromium.html"),
    path.join(destination, "Contents/Resources/LICENSES.chromium.html"),
  );
  cpSync(
    path.join(path.dirname(electronApp), "version"),
    path.join(destination, "Contents/Resources/electron-version"),
  );
  // Cookies are encrypted at rest; Node mode, NODE_OPTIONS and --inspect are off. Flipping breaks the signature, which is made last.
  await setPackageFuses(destination, { signedFixture });
  const target = path.join(destination, "Contents/Resources/app");
  const copiedDependencies = new Map();
  const recorder = cleanConfig ? dependencyRecorder() : undefined;
  if (cleanConfig) {
    // Electron's default welcome app is not part of the shipped JAI runtime.
    rmSync(path.join(destination, "Contents/Resources/default_app.asar"), { force: true });
    await validateCompiledOutputs(path.join(desktop, "src"), path.join(desktop, "dist"), {
      desktop: true,
    });
  }
  copyCompiled(
    path.join(desktop, "dist"),
    path.join(target, "dist"),
    () => false,
    Boolean(cleanConfig),
  );
  if (cleanConfig) {
    const entry = path.join(target, "dist", "main.js");
    const compiled = await require("esbuild").transform(readFileSync(entry, "utf8"), {
      loader: "js",
      format: "esm",
      target: "node26",
      define: {
        __JAI_CLEAN_SLATE_PACKAGE__: "true",
        __JAI_SIGNED_FIXTURE__: String(signedFixture),
      },
      minifySyntax: true,
    });
    if (
      /import\(["'](?:@tntfx\/jai-core(?:\/|["'])|@jai\/providers(?:\/|["'])|@jai\/[^/]+-plugin)/.test(
        compiled.code,
      )
    )
      throw new Error("Clean Slate entry still imports compatibility packages");
    writeFileSync(entry, compiled.code);
    cpSync(cleanConfig, path.join(target, "marketplace.json"));
  }
  for (const name of packagedWorkspaces) {
    const source = packageDir(name),
      dest = path.join(target, "node_modules", name);
    const workspaceManifest = JSON.parse(readFileSync(path.join(source, "package.json"), "utf8"));
    if (cleanConfig)
      await validateCompiledOutputs(path.join(source, "src"), path.join(source, "dist"));
    copyCompiled(
      path.join(source, "dist"),
      path.join(dest, "dist"),
      (file) =>
        Boolean(
          cleanConfig &&
          name === "@jai/accounts" &&
          /\/(planner|planner-cache)\.[cm]?js(?:\.map)?$/.test(file),
        ),
      Boolean(cleanConfig),
    );
    copyAssets(path.join(source, "src"), path.join(dest, "dist"));
    await copyDependencies(source, target, copiedDependencies, Boolean(cleanConfig), recorder);
    if (name === "memory-retrieval") {
      cpSync(path.join(root, "LICENSE"), path.join(dest, "LICENSE"));
      cpSync(path.join(root, "NOTICE"), path.join(dest, "NOTICE"));
    }
    writeFileSync(
      path.join(dest, "package.json"),
      JSON.stringify({
        name,
        version: workspaceManifest.version,
        license: workspaceManifest.license,
        type: "module",
        exports: {
          ...(existsSync(path.join(source, "src/index.ts")) ? { ".": "./dist/index.js" } : {}),
          "./package.json": "./package.json",
          "./*": "./dist/*.js",
        },
      }),
    );
  }
  if (recorder) await recorder.record(nodePtySource(desktop), includeNodePty);
  copyNodePty(target);
  writeFileSync(
    path.join(target, "package.json"),
    JSON.stringify({
      name: appIdentity.name,
      version: release.version,
      type: "module",
      main: "dist/main.js",
    }),
  );
  const plist = path.join(destination, "Contents/Info.plist");
  execFileSync("/usr/bin/plutil", [
    "-replace",
    "CFBundleName",
    "-string",
    appIdentity.display,
    plist,
  ]);
  cpSync(path.join(desktop, "src/JAI.icns"), path.join(destination, "Contents/Resources/JAI.icns"));
  // The notices of the code JAI adapts from other projects (the Instructions loaders) go with the app, as their licenses ask.
  cpSync(
    path.join(root, "THIRD_PARTY_NOTICES.md"),
    path.join(destination, "Contents/Resources/THIRD_PARTY_NOTICES.md"),
  );
  execFileSync("/usr/libexec/PlistBuddy", ["-c", "Set :CFBundleIconFile JAI.icns", plist]);
  execFileSync("/usr/libexec/PlistBuddy", [
    "-c",
    `Set :CFBundleIdentifier ${appIdentity.bundle}`,
    plist,
  ]);
  execFileSync("/usr/bin/plutil", [
    "-replace",
    "CFBundleDisplayName",
    "-string",
    appIdentity.display,
    plist,
  ]);
  const frameworks = path.join(destination, "Contents/Frameworks");
  for (const [helper, suffix] of helperSuffixes) {
    const helperPlist = path.join(frameworks, helper, "Contents/Info.plist");
    if (existsSync(helperPlist))
      execFileSync("/usr/bin/plutil", [
        "-replace",
        "CFBundleIdentifier",
        "-string",
        `${appIdentity.bundle}.${suffix}`,
        helperPlist,
      ]);
  }
  cpSync(path.join(root, "LICENSE"), path.join(destination, "Contents/Resources/LICENSE.jai"));
  cpSync(path.join(root, "NOTICE"), path.join(destination, "Contents/Resources/NOTICE.jai"));
  if (cleanConfig && appIdentity.official) {
    const urls = JSON.stringify([
      { CFBundleURLName: appIdentity.bundle, CFBundleURLSchemes: ["jai"] },
    ]);
    try {
      execFileSync("/usr/bin/plutil", ["-extract", "CFBundleURLTypes", "json", "-o", "-", plist], {
        stdio: "ignore",
      });
      execFileSync("/usr/bin/plutil", ["-replace", "CFBundleURLTypes", "-json", urls, plist]);
    } catch {
      execFileSync("/usr/bin/plutil", ["-insert", "CFBundleURLTypes", "-json", urls, plist]);
    }
  }
  // Before the signature: the signature covers Info.plist.
  setBundleVersion(plist, release);
  setUsageDescriptions(plist);
  if (cleanConfig)
    await sealCleanPayload(target, { allowFixture: signedFixture, dependencies: recorder.entries });
  if (cleanConfig || process.env.JAI_VERIFY_ARTIFACT_LICENSES === "1") {
    const inventory = await artifactInventory(destination, {
      requireRenderer: true,
      cleanSlate: Boolean(cleanConfig),
      allowFixture: signedFixture,
    });
    writeFileSync(
      path.join(destination, "Contents/Resources/JAI-ARTIFACT-INVENTORY.json"),
      JSON.stringify(inventory, null, 2) + "\n",
    );
  }
  if (!rehearsal) await signApp(destination, identity, { bundleId: appIdentity.bundle });
  console.log(destination);
}

// Only when run as the script (importing this file builds nothing). The real path is compared: node resolves symlinks in the
// module's address but not in argv[1], and a mismatch here would make `pnpm package:mac` do nothing and say nothing.
const runAsScript = () => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};
if (runAsScript()) {
  packageMac().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
