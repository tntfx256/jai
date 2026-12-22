# Independent JAI Core UI with Tauri

This example uses Tauri 2.13, its Rust host and a small HTML/CSS/JavaScript frontend. It consumes the compiled Core fixture through private stdin/stdout, independent of Electron, React and JAI's source workspace. A minimal UI is supplied to demonstrate the contract. The fixture uses scripted responses and no real model provider credentials.

## Build and run

Prerequisites are Node 26.15.1, pnpm 12.10.1, Rust 1.100.1 via [rustup](https://rustup.rs/), macOS Xcode or command-line tools. See [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). A native run has been exercised on Apple silicon macOS 27.3; additional platforms are unverified.

Prepare an independent Core artifact installation with the [Hello Core example](../hello-core/README.md). It also shows how to build the separate Theme tarball. Set `JAI_SOURCE` to the absolute repository path and `PACKS` to that tarball directory. From a fresh directory outside the workspace, copy this example, install the Theme tarball and build:

```sh
TAURI_WORK="$(mktemp -d)"
cp -R "$JAI_SOURCE/examples/alternate-ui-tauri/." "$TAURI_WORK/"
cd "$TAURI_WORK"
pnpm add "$PACKS/tntfx-jai-theme-1.0.0.tgz"
pnpm run build
```

To make and validate a theme from the sample, then import it in the native window:

```sh
cp "$JAI_SOURCE/examples/themes/forest.jaitheme" ./author-forest.jaitheme
pnpm exec jai-theme validate ./author-forest.jaitheme
```

Edit the copied file's metadata and colors for your own theme and validate it again. Under Appearance, choose the file, review the preview and apply it. The fixture never contacts a provider.

The example pins its frontend builder and the Rust dependency graph. For ordinary installs, publicly available npm/crates.io dependencies can be downloaded. The JAI artifacts must be the exact local tarballs under test. Set the trusted launcher, Node and independent profile in the launching shell, and run the real Tauri app with its embedded web assets:

```sh
export JAI_NODE="$(command -v node)"
export JAI_CORE_LAUNCHER="$WORK/node_modules/.bin/jai-core-fixture"
export JAI_CORE_PROFILE="$(mktemp -d)"
cargo run --locked --manifest-path src-tauri/Cargo.toml
```

Run again with the same profile to read persisted chats. Use the fixture executable for all demonstrations. To switch to a separately authorized real provider, select the packed `jai-core` launcher in the host environment and configure a supported key through the UI. This uses the provider's service and may incur charges. The standalone example neither bundles Node nor promises a signed distribution. The existing official application profile is not a valid example profile.

## Exercise the example

- Select **New chat** and send `Hello from Tauri`. The transcript streams and retains the scripted reply. **Refresh** reads authoritative state. **Reload UI** reloads the local WebView while the same Core process continues. A read-only request whose callback is lost on navigation has a three-second deadline and one retry. Send, stop, decision and key mutations never use this retry.
- Send `Slow reply` and select **Stop** during streaming. Stop requests the abort of the current reply only. It does not close the transport. Send another message while a turn is running to observe the queue.
- Send `Ask me a question`; select an answer on the fixture's decision card. The answer is sent to the exact pending decision ID. The UI has no generic approval bypass.
- In Provider settings, save a synthetic key for OpenRouter and remove it again while using the test fixture. The production launcher requires real keys and protected storage. Keys are write-only; no readback appears in the UI.
- Under Appearance choose `forest.jaitheme` from `examples/themes`, review both preview colors and warnings, and apply the theme. Use Default to restore the built-in palette. This sample UI uses the public theme resolver and keeps appearance separate from Core. It doesn't install or persist theme packages as the official UI does.
- Quit and relaunch the app with the same independent profile. It reopens persisted state. The host closes Core's stdin and waits up to eight seconds before terminating a stuck child. There is no automatic resend after transport loss or unknown mutation result. WebKit can replay a pending Tauri invocation on reload. The host rejects an already seen action nonce with `OUTCOME_UNKNOWN`; no replay reaches Core. The bounded host-lifetime nonce set never evicts IDs and fails closed after 65,536 distinct actions. Restart the example before a new action when exhausted. It stores neither request content nor persistent receipts.

## Host boundary

The Rust process chooses the absolute launcher and profile from its trusted launch environment, verifies the exact Node version and starts a child without a command shell. The local WebView has no generic stdin, spawn, file-access or shell command. It can invoke ten explicit Tauri commands for the demonstrated chat, decision, provider and connection operations. The Rust host validates Core 1.0 and rejects a missing, noninteger or unsupported minor version. Its ordered `core.change` stream includes a connection-local instance and cursor. The frontend subscribes before obtaining the host cursor and reads the saved list and selected chat before enabling writes. A gap in the WebView event stream disables actions locally and immediately rejects pending mutation promises as `OUTCOME_UNKNOWN`. **Reload UI** obtains a fresh checkpoint and reads saved chats while the host keeps Core running. Actual pipe loss is handled by the host, which rejects admitted pending mutations as `OUTCOME_UNKNOWN` and pending reads as `RESYNC_REQUIRED`, then cleans up its child. Restart the application with the same profile after transport loss. In either case, inspect saved state and explicitly initiate any new action. There is no automatic mutation retry. Native navigation is limited to the embedded `tauri://localhost/` or `/index.html` document, and popup navigation is denied. The capability configuration grants only event listening/unlistening. The host enforces bounded LF-delimited frames (8 MiB), example requests (128 KiB), 64 outstanding requests with control capacity reserved, and no short send deadline. When a chat is too large for a wire response, read pages from `core.getChatPage` and reconcile subsequent UTF-16 deltas. Oversized change notifications carry the original transition type and bounded `transition` state (draft clearance, chat/reply status, decision ID and queue count). The frontend uses that state immediately and refreshes the affected chat and list for complete data. No HTTP listener or remote server is created.

Run the Rust navigation and framing checks after building the frontend:

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

The prototype doesn't offer desktop-only shell or browser controls, image/PDF attachments or all Core domain methods. Those capabilities must be advertised and tested by a host that supplies the relevant implementation. For full protocol and supported operations see the [Core API reference](../../docs/public/developers/core-api.md).
