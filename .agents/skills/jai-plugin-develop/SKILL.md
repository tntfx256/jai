---
name: jai-plugin-develop
description: "Build or change a JAI plugin: manifest, entry, permissions, packing and local install. Use when asked to write, scaffold, debug or update a JAI plugin."
metadata:
  version: "1.0.0"
---

# Develop a JAI plugin

Read [Write a plugin](../../../docs/public/developers/write-a-plugin.md) and [Plugin packages](../../../docs/public/developers/plugins.md) first. The wire files under `packages/plugin-api/src/` are the contract; trust them over the docs.

1. Settle which existing kind and choice tag the plugin implements. A plugin can't add a new kind, and JAI refuses a third-party plugin that declares a tool: say so if that is what was asked.
2. Start from the tutorial's plain `.mjs`; read the closest official plugin in `plugins/jai/` as an example. Keep the manifest's declarations to what the code uses.
3. Keep the entry one ESM file that imports only `node:` modules; bundle anything else into it. Do not copy an official plugin as a base: its TypeScript imports files outside its folder, and the `plugins/jai/build-*.mjs` scripts build only the official ones.
4. Test each method with the real wire validators, using synthetic data.
5. Pack it with `node scripts/plugin-pack.mjs plugin <folder> <new-out-folder> 1.0.0`, using absolute paths.
6. Install it in a new, throwaway profile as the tutorial shows. Never use a real JAI profile.

Report what you ran and what you did not try.
