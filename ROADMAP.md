# Roadmap

## Developer preview

- Portable JAI Core (`@tntfx/jai-core`, `@tntfx/jai-core-client`) and theme package (`@tntfx/jai-theme`), with independent Node, Python and Tauri UI examples.
- Signed and notarized Apple silicon (arm64) macOS desktop preview with local workspace tools, attachments, chat history, Planner, schedules and connected accounts.
- ChatGPT account sign-in or user-provided OpenRouter/OrcaRouter API keys, local tool permissions, and separate desktop consent for background plan usage.
- Versioned search and read capability contracts with fixture tests. Live cross-tool discovery and settings are still in development.
- In-development iOS and Android mobile source (`apps/mobile`) sharing Core, engine and state packages. Native app-store distribution is a separate release.

## Next

- Enable automatic system wake for schedules after signed macOS helper registration and wake scheduling are verified.
- Expand and verify supported operating systems, architectures, and accessibility matrices beyond Apple silicon macOS.
- Complete provider compliance reviews and account connection requirements before enabling additional model providers.
- Extend the tool discovery fixture into user-managed scoped grants and verified live search/read adapters under a clear trust policy.
- Improve Help, troubleshooting and recovery documentation based on clean installations and contributor feedback.
- Continue simplifying engine turn admission, lifecycle boundaries, browser/tool ownership, and shared provider-round logic while keeping tests at host and engine entry points.

## Later

- Standalone Memory with user-approved sources and capability discovery.
- Plugin marketplace with a separate review of installation, trust and update permissions.
- Mobile distribution with verified physical-device testing, native account configuration and app-store releases.

The roadmap changes as tests, contributor feedback and provider requirements evolve. Release dates and additional supported platforms will be announced when verified.
