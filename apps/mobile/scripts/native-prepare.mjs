// Makes the iOS and Android projects from the web build and the plugin: `pnpm --filter @jai/mobile build` first, then this.
// The ids come from mobile.config.local.json (not committed) or, failing that, mobile.config.example.json. Safe to run again.
// `--selftest` makes the project the self-test runs in (see below).
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { USAGE, ensurePlistString, withCameraQueries } from "./native-edits.mjs";
import { root } from "./bundle.mjs";

const read = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
const config = existsSync(join(root, "mobile.config.local.json"))
  ? read("mobile.config.local.json")
  : read("mobile.config.example.json");
if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/i.test(config.appId))
  throw new Error(`appId "${config.appId}" is not a valid bundle id`);
const run = (command, args) =>
  execFileSync(command, args, { cwd: root, stdio: "inherit", env: process.env });
const cap = (...args) => run(join(root, "node_modules/.bin/cap"), args);

writeFileSync(
  join(root, "capacitor.config.json"),
  `${JSON.stringify({ appId: config.appId, appName: config.appName, webDir: "dist/www", loggingBehavior: "none" }, null, 2)}\n`,
);
// `cap sync` rewrites the plugin's Package.swift for this app's paths, so it is made from the template and not committed.
const plugin = join(root, "../../packages/mobile-native");
copyFileSync(join(plugin, "Package.swift.template"), join(plugin, "Package.swift"));

if (!existsSync(join(root, "ios"))) cap("add", "ios", "--packagemanager", "SPM");
if (!existsSync(join(root, "android"))) cap("add", "android");

// Plain HTTP to the device's own loopback is for the self-test only (its stand-in server on the Mac); an app is not given it otherwise.
// `--selftest` allows it, and without the flag it is taken away again, so a project made for the self-test is not shipped with it.
const selftest = process.argv.includes("--selftest");

// iOS: App Transport Security's local-networking exception.
const plist = join(root, "ios/App/App/Info.plist");
const has = (() => {
  try {
    execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :NSAppTransportSecurity", plist], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false; // PlistBuddy exits 1 for a key that is not there
  }
})();
if (selftest && !has)
  execFileSync("/usr/libexec/PlistBuddy", [
    "-c",
    "Add :NSAppTransportSecurity dict",
    "-c",
    "Add :NSAppTransportSecurity:NSAllowsLocalNetworking bool true",
    plist,
  ]);
if (!selftest && has)
  execFileSync("/usr/libexec/PlistBuddy", ["-c", "Delete :NSAppTransportSecurity", plist]);

// The system sheets for the camera and the picture library say why the app asks (pictures are attached from either).
for (const [key, value] of Object.entries(USAGE)) ensurePlistString(plist, key, value);

// Android: the same, for 127.0.0.1 and localhost only (the self-test server through `adb reverse`). And no auto-backup: the secrets
// are sealed with a Keystore key that a backup does not carry.
const xml = join(root, "android/app/src/main/res/xml");
const configFile = join(xml, "network_security_config.xml");
const manifestPath = join(root, "android/app/src/main/AndroidManifest.xml");
let manifest = readFileSync(manifestPath, "utf8");
manifest = manifest
  .replace(' android:networkSecurityConfig="@xml/network_security_config"', "")
  .replace('android:allowBackup="true"', 'android:allowBackup="false"');
if (selftest) {
  mkdirSync(xml, { recursive: true });
  writeFileSync(
    configFile,
    `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="false">127.0.0.1</domain>
        <domain includeSubdomains="false">localhost</domain>
    </domain-config>
</network-security-config>
`,
  );
  manifest = manifest.replace(
    "<application",
    '<application android:networkSecurityConfig="@xml/network_security_config"',
  );
} else rmSync(configFile, { force: true });
manifest = withCameraQueries(manifest);
writeFileSync(manifestPath, manifest);

cap("sync");
