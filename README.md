# JAI

JAI is a local-first AI workspace built around a portable Core (`@tntfx/jai-core`, `@tntfx/jai-core-client`) and theme package (`@tntfx/jai-theme`). This initial developer preview ships an official Apple silicon macOS desktop app alongside independent UI examples (Node, Python, Tauri) and in-development iOS and Android mobile source (`apps/mobile`). Model requests and connected account data are sent only to the services you configure. See [privacy](PRIVACY.md) and [security](SECURITY.md).

## Build from source

Install Node.js 26.15.1, pnpm 12.8.1 and Xcode command-line tools on macOS. From the repository root run:

```sh
pnpm install --frozen-lockfile
pnpm start
```

The first Electron download needs network access. To start a live conversation, connect ChatGPT or add your own OpenRouter or OrcaRouter API key in Settings → Providers. API-key requests can incur charges with the selected provider. On desktop, ChatGPT background work requires a separate session-specific grant in the Providers menu. External email runs cannot use ChatGPT, and automatic fallback to a billed API key is disabled for background work.

Google and Microsoft account integrations require an app registration and OAuth configuration you own. See [local account setup](docs/public/development.md#local-account-setup). Claude and Antigravity model routes are disabled in this preview pending provider-specific compliance review. See [provider availability](docs/public/providers.md) for details.

Schedules run while the computer is awake. Automatic system wake is planned for a future release.

JAI stores chats locally. Agents can use tools with your operating-system permissions, including shell access. Enable the Bash tool explicitly before use and approve each command. Opening an interactive Terminal also requires native consent for its chat and working folder. Use only providers and integrations you trust. The official desktop preview and independent Core examples have been verified on Apple silicon (arm64) macOS; native on-device dictation requires macOS 26 or newer. Support for additional desktop platforms and mobile app-store releases is planned.

## Project

- [Architecture](docs/public/architecture.md)
- [Build a UI](docs/public/core-api.md)
- [Make a theme](docs/public/themes.md)
- [Plugin packages](docs/public/plugins.md)
- [Development](docs/public/development.md)
- [Roadmap](ROADMAP.md)
- [Contributing](CONTRIBUTING.md)
- [Support](SUPPORT.md)
- [Security](SECURITY.md)
- [Code of conduct](CODE_OF_CONDUCT.md)
- [License](LICENSE), [copyright notice](NOTICE) and [third-party notices](THIRD_PARTY_NOTICES.md)

JAI’s concept, architecture, design and ecosystem are by Nick Babaei. Its original implementation code was generated with AI under his direction. Nick maintains the project and is accountable for its review and releases. See [NOTICE](NOTICE) for attribution.

JAI was developed privately before this initial public source snapshot. Future changes are tracked in this repository. Mobile store distribution, an external plugin marketplace, and standalone Memory are in development. The installed-plugin architecture has local package and isolated process fixtures, including separately granted Web search and read capabilities.
