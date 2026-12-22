# Working on JAI

JAI is a local-first AI workspace built around a portable Core (`@tntfx/jai-core`, `@tntfx/jai-core-client`) and theme package (`@tntfx/jai-theme`) in a pnpm workspace. `apps/desktop` hosts the official macOS Electron app and React renderer, `apps/mobile` holds the in-development iOS and Android Capacitor app, `packages/engine` coordinates chats and tools, `packages/providers` connects model services, `packages/plugins` holds built-in tool and slot implementations, `packages/chat-state` shares client state, and `packages/accounts` handles connected account services. See [architecture](docs/public/developers/architecture.md), [Core API](docs/public/developers/core-api.md), and [development](docs/public/developers/development.md).

Keep changes focused and preserve existing user data. Use synthetic accounts and temporary profiles in tests. Never send messages or use real provider credentials in automated tests. Do not modify a database used by a running JAI instance.

Use the shared `@jai/ui` controls and follow the existing UI and accessibility conventions. Preserve mounted chat and panel state when changing the desktop interface, and keep desktop styling in its existing feature files. `packages/phone-ui` is consumed only by the mobile interface.

A change to behavior, a UI label, a command or a plugin contract updates the matching page in [docs/public](docs/public/README.md) in the same pull request: `users/` for how JAI is used, `developers/` for how it works and is extended.

Run `pnpm check`, `pnpm lint` and `pnpm format:check`. Run `pnpm build` for desktop UI changes. Run `pnpm build:design` and `pnpm test:design` for design changes. Read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting a change.

A merge to `main` that changes the website (`apps/web`, `packages/plugin-api`, `packages/plugin-store`, `packages/ui/src/tokens.css`, `.nvmrc` or `pnpm-lock.yaml`) deploys https://jai.tntfx.io through Cloudflare Pages. Ask the owner before merging it.
