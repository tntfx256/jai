// Compiles the wake helper (wake-helper/): the root daemon `jai-wake-helper` and the client `jai-wake` that JAI runs to register it and
// set its wakes (src/mac-wake.ts, docs/schedules-plan.md). Both go to dist/; `pnpm package:mac` copies them into JAI.app/Contents/MacOS
// and the daemon's plist into Contents/Library/LaunchDaemons, and signs them. A run from source has no app bundle, so it never uses them.
// A build whose sources and target are unchanged keeps the binaries it has. Without the Command Line Tools the build goes on without them;
// `pnpm package:mac` refuses to package without them.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const desktop = path.join(import.meta.dirname, "..");
export const wakeHelperDir = path.join(desktop, "wake-helper");
export const wakePlist = path.join(wakeHelperDir, "io.tntfx.jai.wake.plist");
/** SMAppService and NSXPCListener's code-signing requirement are in macOS 13 and later. */
export const WAKE_HELPER_MIN_MACOS = "13.0";
/** The two programs, by file in dist/, with their sources and the signing identifier the daemon checks. */
export const wakePrograms = [
  // The daemon carries an Info.plist inside its binary: codesign takes its bundle identifier as the signing identifier, and the app's
  // --deep signature, which re-signs every program in Contents/MacOS, would otherwise name it by its file.
  {
    name: "jai-wake-helper",
    identifier: "io.tntfx.jai.wake.helper",
    sources: ["WakeProtocol.swift", "daemon.swift"],
    embedInfo: true,
  },
  // The client has none: a program's embedded Info.plist becomes its main bundle's identity, and SMAppService must see JAI.app's. So the
  // --deep signature names it by its file, `jai-wake`, which is the identifier the daemon requires (with the team).
  {
    name: "jai-wake",
    identifier: "jai-wake",
    sources: ["WakeProtocol.swift", "client.swift"],
    embedInfo: false,
  },
];
export const wakeProgramPath = (name) => path.join(desktop, "dist", name);

const infoPlist = ({ name, identifier }) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${identifier}</string>
  <key>CFBundleName</key>
  <string>${name}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
</dict>
</plist>
`;

const compile = (args) =>
  new Promise((resolve) => {
    execFile("/usr/bin/swiftc", args, { timeout: 300_000 }, (error, _stdout, stderr) =>
      resolve(error ? String(stderr || error.message).trim() : null),
    );
  });

/** Builds both programs unless each in dist/ was built from the same sources for the same target. True when both are there. */
export async function buildWakeHelper({ log = console } = {}) {
  if (process.platform !== "darwin") return false;
  if (!existsSync("/usr/bin/swiftc")) {
    log.warn(
      "The wake helper was not built (no /usr/bin/swiftc): JAI will not be able to wake the Mac.",
    );
    return false;
  }
  const target = `${arch() === "x64" ? "x86_64" : "arm64"}-apple-macos${WAKE_HELPER_MIN_MACOS}`;
  for (const program of wakePrograms) {
    const output = wakeProgramPath(program.name);
    const stamp = `${output}.sha256`;
    const sources = program.sources.map((file) => path.join(wakeHelperDir, file));
    const hash = createHash("sha256");
    for (const source of sources) hash.update(readFileSync(source));
    const digest = hash
      .update(program.embedInfo ? infoPlist(program) : "")
      .update(target)
      .digest("hex");
    if (existsSync(output) && existsSync(stamp) && readFileSync(stamp, "utf8") === digest) continue;
    rmSync(stamp, { force: true });
    mkdirSync(path.dirname(output), { recursive: true });
    const temp = `${output}.${process.pid}.${randomUUID()}.tmp`;
    const info = `${temp}.plist`;
    if (program.embedInfo) writeFileSync(info, infoPlist(program));
    const problem = await compile([
      "-O",
      "-parse-as-library",
      "-target",
      target,
      ...sources,
      ...(program.embedInfo
        ? [
            "-Xlinker",
            "-sectcreate",
            "-Xlinker",
            "__TEXT",
            "-Xlinker",
            "__info_plist",
            "-Xlinker",
            info,
          ]
        : []),
      "-o",
      temp,
    ]).finally(() => rmSync(info, { force: true }));
    if (problem || !existsSync(temp)) {
      rmSync(temp, { force: true });
      rmSync(output, { force: true });
      log.warn(`The wake helper's ${program.name} was not built: ${problem ?? "no output"}`);
      return false;
    }
    renameSync(temp, output);
    writeFileSync(stamp, digest);
    log.log(`Built the wake helper's ${program.name} for ${target}.`);
  }
  return true;
}

// Only when run as the script (the real path: argv[1] keeps symlinks).
const runAsScript = () => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};
if (runAsScript()) await buildWakeHelper();
