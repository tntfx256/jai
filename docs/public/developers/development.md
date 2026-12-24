# Development

Install Node.js 26.15.1, pnpm 12.10.1 and Xcode command-line tools with the macOS 26 SDK or newer for native SpeechAnalyzer dictation. Run `pnpm install --frozen-lockfile` and `pnpm start` from the root. The first Electron download needs network access.

Run `pnpm check`, `pnpm lint` and `pnpm format:check`. `pnpm build` builds the desktop app. `pnpm test:design` checks the design board. Evaluation suites are separate and may need additional data or services. Never run live paid evaluations as part of ordinary contribution checks.

For a single phone bridge test, run from `apps/mobile`:

```sh
pnpm exec node --import ./test/fixtures/phone-node.mjs --test ./test/host/bridge.test.mjs
```

The desktop Help menu can show setup and support directions or copy version-only troubleshooting information, excluding chat text, account details, local paths and credentials.

Use temporary profiles and fake providers for tests. Do not use a real account or overwrite an existing JAI database.

## Local account setup

Register your own OAuth application with the relevant provider. Google and Microsoft account clients can be configured locally using `JAI_GOOGLE_CLIENT_ID`, `JAI_GOOGLE_CLIENT_SECRET`, and `JAI_MICROSOFT_CLIENT_ID`, or the corresponding `google-oauth.json` and `microsoft-oauth.json` files in the JAI profile. Set file permissions to `0600` (`chmod 600` on macOS) and keep these values private. Do not place them in a release artifact.

See [provider availability](../users/providers.md) for the currently enabled routes and restrictions.

The initial public snapshot excludes evaluation suites whose redistribution is still being reviewed. Use `pnpm check:release` for its deterministic included tests.

## Isolated profiles and forks

After building, run the source app with a new data directory for development:

```sh
pnpm --filter @jai/desktop build
cd apps/desktop
pnpm exec electron . --user-data-dir="$(mktemp -d)"
```

Source runs and default local packages use a checkout-specific data and application identity. Use `JAI_FORK_ID=com.example.myjai pnpm package:mac` to select a stable independent macOS app identity. Choose a reverse-DNS identifier that you control. Only an intentional official build uses `JAI_OFFICIAL_PACKAGE=1 JAI_RELEASE_VERSION=0.1.0-preview.1 pnpm package:mac` (`pnpm install:mac` with `JAI_OFFICIAL_PACKAGE=1` needs the version too). An official package refuses to build without `JAI_RELEASE_VERSION` (`X.Y.Z` or `X.Y.Z-preview.N`, with `Z` up to 99 and `N` up to 998); other packages are version 0.1.0 unless it is set. `CFBundleShortVersionString` is `X.Y.Z` and `CFBundleVersion` is `X.<Y*100+Z>.<N, or 999 for a final release>`, so a final release sorts above its previews. Fork bundles have their own package identity. Automatic system wake is deferred; both official preview and fork bundles omit its daemon and client. If upgrading from an earlier private build that enabled wake, first use Settings → Permissions → Wake the Mac → Turn Off to clear JAI’s existing wake events and unregister the old helper before replacing the app. For a stable local signed build, select an Apple Development certificate using `JAI_SIGN_IDENTITY`. Create one in Xcode Settings → Accounts → Manage Certificates if you have an authorized Apple account. Ad hoc signing is a development fallback and can cause macOS to ask again for protected resources. The `--jai-import-legacy` switch is reserved for an intentional upgrade of the official app's old local account and key stores. Back up the profile first. If an upgrade fails, restore the backup with the previous compatible binary.

## Git hooks

There is no pull request check on GitHub. `pnpm install` turns on the hooks in `.githooks`:

- **Before a commit:** the staged files are linted and formatted.
- **Before a push:** a secret scan (needs [gitleaks](https://github.com/gitleaks/gitleaks)), `pnpm audit --prod` and `pnpm check:release`. This takes several minutes, needs macOS and a clean checkout of what is pushed.

`--no-verify` skips a hook. A maintainer runs the checks on a contributed change before merging it.

## Release rehearsal

The `pre-push` hook runs `pnpm audit --prod`. The separate **Full dependency audit** workflow checks the entire dependency graph on demand (`workflow_dispatch`), including development dependencies. The maintainer reviews any failures and resolves applicable findings before release.

A release operator runs the full checks on the exact frozen source commit in a fresh clone, even if a focused check passed on an earlier commit:

```sh
pnpm install --frozen-lockfile
pnpm audit --prod
pnpm audit
pnpm check:release
```

Record the source SHA and the results of all four commands. Check build-time dependency risk as well as production dependencies. A local unsigned artifact can then be assembled without Apple credentials:

```sh
JAI_MARKETPLACE_CONFIG=/absolute/path/public-marketplace.json pnpm build
JAI_MARKETPLACE_CONFIG=/absolute/path/public-marketplace.json JAI_OFFICIAL_PACKAGE=1 JAI_RELEASE_VERSION=0.1.0-preview.1 JAI_UNSIGNED_PACKAGE=1 JAI_VERIFY_ARTIFACT_LICENSES=1 node apps/desktop/scripts/package-mac.mjs
node apps/desktop/scripts/release-mac.mjs --rehearse release/JAI.app
```

The unsigned bundle is for inspecting files and license inventory. Generate the installed workspace dependency SBOM with `node scripts/source-inventory.mjs > source-sbom.json`. The BOM records the lockfile hash and lists optional packages absent on the current platform. A release operator must use a reviewed frozen source commit, the authorized Developer ID certificate and Apple notary credentials, and run the final signed application tests on clean macOS systems. The release CLI requires a clean checkout and explicit identity (`JAI_RELEASE_SIGN_IDENTITY`), notary keychain profile (`JAI_NOTARY_PROFILE`), frozen commit (`JAI_SOURCE_SHA`) and public Marketplace configuration (`JAI_MARKETPLACE_CONFIG`). Production release also requires the reviewed configuration digest (`JAI_MARKETPLACE_CONFIG_SHA256`) and the canonical Marketplace origin. The ZIP name carries the version: `--release` and `--rehearse` with a ZIP accept only `JAI-v<version>-mac-arm64.zip`, write that version into the app, and fail unless the app and the app unpacked from the ZIP have it and have the expected Electron fuses (cookie encryption on; `RunAsNode`, `NODE_OPTIONS` and `--inspect` off). Run `node apps/desktop/scripts/release-mac.mjs --release /absolute/path/JAI-v0.1.0-preview.1-mac-arm64.zip` only after the signing prerequisites and source review are complete. See [Apple's notarization guide](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution).

Mobile is development source only. Use a unique app ID in `apps/mobile/mobile.config.local.json` before generating native projects. The mobile build does not embed OAuth client credentials. Native SDK and device support will be verified before a mobile release.

## Plugin packages

See [Plugin packages](plugins.md) for local packaging, signed metadata, capability declarations and recovery. No production signing key or live account is needed to exercise the package fixtures.

The installed-plugin desktop uses a separate profile and an explicit public Marketplace configuration. The configuration JSON has `origin` (an HTTPS origin), `rootPublicKey` (base64 DER Ed25519 SPKI), and `officialPublisher` (`id`, `lineage`, and `keyIds`, the approved SHA-256 public-key fingerprints). Keep the private keys offline; the configuration contains public values only. To exercise an isolated source build with your own signed test catalog:

```sh
JAI_MARKETPLACE_CONFIG=/absolute/path/public-marketplace.json pnpm --filter @jai/desktop build
pnpm --filter @jai/desktop exec electron . --jai-marketplace-config=/absolute/path/public-marketplace.json --user-data-dir=/absolute/path/new-profile
```

An unsigned fork build embeds the same public configuration and excludes the compatibility providers and slot implementations:

```sh
JAI_MARKETPLACE_CONFIG=/absolute/path/public-marketplace.json JAI_UNSIGNED_PACKAGE=1 pnpm package:mac
```

A packaged app uses its embedded root configuration. The source entry accepts explicitly configured local loopback fixtures. The `--user-data-dir` folder must not exist yet, or be your own folder with mode `0700`; JAI refuses any other. Never point a test launch at an existing JAI profile.

### Developer-reviewed providers

The desktop host gives the three JAI catalog providers their reviewed credential and billing adapters. For other providers, a developer can add `provider-reviews.json` to their new profile before starting JAI, then install the exact reviewed plugin through Marketplace or local import. Set the file's permissions to `0600`. The file is an array of reviews. A generic provider review contains `id`, `sha256` (the package digest), `kind` (`generic`), `billing` (`api-key` or `subscription`), `accounts` (objects containing `id` and `identity`) and `routes` (objects containing `id`, `model` and `accountId`). Account and route IDs start with the provider's declared route name followed by `:`. The host admits only the listed models and accounts, for an explicit user pick, and gives no official provider credentials or automatic paid routing access. Updating the package requires review of its new digest.

The local-only Claude and Antigravity packages load only when JAI runs from source: the packaged app accepts a `jai/` name only with JAI's signature, and these adapters are not published. They use `kind: "native"` with their exact `id` and `sha256`, `mode` (`native-login` or `api-key`), `accountId`, `command` (the absolute real path of the installed CLI), `home`, `path` (absolute executable search directories), and `models` (the reviewed model IDs). Native login uses the explicitly selected CLI home. API-key mode uses separate temporary homes and a protected key entered in JAI. JAI does not extract CLI tokens or choose an authentication mode automatically. No secret belongs in this file. Public listing of these adapters remains subject to provider distribution approval.

## Independent Core and themes

Use [Build a UI](core-api.md) for the local package build, SDK and private pipe examples, and [Make a theme](themes.md) for theme authoring. Run `pnpm test:core-contract` for the focused Core transport checks. Build the four local tarballs from the root:

```sh
pnpm pack:core /absolute/path/jai-packages
pnpm --filter @tntfx/jai-theme pack --pack-destination /absolute/path/jai-packages
```

Independent hosts own their profile directories, native approvals, protected storage, launch and shutdown. Choose a new writable directory for each app. One host may own it at a time. Never start an independent app over an official JAI profile. Back up compatible profiles while the previous host is closed, preflight their schema and reconnect accounts when the app identity changes. No registry credentials or live provider credentials are needed for the examples. The native Tauri developer setup also requires Rust 1.100.1 and Xcode. See its example for the exact build commands.
