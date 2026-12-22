# Architecture

`apps/desktop` hosts the Electron application and React renderer. `packages/engine` coordinates chats, routes, tools and persisted state. `packages/providers` connects model services in the compatibility composition. `packages/plugins` contains slot and tool implementations used by the compatibility hosts and downloadable adapters. `plugins/jai` builds separately installable packages. `packages/plugin-store` verifies and manages installation state, and `packages/plugin-host` runs installed packages with scoped host RPCs. `packages/core-host` is the neutral host composition. `packages/plugin-api` contains the contracts shared with those implementations. `packages/chat-state` shares chat state between interfaces. `packages/accounts` handles connected account operations.

`apps/mobile` contains an in-development phone host. Its Worker bridge uses shared engine and state packages with platform-specific adapters. The mobile source continues to use its supported composition. Desktop Marketplace installation is host-specific.

Tool capability discovery exposes versioned search and read contracts through the execution context. Grants scope the caller, provider and permitted resources. The tests in `packages/engine/test/tool-discovery.test.mjs` exercise the contract, including grant revocation. The installed Memory feature uses opted-in search and read sources, including Web. The grants belong to the selected Memory lineage and source and can be withdrawn.

## Compose an engine

The engine imports the slot contracts from `@jai/plugin-api`. A host supplies model transport, Context, Router, Memory, Skills, Logger, Instructions and its tool registry. The preview's [engine defaults](../../../packages/core/src/engine-defaults.ts) assemble those choices. Mac and phone tool composition live in `packages/core/src/mac-tools.ts` and `packages/core/src/phone-tools.ts`.

A raw `ChatEngine` can open a database with empty slots. Sending requires an installed Models provider and a Context slot. Optional slots have empty implementations. With no Router, Automatic uses a single eligible model, and asks for a model choice when more than one is eligible. Existing background consent and billing restrictions apply. The [empty-engine tests](../../../packages/engine/test/empty-engine.test.mjs) demonstrate this without a live provider.

## Trace a conversation

1. The desktop renderer uses `packages/chat-state/src/store.ts` to send a message through the desktop bridge. `apps/desktop/src/main.ts` guards main-process IPC against the renderer's top-level document before dispatching to the engine.
2. `ChatEngine.send` and `runTurn` in `packages/engine/src/index.ts` admit and persist a turn, snapshot tool bindings and determine eligible model routes. `packages/plugins/router` contains the route selection rules. The engine calls the transport contract from `packages/plugin-api/src/contracts.ts`.
3. The neutral engine transport resolves the selected installed adapter and the plugin host validates its route and account claims. The compatibility host uses `packages/providers/src/index.ts`. `packages/engine/src/tools/run.ts` dispatches tool requests through the selected registry binding. The desktop injects an approval function into the Bash plugin, which obtains approval before it starts a command.
4. The engine's SQLite database owns chats, messages, schedules and tool results. The desktop coalesces streamed text for the renderer. Account tokens use protected platform storage. Each host owns its lifecycle and closes its engine and managed tools.

## Tool development

Every built-in tool family has a contract in `@jai/plugin-api` and a selected implementation. The Bash plugin at `packages/plugins/bash/src/plugin.ts` shows how a host passes its capabilities into a plugin factory. For a deterministic example of a tool consuming another tool's search capability, run from the repository root:

```sh
node --test packages/engine/test/tool-discovery.test.mjs
```

The [discovery consumer fixture](../../../packages/engine/test/fixtures/discovery-consumer.ts) registers search and read providers, attaches versioned capability implementations, and establishes grants scoped to the consumer and selected resource. It demonstrates the development contract, including denied and revoked grants, without accessing any real service.

## Independent Core and presentation

`@tntfx/jai-core` exposes the portable compatibility composition, while `@jai/core-host` provides neutral host bindings. The desktop installed host supplies verified packages and native capabilities. `@tntfx/jai-core-client` defines portable conversation DTOs, a versioned private stdio protocol and a framework-neutral client. `@tntfx/jai-theme` handles validated semantic color packages independently of Core. The official desktop IPC and phone Worker negotiate an instance, session and capability list, then consume one sequenced domain event stream. On a gap or restart the host captures summaries, active and loaded chats, layout and previews with a connection cursor. The UI discards covered events and applies newer ones. Device-specific presentation, native media, browser, terminal and permissions use native host adapters. An independent app runs Core over private inherited pipes or uses its trusted Node API. The host owns the profile lock, schema preflight, protected store, user approvals and process lifecycle. The UI can request only advertised operations and must refresh state after an uncertain result. The [Core API](core-api.md) and [theme author guide](themes.md) describe independent apps and local artifacts.
