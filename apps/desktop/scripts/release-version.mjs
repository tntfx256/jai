// The version of a packaged app. A release is named by its ZIP (JAI-v<version>-mac-arm64.zip, the name the website's download page
// takes it from, apps/web/src/release-download.ts), and the same version is written into the app, so that `app.getVersion()` tells a
// preview from the final version: by semantic versioning 0.1.0-preview.1 is older than 0.1.0.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

// X.Y.Z or X.Y.Z-preview.N. Another kind of pre-release has no number to put in CFBundleVersion, so it is refused.
const VERSION = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-preview\.([1-9]\d*))?$/;
const PLUTIL = "/usr/bin/plutil";

/** `short` is CFBundleShortVersionString and `build` is CFBundleVersion: both numbers and dots only, `build` with the preview number. */
export function parseVersion(version) {
  const match = VERSION.exec(version ?? "");
  if (!match)
    throw new Error(
      `A release version is X.Y.Z or X.Y.Z-preview.N, not ${version ? JSON.stringify(version) : "empty"}.`,
    );
  const [, short, preview] = match;
  return { version, short, build: preview ? `${short}.${preview}` : short };
}

/** The version of a package: JAI_RELEASE_VERSION when set, which the official app requires. Other packages are otherwise 0.1.0. */
export function packageVersion(version, { official }) {
  if (version) return parseVersion(version);
  if (official) throw new Error("Official packages require JAI_RELEASE_VERSION");
  return parseVersion("0.1.0");
}

/** The version a release ZIP is named for. */
export function archiveVersion(archive) {
  const version = /^JAI-v(.+)-mac-arm64\.zip$/.exec(path.basename(archive))?.[1];
  if (!version) throw new Error("Expected a release ZIP named JAI-v<version>-mac-arm64.zip.");
  return parseVersion(version);
}

const versionKeys = ({ short, build }) => [
  ["CFBundleShortVersionString", short],
  ["CFBundleVersion", build],
];
const plistValue = (plist, key, run) =>
  String(run(PLUTIL, ["-extract", key, "raw", "-o", "-", plist], { encoding: "utf8" })).trim();

/** Writes the two bundle versions into Info.plist and reads them back. */
export function setBundleVersion(plist, release, run = execFileSync) {
  for (const [key, value] of versionKeys(release)) {
    run(PLUTIL, ["-replace", key, "-string", value, plist]);
    const back = plistValue(plist, key, run);
    if (back !== value) throw new Error(`${key} is not in Info.plist as set (it reads "${back}")`);
  }
}

/** Throws unless the packaged app says it is `release`, in its package.json and in its Info.plist. */
export function assertAppVersion(app, release, run = execFileSync) {
  const manifest = JSON.parse(
    readFileSync(path.join(app, "Contents/Resources/app/package.json"), "utf8"),
  );
  if (manifest.version !== release.version)
    throw new Error(`The app is version ${manifest.version}, not ${release.version}.`);
  const plist = path.join(app, "Contents/Info.plist");
  for (const [key, value] of versionKeys(release)) {
    const found = plistValue(plist, key, run);
    if (found !== value) throw new Error(`The app's ${key} is ${found}, not ${value}.`);
  }
}
