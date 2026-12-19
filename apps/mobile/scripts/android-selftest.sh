#!/bin/sh
# Builds a debug APK, installs it on the attached emulator or phone, and runs the self-test twice (needs
# `pnpm --filter @jai/mobile selftest:server` running). Needs ANDROID_HOME and JAVA_HOME; GRADLE_USER_HOME is where Gradle keeps its cache.
# Evidence: evidence/android-*.png and evidence/android-selftest.log (not committed).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"
: "${ANDROID_HOME:?set ANDROID_HOME}" "${JAVA_HOME:?set JAVA_HOME}"
adb="$ANDROID_HOME/platform-tools/adb"
# The project the self-test runs in allows plain HTTP to the device's loopback (see native-prepare.mjs).
node scripts/build.mjs >/dev/null && node scripts/native-prepare.mjs --selftest >/dev/null
ID=$(node -p "require('./capacitor.config.json').appId")
mkdir -p evidence build
echo "sdk.dir=$ANDROID_HOME" > android/local.properties
(cd android && ./gradlew --no-daemon assembleDebug) > build/gradle.log 2>&1 \
  || { grep -E "error:|FAILED|wrong|BUILD|Unsupported|What went wrong" -A3 build/gradle.log | head -40; exit 1; }
"$adb" reverse tcp:47814 tcp:47814 >/dev/null
# A fresh emulator's Chrome shows its welcome screen first, which the sign-in tab would sit behind. SKIP_CHROME_FIRST_RUN=1 tells Chrome
# to skip it through its command-line file; no terms are accepted for anyone. Emulators only, and undone when the script ends.
if [ "${SKIP_CHROME_FIRST_RUN:-}" = 1 ]; then
  [ "$("$adb" shell getprop ro.kernel.qemu | tr -d '\r')" = 1 ] || { echo "SKIP_CHROME_FIRST_RUN is for an emulator only"; exit 1; }
  trap '"$adb" shell am clear-debug-app >/dev/null 2>&1; "$adb" shell rm -f /data/local/tmp/chrome-command-line; "$adb" shell am force-stop com.android.chrome' EXIT
  "$adb" shell "echo '_ --disable-fre --no-default-browser-check --no-first-run' > /data/local/tmp/chrome-command-line && chmod 755 /data/local/tmp/chrome-command-line"
  "$adb" shell am set-debug-app --persistent com.android.chrome
  "$adb" shell am force-stop com.android.chrome
fi
"$adb" install -r android/app/build/outputs/apk/debug/app-debug.apk >/dev/null
: > evidence/android-selftest.log
for mode in 1 2; do
  "$adb" shell am force-stop "$ID"
  "$adb" logcat -c
  "$adb" shell am start -W -n "$ID/.MainActivity" --es selftest "$mode" >/dev/null
  i=0
  until "$adb" logcat -d -s JaiSelfTest | grep -q "SELFTEST DONE"; do
    i=$((i + 1)); [ $i -gt 45 ] && { echo "self-test $mode did not finish"; break; }; sleep 2
  done
  "$adb" exec-out screencap -p > "evidence/android-selftest-$mode.png"
  "$adb" logcat -d -s JaiSelfTest | sed -n 's/.*JaiSelfTest: //p' >> evidence/android-selftest.log
done
cat evidence/android-selftest.log
# Both launches must have reached their last line, and said no failures.
[ "$(grep -c '^SELFTEST DONE mode=[12] failures=0$' evidence/android-selftest.log)" = 2 ] || { echo "SELF-TEST FAILED"; exit 1; }
echo "SELF-TEST PASSED (both launches, 0 failures)"
