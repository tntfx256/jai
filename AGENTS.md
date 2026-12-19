# Working on JAI

JAI is a macOS Electron application in a pnpm workspace. `apps/desktop` contains the host and renderer, `packages/engine` coordinates chats and tools, `packages/providers` connects model services, and `packages/plugins` holds built-in implementations. `apps/mobile` is under development. See [architecture](docs/public/architecture.md) and [development](docs/public/development.md).

Keep changes focused and preserve existing user data. Use synthetic accounts and temporary profiles in tests. Never send messages or use real provider credentials in automated tests. Do not modify a database used by a running JAI instance.

Use the shared `@jai/ui` controls and follow the existing UI and accessibility conventions. Preserve mounted chat and panel state when changing the interface. Keep desktop styling in its existing feature files. `packages/phone-ui` is consumed only by the mobile interface.

Run `pnpm check`, `pnpm lint` and `pnpm format:check`. Run `pnpm build` for desktop UI changes. Run `pnpm build:design` and `pnpm test:design` for design changes. Do not format desktop test fixtures with oxfmt. Read [CONTRIBUTING.md](CONTRIBUTING.md) before submitting a change.
