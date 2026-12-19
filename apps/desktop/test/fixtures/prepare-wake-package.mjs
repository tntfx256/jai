// Build and sign a disposable fork's distinct wake helper. This never registers or starts a service.
// Run through heavy: node prepare-wake-package.mjs <generated-source-dir> <fork.app> <Apple-Development-SHA1>
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { arch, tmpdir } from "node:os";
import path from "node:path";

const [source, input, identity] = process.argv.slice(2);
if (
  !source ||
  !input ||
  !identity ||
  !path.isAbsolute(source) ||
  !path.isAbsolute(input) ||
  !/^[A-F0-9]{40}$/.test(identity)
)
  throw new Error("Name generated sources, a fork app and a signing identity SHA-1.");
const protocol = readFileSync(path.join(source, "WakeProtocol.swift"), "utf8");
const service = /let wakeServiceName = "(com\.jai\.waketest\.t[a-f0-9]{24}\.wake)"/.exec(
  protocol,
)?.[1];
if (
  !service ||
  !protocol.includes(`let wakeEventOwner = "${service}"`) ||
  !protocol.includes(`let wakePlistName = "${service}.plist"`)
)
  throw new Error("Not a uniquely scoped wake test source.");
const bundle = service.slice(0, -5);
const actualBundle = execFileSync(
  "/usr/libexec/PlistBuddy",
  ["-c", "Print :CFBundleIdentifier", path.join(input, "Contents/Info.plist")],
  { encoding: "utf8" },
).trim();
if (actualBundle !== bundle || existsSync(path.join(input, "Contents/MacOS/jai-wake")))
  throw new Error("The fork must match the generated identity and have no existing wake helper.");
const scratch = mkdtempSync(path.join(tmpdir(), "jai-wake-package-"));
const app = path.join(scratch, "Wake Test.app");
execFileSync("/usr/bin/ditto", [input, app]);
const bin = path.join(app, "Contents/MacOS");
const launchDaemons = path.join(app, "Contents/Library/LaunchDaemons");
mkdirSync(launchDaemons, { recursive: true });
cpSync(path.join(source, `${service}.plist`), path.join(launchDaemons, `${service}.plist`));
const helperInfo = path.join(scratch, "helper-info.plist");
writeFileSync(
  helperInfo,
  `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${service}.helper</string><key>CFBundleName</key><string>jai-wake-helper</string><key>CFBundleVersion</key><string>1</string></dict></plist>`,
);
const target = `${arch() === "x64" ? "x86_64" : "arm64"}-apple-macos13.0`;
for (const [file, swift, extra] of [
  ["jai-wake", "client.swift", []],
  [
    "jai-wake-helper",
    "daemon.swift",
    [
      "-Xlinker",
      "-sectcreate",
      "-Xlinker",
      "__TEXT",
      "-Xlinker",
      "__info_plist",
      "-Xlinker",
      helperInfo,
    ],
  ],
]) {
  execFileSync(
    "/usr/bin/swiftc",
    [
      "-O",
      "-parse-as-library",
      "-target",
      target,
      path.join(source, "WakeProtocol.swift"),
      path.join(source, swift),
      ...extra,
      "-o",
      path.join(bin, file),
    ],
    { stdio: "inherit" },
  );
  execFileSync(
    "/usr/bin/codesign",
    [
      "--force",
      "--sign",
      identity,
      "--identifier",
      file === "jai-wake" ? "jai-wake" : `${service}.helper`,
      path.join(bin, file),
    ],
    { stdio: "inherit" },
  );
}
execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", identity, app], {
  stdio: "inherit",
});
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
const signed = (file) => {
  const result = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=4", file], { encoding: "utf8" });
  if (result.status !== 0) throw new Error("Could not inspect signed test helper.");
  return result.stderr;
};
const client = signed(path.join(bin, "jai-wake"));
const daemon = signed(path.join(bin, "jai-wake-helper"));
const team = /TeamIdentifier=([^\s]+)/.exec(client)?.[1];
if (
  !team ||
  team === "not" ||
  !daemon.includes(`TeamIdentifier=${team}`) ||
  !client.includes("Identifier=jai-wake") ||
  !daemon.includes(`Identifier=${service}.helper`)
)
  throw new Error("The signed helpers do not have the same valid team and expected identifiers.");
console.log(JSON.stringify({ scratch, app, bundle, service, owner: service, team }));
