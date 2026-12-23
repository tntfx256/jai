# JAI

JAI is a local-first AI workspace built around a portable Core (`@tntfx/jai-core`, `@tntfx/jai-core-client`) and theme package (`@tntfx/jai-theme`). The first developer release targets Apple silicon macOS, with independent UI examples (Node, Python, Tauri) and in-development iOS and Android mobile source (`apps/mobile`). Model requests and connected account data are sent only to the services you configure. See [privacy](PRIVACY.md) and [security](SECURITY.md).

## Build from source

Install Node.js 26.15.1, pnpm 12.10.1 and Xcode command-line tools on macOS. From the repository root run:

```sh
pnpm install --frozen-lockfile
pnpm start
```

The first Electron download needs network access. `pnpm start` opens the compatibility development host. To exercise the clean-profile installed-plugin host, follow the [Marketplace configuration](docs/public/developers/development.md#plugin-packages) guide. In the installed app, connect a provider from Marketplace, install Context, and choose optional plugins or packs. Connect an eligible ChatGPT account or add your own OpenRouter or OrcaRouter API key. API-key requests can incur charges with the selected provider. On desktop, ChatGPT background work requires a separate session-specific grant in the Providers menu. External email runs cannot use ChatGPT, and automatic fallback to a billed API key is disabled for background work.

Google and Microsoft account integrations require an app registration and OAuth configuration you own. See [local account setup](docs/public/developers/development.md#local-account-setup). Claude and Antigravity adapters have a local developer configuration path. Public distribution is pending provider-specific compliance review. See [provider availability](docs/public/users/providers.md) for details.

Schedules run while the computer is awake. Automatic system wake is planned for a future release.

JAI stores chats locally. Agents can use tools with your operating-system permissions, including shell access. Enable the Bash tool explicitly before use and approve each command. Opening an interactive Terminal also requires native consent for its chat and working folder. Use only providers and integrations you trust. The development desktop and independent Core examples have been exercised on Apple silicon (arm64) macOS. Native on-device dictation requires macOS 26 or newer. Support for additional desktop platforms and mobile app-store releases is planned.

## Project

- [Documentation](docs/public/README.md): for users and for developers
- [Architecture](docs/public/developers/architecture.md)
- [Build a UI](docs/public/developers/core-api.md)
- [Make a theme](docs/public/developers/themes.md)
- [Plugin packages](docs/public/developers/plugins.md): JAI is pluggable in five slots for other authors (Context, Memory, Router, Skills and Logger)
- [Development](docs/public/developers/development.md)
- [Roadmap](ROADMAP.md)
- [Contributing](CONTRIBUTING.md)
- [Support](SUPPORT.md)
- [Security](SECURITY.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [License](LICENSE), [copyright notice](NOTICE) and [third-party notices](THIRD_PARTY_NOTICES.md)

JAI’s concept, architecture, design and ecosystem are by Nick Babaei. Its original implementation code was generated with AI under his direction. Nick maintains the project and is accountable for its review and releases. See [NOTICE](NOTICE) for attribution.

JAI was developed privately before its first public release. Marketplace and the installed-plugin desktop can be exercised with a locally signed catalog. Memory can use individually approved search and read sources. The public Marketplace, signed download and mobile store distribution follow separate release verification.
