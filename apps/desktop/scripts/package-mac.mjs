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
import { enableCookieEncryption } from "./cookie-fuse.mjs";
import { findIdentity, signApp, signHelper } from "./mac-signing.mjs";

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
  "@tntfx/jai-core-client",
  "@tntfx/jai-theme",
  "@jai/engine",
  "@jai/providers",
  "@jai/accounts",
  "@jai/chat-state",
  "@jai/plugin-api",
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
const packageDir = (name) =>
  name === "memory-retrieval"
    ? path.join(root, "packages/memory-retrieval")
    : path.dirname(require.resolve(`${name}/package.json`));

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

function copyCompiled(source, dest) {
  cpSync(source, dest, {
    recursive: true,
    // Build hashes and the deferred wake programs are excluded from the public package.
    filter: (file) =>
      !/(\.d\.[cm]?ts|\.tsbuildinfo|\.sha256)$/.test(file) &&
      !/(^|\/)(jai-wake|jai-wake-helper)$/.test(file),
  });
}

// Third-party packages the workspace packages import (picomatch, ignore, yaml), with their own dependencies. They are copied from
// the pnpm store as real directories, because the bundle has no symlinks and no install step.
function copyDependencies(fromDir, target, copied = new Set()) {
  const manifest = JSON.parse(readFileSync(path.join(fromDir, "package.json"), "utf8"));
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (workspacePackages.includes(name) || copied.has(name)) continue;
    copied.add(name);
    const source = realpathSync(
      path.dirname(
        createRequire(path.join(fromDir, "package.json")).resolve(`${name}/package.json`),
      ),
    );
    cpSync(source, path.join(target, "node_modules", name), {
      recursive: true,
      filter: (file) => !/(^|\/)(test|tests|\.github)(\/|$)/.test(path.relative(source, file)),
    });
    copyDependencies(source, target, copied);
  }
}

/**
 * The Terminal's pty (docs/terminal-plan.md): `node-pty`, which the main process imports, so it must be in the app's own node_modules. The
 * package is 64 MB unpacked, most of it for Windows; what the app needs is its `lib`, its package.json and the macOS prebuilds, which are
 * N-API (one binary for any Electron). The tarball ships `spawn-helper` without the executable bit, so it is set here. Returns the two
 * programs to sign: `pty.node` and `spawn-helper` (each in Resources, where the app's --deep signature does not reach).
 */
export function copyNodePty(target, fromDir = desktop) {
  const source = realpathSync(
    path.dirname(
      createRequire(path.join(fromDir, "package.json")).resolve("node-pty/package.json"),
    ),
  );
  const dest = path.join(target, "node_modules", "node-pty");
  cpSync(source, dest, {
    recursive: true,
    filter: (file) => {
      const relative = path.relative(source, file);
      if (relative === "") return true;
      const [top, second] = relative.split(path.sep);
      if (top === "package.json" || top === "LICENSE") return true;
      if (top === "lib") return !/\.(test\.js|d\.ts|map)$/.test(file);
      if (top === "prebuilds") return second === undefined || second.startsWith("darwin-");
      return false;
    },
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
  // Cookies the Browser stores are encrypted at rest. Flipping the fuse breaks the signature, which is made last.
  await enableCookieEncryption(destination);
  const target = path.join(destination, "Contents/Resources/app");
  const copiedDependencies = new Set();
  copyCompiled(path.join(desktop, "dist"), path.join(target, "dist"));
  for (const name of workspacePackages) {
    const source = packageDir(name),
      dest = path.join(target, "node_modules", name);
    const workspaceManifest = JSON.parse(readFileSync(path.join(source, "package.json"), "utf8"));
    copyCompiled(path.join(source, "dist"), path.join(dest, "dist"));
    copyAssets(path.join(source, "src"), path.join(dest, "dist"));
    copyDependencies(source, target, copiedDependencies);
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
  const ptyPrograms = copyNodePty(target);
  writeFileSync(
    path.join(target, "package.json"),
    JSON.stringify({
      name: appIdentity.name,
      version: "0.1.0",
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
  const helperSuffixes = new Map([
    ["Electron Helper.app", "helper"],
    ["Electron Helper (GPU).app", "helper.gpu"],
    ["Electron Helper (Plugin).app", "helper.plugin"],
    ["Electron Helper (Renderer).app", "helper.renderer"],
  ]);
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
  // Before the signature: the signature covers Info.plist.
  setUsageDescriptions(plist);
  if (!rehearsal) {
    await signHelper(path.join(target, "dist/speech-helper"), identity);
    await signHelper(path.join(target, "dist/reminders-helper"), identity);
    await signHelper(path.join(target, "dist/file-move"), identity);
    for (const program of ptyPrograms) await signHelper(program, identity);
  }
  if (process.env.JAI_VERIFY_ARTIFACT_LICENSES === "1") {
    const inventory = await artifactInventory(destination, { requireRenderer: true });
    writeFileSync(
      path.join(destination, "Contents/Resources/JAI-ARTIFACT-INVENTORY.json"),
      JSON.stringify(inventory, null, 2) + "\n",
    );
  }
  if (!rehearsal) await signApp(destination, identity);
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
