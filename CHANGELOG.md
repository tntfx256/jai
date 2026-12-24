# Changelog

## 0.1.0-preview.1 — unreleased

- Portable JAI Core (`@tntfx/jai-core`, `@tntfx/jai-core-client`) and theme package (`@tntfx/jai-theme`), plus independent Node, Python and Tauri UI examples.
- Clean-profile Apple silicon (arm64) macOS desktop app with Marketplace setup, signed plugin and pack installation, lifecycle recovery, local workspace tools, attachments, Planner, schedules, themes and connected accounts. Public signing and notarization are pending.
- Persian, Arabic and Hebrew messages and titles read from the right; full titles show on hover. Entering a key with Return works, and a refused key says why. Plugin names match before and after install, and focus stays on the page after an install. Fixes a "Connection interrupted" message that stayed in the sidebar after launch.
- Before a new version changes how chats are stored, JAI backs up the chat database. If JAI cannot start, a box now says why.
- Packages signed with JAI's own key are labelled "By JAI" in the Marketplace and on the website.
- The packaged app can no longer be run as plain Node or opened for debugging, and it reports its real release version.
- The official app checks once a day for a newer release and says so in the Help menu. It downloads nothing, and you can turn it off.
- An install, update and removal guide.
- Sending a message no longer prompts for permission to reach its model, a refused permission is explained in words, and a new chat with one subscription provider starts on a model.
- A new JAI starts empty, with one guide that shows its parts: Model, Context, Tools, Memory and Skills. Schedules and the Tools and Providers menus appear only when there is something in them.
- Only plugins signed by JAI can use a name that starts with `jai/`, and one plugin is one part.
- The install page and **Manage** say in one sentence what JAI gives to each kind of plugin.
- **Manage** shows a developer log for local plugins: what the plugin printed, with its own errors. It is kept in memory only.
- Every kind of plugin can have settings and keys. **Manage** shows them as a form, and JAI says when one is still needed. JAI encrypts the keys, and another plugin asking JAI for the same name gets nothing. A plugin can also have a sign-in with several accounts: JAI asks first, opens the browser and deletes an account's keys when you sign out. The plugin API is now 1.1.0.
- Updates Electron to 45.8.2, which fixes a critical bug where malformed JSON could crash the app or run code (CVE-2026-143945).
- Session-specific Bash approval and revocation, native consent for interactive Terminal sessions, encrypted desktop ChatGPT account storage, trusted main-window IPC, and separate background-plan consent.
- In-development iOS and Android mobile source (`apps/mobile`) sharing Core, engine and state packages.
- Search and read capability discovery, user-approved Memory sources, public developer and contributor documentation, deterministic source checks and release packaging tooling.
- Claude and Antigravity local developer adapters require explicit review of the exact plugin, native CLI and selected billing mode. Public catalog listings remain pending provider compliance review. Automatic system wake and mobile app-store distribution remain future work. Automatic background API-key billing is disabled.
