# Roadmap

## First developer release

- Portable JAI Core (`@tntfx/jai-core`, `@tntfx/jai-core-client`) and theme package (`@tntfx/jai-theme`), with independent Node, Python and Tauri UI examples.
- Apple silicon (arm64) macOS desktop with local workspace tools, attachments, chat history, Planner, schedules and connected accounts. Public download requires Developer ID signing and notarization.
- ChatGPT account sign-in or user-provided OpenRouter/OrcaRouter API keys, local tool permissions, and separate desktop consent for background plan usage.
- Versioned search and read capability contracts, scoped tool discovery, and standalone Memory retrieval with user-approved sources.
- In-development iOS and Android mobile source (`apps/mobile`) sharing Core, engine and state packages. Native app-store distribution is a separate release.

## Plugin architecture

The installed-plugin desktop builds on the portable Core and theme packages. It uses guided setup, separately installable plugins, a fresh profile and the versioned Core client interface. Local signed catalogs support development and verification. Previous local profiles remain available for compatible builds.

1. **Engine contracts.** Asynchronous provider, slot and tool interfaces, explicit host composition, and an engine that can open with no installed plugins. Models and Context are required for sending. Optional slots can be empty.
2. **Plugin store.** Signed plugin and pack formats, verified installation and updates, revocation, and recovery from interrupted installs.
3. **Plugin host.** Isolated plugin processes, scoped host services, lifecycle and permission management.
4. **Official plugins.** Package and test the supported model, context, memory, skill, tool, instruction and logging plugins. Use a fresh connection flow in the new profile.
5. **Marketplace.** A catalog of available plugins and packs, with publisher, compatibility and trust information.
6. **Desktop setup.** First-run plugin selection and setup, installed-plugin settings, and an empty installation before the user selects plugins.
7. **Release.** Verify signed artifacts, security and recovery, provider requirements, licensing, independent Core clients and the Marketplace before public distribution.

## Other planned work

- Enable automatic system wake for schedules after signed macOS helper registration and wake scheduling are verified.
- Expand verified operating systems, architectures, and accessibility coverage beyond Apple silicon macOS.
- Improve Help, troubleshooting and recovery documentation based on clean installations and contributor feedback.
- Verify mobile distribution on physical devices, including native account configuration and app-store releases.

The roadmap changes as tests, contributor feedback and provider requirements evolve. Release dates and additional supported platforms will be announced when verified.
