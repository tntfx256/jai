# Working on JAI

JAI is a local-first AI workspace built around a portable Core (`@tntfx/jai-core`, `@tntfx/jai-core-client`) and theme package (`@tntfx/jai-theme`) in a pnpm workspace. `apps/desktop` hosts the official macOS Electron app and React renderer, `apps/mobile` holds the in-development iOS and Android Capacitor app, `packages/engine` coordinates chats and tools, `packages/providers` connects model services, `packages/plugins` holds built-in tool and slot implementations, `packages/chat-state` shares client state, and `packages/accounts` handles connected account services. See [architecture](docs/public/architecture.md), [Core API](docs/public/core-api.md), and [development](docs/public/development.md).

Keep changes focused and preserve existing user data. Use synthetic accounts and temporary profiles in tests. Never send messages or use real provider credentials in automated tests. Do not modify a database used by a running JAI instance.

Use the shared `@jai/ui` controls and follow the existing UI and accessibility conventions. Preserve mounted chat and panel state when changing the desktop interface, and keep desktop styling in its existing feature files. `packages/phone-ui` is consumed only by the mobile interface.

Run `pnpm check`, `pnpm lint` and `pnpm format:check`. Run `pnpm build` for desktop UI changes. Run `pnpm build:design` and `pnpm test:design` for design changes. Read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting a change.
