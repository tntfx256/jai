#!/bin/sh
# Builds the app for a simulator, installs it, and runs the self-test twice (needs `pnpm --filter @jai/mobile selftest:server` running).
# Usage: scripts/ios-selftest.sh <simulator udid>    Evidence: evidence/ios-*.png and evidence/ios-selftest.log (not committed).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"
U=${1:?a simulator udid}
# The project the self-test runs in allows plain HTTP to the Mac's loopback (see native-prepare.mjs).
node scripts/build.mjs >/dev/null && node scripts/native-prepare.mjs --selftest >/dev/null
ID=$(node -p "require('./capacitor.config.json').appId")
mkdir -p evidence build
xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Debug -destination "platform=iOS Simulator,id=$U" -derivedDataPath build/dd build > build/xcodebuild.log 2>&1 \
  || { grep -E "error:|BUILD" build/xcodebuild.log | head -20; exit 1; }
xcrun simctl install "$U" build/dd/Build/Products/Debug-iphonesimulator/App.app
: > evidence/ios-selftest.log
for mode in 1 2; do
  xcrun simctl terminate "$U" "$ID" >/dev/null 2>&1 || true
  start=$(date "+%Y-%m-%d %H:%M:%S")
  xcrun simctl launch "$U" "$ID" -selftest "$mode" >/dev/null
  # Wait for the line the self-test ends on (at most 90 s).
  i=0
  until xcrun simctl spawn "$U" log show --start "$start" --info --debug --predicate 'eventMessage CONTAINS "JaiSelfTest"' 2>/dev/null | grep -q "(Foundation) JaiSelfTest SELFTEST DONE"; do
    i=$((i + 1)); [ $i -gt 45 ] && { echo "self-test $mode did not finish"; break; }; sleep 2
  done
  xcrun simctl io "$U" screenshot "evidence/ios-selftest-$mode.png" >/dev/null 2>&1
  xcrun simctl spawn "$U" log show --start "$start" --info --debug --predicate 'eventMessage CONTAINS "JaiSelfTest"' 2>/dev/null | sed -n 's/.*(Foundation) JaiSelfTest //p' >> evidence/ios-selftest.log
done
cat evidence/ios-selftest.log
# Both launches must have reached their last line, and said no failures.
[ "$(grep -c '^SELFTEST DONE mode=[12] failures=0$' evidence/ios-selftest.log)" = 2 ] || { echo "SELF-TEST FAILED"; exit 1; }
echo "SELF-TEST PASSED (both launches, 0 failures)"
