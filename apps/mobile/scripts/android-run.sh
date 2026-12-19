#!/bin/sh
# Builds a debug APK, installs it on the attached emulator or phone and launches it, so its screens can be looked at (the self-test is
# android-selftest.sh). Usage: scripts/android-run.sh [scripted]    With `scripted` the app starts on a scripted provider and a few seeded
# chats (a debug build only: src/app/scripted.ts); without it, as a new install would. Needs ANDROID_HOME and JAVA_HOME; GRADLE_USER_HOME is
# where Gradle keeps its cache. Evidence: evidence/android-run.png (not committed).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"
: "${ANDROID_HOME:?set ANDROID_HOME}" "${JAVA_HOME:?set JAVA_HOME}"
adb="$ANDROID_HOME/platform-tools/adb"
node scripts/build.mjs >/dev/null && node scripts/native-prepare.mjs >/dev/null
ID=$(node -p "require('./capacitor.config.json').appId")
mkdir -p evidence build
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
(cd android && ./gradlew --no-daemon assembleDebug) > build/gradle.log 2>&1 \
  || { grep -E "error:|FAILED|wrong|BUILD|Unsupported|What went wrong" -A3 build/gradle.log | head -40; exit 1; }
"$adb" install -r android/app/build/outputs/apk/debug/app-debug.apk >/dev/null
"$adb" shell am force-stop "$ID"
if [ "${1:-}" = scripted ]; then "$adb" shell am start -W -n "$ID/.MainActivity" --es selftest scripted >/dev/null; else "$adb" shell am start -W -n "$ID/.MainActivity" >/dev/null; fi
sleep 6
"$adb" exec-out screencap -p > evidence/android-run.png
echo "launched $ID"
