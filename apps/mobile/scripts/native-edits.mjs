// The edits the generated iOS and Android projects get for pictures (docs/mobile-step-3-plan.md, P4c-b). Plain functions, so a test can
// run them on a sample file: native-prepare.mjs calls them on the projects Capacitor made.
import { execFileSync } from "node:child_process";

const PLIST = "/usr/libexec/PlistBuddy";

/** What the system's sheets say when the app asks to use the camera or read a picture the person chose. */
export const USAGE = {
  NSCameraUsageDescription:
    "JAI uses the camera when you choose Take a photo, to attach the picture to a message.",
  NSPhotoLibraryUsageDescription: "JAI reads the pictures you choose, to attach them to a message.",
};

/** Sets a string key in an Info.plist, adding it when it is not there. Safe to run again. */
export function ensurePlistString(plist, key, value) {
  try {
    execFileSync(PLIST, ["-c", `Print :${key}`, plist], { stdio: "ignore" });
    execFileSync(PLIST, ["-c", `Set :${key} ${JSON.stringify(value)}`, plist]);
  } catch {
    execFileSync(PLIST, ["-c", `Add :${key} string ${JSON.stringify(value)}`, plist]);
  }
}

const QUERY = `    <queries>
        <intent>
            <action android:name="android.media.action.IMAGE_CAPTURE" />
        </intent>
    </queries>
`;

/**
 * Android 11 hides the camera app from a package that does not ask: the file chooser's "Take a photo" checks that the capture intent
 * resolves, and without this it falls back to the plain picker. Nothing here asks for the CAMERA permission. Safe to run again.
 */
export function withCameraQueries(manifest) {
  if (manifest.includes("android.media.action.IMAGE_CAPTURE")) return manifest;
  if (!manifest.includes("<application")) throw new Error("The manifest has no <application>.");
  return manifest.replace(/^([ \t]*)<application/m, `${QUERY}$1<application`);
}
