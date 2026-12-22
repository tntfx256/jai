# @jai/mobile

The phone app runs JAI Core in a Worker inside a Capacitor WebView. `src/node` supplies the phone's Node aliases and `packages/mobile-native` supplies the native adapters. See the [architecture guide](../../docs/public/developers/architecture.md) and [development guide](../../docs/public/developers/development.md).

```sh
pnpm --filter @jai/mobile build            # the page, the Worker and SQLite's wasm into dist/www
pnpm --filter @jai/mobile prepare:native   # the iOS and Android projects (ids from mobile.config.local.json)
pnpm --filter @jai/mobile test             # aliases, the engine's tests on the phone's SQLite, the bundle
```

For local native checks, copy `mobile.config.example.json` to `mobile.config.local.json` inside `apps/mobile` and choose a unique app ID. Use a disposable simulator or emulator. Start `pnpm --filter @jai/mobile selftest:server` from the repository root, then run `scripts/ios-selftest.sh <simulator-udid>` or `scripts/android-selftest.sh` from `apps/mobile`. Boot an iOS simulator with `xcrun simctl boot <simulator-udid>` to keep it headless. For Android, set `ANDROID_HOME`, `JAVA_HOME` and `ANDROID_SERIAL` to the intended emulator before running the script. Both self-test launches must report zero failures. They exercise native calls, protected storage and SQLite persistence.

`scripts/install-phone.mjs` lists connected devices when run without arguments and installs a built app on a selected phone. Physical-device release verification is separate from simulator tests.

To inspect the screens, `scripts/ios-run.sh <simulator-udid> [scripted]` and `scripts/android-run.sh [scripted]` build, install and launch the app. With `scripted` (debug builds only), the app uses a scripted provider, a database of its own and three seeded chats. Ordinary launches start as a new install does. `pnpm --filter @jai/mobile test` runs the host, bundle and screen tests.
