#!/bin/sh
# Builds the app for a simulator, installs it and launches it, so its screens can be looked at (the self-test is ios-selftest.sh).
# Usage: scripts/ios-run.sh <simulator udid> [scripted]    With `scripted` the app starts on a scripted provider and a few seeded chats
# (a debug build only: src/app/scripted.ts); without it, as a new install would. Evidence: evidence/ios-run.png (not committed).
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
cd "$here"
U=${1:?a simulator udid}
node scripts/build.mjs >/dev/null && node scripts/native-prepare.mjs >/dev/null
ID=$(node -p "require('./capacitor.config.json').appId")
mkdir -p evidence build
xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Debug -destination "platform=iOS Simulator,id=$U" -derivedDataPath build/dd build > build/xcodebuild.log 2>&1 \
  || { grep -E "error:|BUILD" build/xcodebuild.log | head -20; exit 1; }
xcrun simctl install "$U" build/dd/Build/Products/Debug-iphonesimulator/App.app
xcrun simctl terminate "$U" "$ID" >/dev/null 2>&1 || true
if [ "${2:-}" = scripted ]; then xcrun simctl launch "$U" "$ID" -selftest scripted >/dev/null; else xcrun simctl launch "$U" "$ID" >/dev/null; fi
sleep 6
xcrun simctl io "$U" screenshot evidence/ios-run.png >/dev/null 2>&1
echo "launched $ID on $U"
