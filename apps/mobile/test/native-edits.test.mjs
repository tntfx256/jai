// The generated projects' edits for pictures: the plist strings (macOS only: PlistBuddy) and the manifest's camera query.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USAGE, ensurePlistString, withCameraQueries } from "../scripts/native-edits.mjs";

const manifest = `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <application
        android:allowBackup="false">
    </application>

    <uses-permission android:name="android.permission.INTERNET" />
</manifest>
`;

test("the manifest asks to see the camera app, once, as a direct child before the application, and asks for no CAMERA permission", () => {
  const edited = withCameraQueries(manifest);
  assert.match(
    edited,
    /<queries>\s*<intent>\s*<action android:name="android.media.action.IMAGE_CAPTURE" \/>/,
  );
  assert.ok(edited.indexOf("<queries>") < edited.indexOf("<application"));
  assert.doesNotMatch(edited, /permission\.CAMERA/);
  assert.equal(withCameraQueries(edited), edited, "running it again changes nothing");
  assert.throws(() => withCameraQueries("<manifest></manifest>"), /no <application>/);
});

test(
  "the plist gets its two usage strings, and a second run sets them again without a second key",
  { skip: !existsSync("/usr/libexec/PlistBuddy") },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "plist-"));
    const plist = join(dir, "Info.plist");
    writeFileSync(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleName</key><string>JAI</string></dict></plist>\n`,
    );
    for (const [key, value] of Object.entries(USAGE)) ensurePlistString(plist, key, value);
    for (const [key, value] of Object.entries(USAGE)) ensurePlistString(plist, key, value);
    const text = readFileSync(plist, "utf8");
    for (const key of Object.keys(USAGE))
      assert.equal(text.split(`<key>${key}</key>`).length - 1, 1, key);
    const read = (key) =>
      execFileSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, plist], {
        encoding: "utf8",
      }).trim();
    assert.equal(read("NSCameraUsageDescription"), USAGE.NSCameraUsageDescription);
    assert.equal(read("CFBundleName"), "JAI");
  },
);
