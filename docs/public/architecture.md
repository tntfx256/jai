# Architecture

`apps/desktop` hosts the Electron application and React renderer. `packages/engine` coordinates chats, routes, tools and persisted state. `packages/providers` connects model services. `packages/plugins` contains built-in implementations and `packages/plugin-api` contains contracts shared with those implementations. `packages/chat-state` shares chat state between interfaces. `packages/accounts` handles connected account operations.

`apps/mobile` contains an in-development phone host. Its Worker bridge uses shared engine and state packages with platform-specific adapters. External plugin installation and marketplace functionality are planned.

Tool capability discovery exposes versioned search and read contracts through the execution context in the fixture host. Live provider adapters and user settings for discovery remain future work. The tests in `packages/engine/test/tool-discovery.test.mjs` exercise the current contract.

## Trace a conversation

1. The desktop renderer uses `packages/chat-state/src/store.ts` to send a message through the desktop bridge. `apps/desktop/src/main.ts` guards main-process IPC against the renderer's top-level document before dispatching to the engine.
2. `ChatEngine.send` and `runTurn` in `packages/engine/src/index.ts` admit and persist a turn, snapshot tool bindings and determine eligible model routes. `packages/plugins/router` contains the route selection rules. The engine calls the transport contract from `packages/plugin-api/src/contracts.ts`.
3. `packages/providers/src/index.ts` resolves the selected adapter, streams results, and classifies provider-specific failures. `packages/engine/src/tools/run.ts` dispatches tool requests through the selected registry binding. The desktop injects an approval function into the Bash plugin, which obtains approval before it starts a command.
4. The engine's SQLite database owns chats, messages, schedules and tool results. The desktop coalesces streamed text for the renderer. Account tokens use protected platform storage. Each host owns its lifecycle and closes its engine and managed tools.

## Tool development

Every built-in tool family has a contract in `@jai/plugin-api` and a selected implementation. The Bash plugin at `packages/plugins/bash/src/plugin.ts` shows how a host passes its capabilities into a plugin factory. For a deterministic example of a tool consuming another tool's search capability, run from the repository root:

```sh
node --test packages/engine/test/tool-discovery.test.mjs
```

The [discovery consumer fixture](../../packages/engine/test/fixtures/discovery-consumer.ts) registers search and read providers, attaches versioned capability implementations, and establishes grants scoped to the consumer and selected resource. It demonstrates the development contract, including denied and revoked grants, without accessing any real service.

## Independent Core and presentation

`@tntfx/jai-core` owns engine defaults, shared chat handlers and account/provider composition while the official desktop and mobile hosts inject native capabilities. `@tntfx/jai-core-client` defines portable conversation DTOs, a versioned private stdio protocol and a framework-neutral client. `@tntfx/jai-theme` handles validated semantic color packages independently of Core. The official desktop IPC and phone Worker negotiate an instance, session and capability list, then consume one sequenced domain event stream. On a gap or restart the host captures summaries, active and loaded chats, layout and previews with a connection cursor. The UI discards covered events and applies newer ones. Device-specific presentation, native media, browser, terminal and permissions use native host adapters. An independent app runs Core over private inherited pipes or uses its trusted Node API. The host owns the profile lock, schema preflight, protected store, user approvals and process lifecycle. The UI can request only advertised operations and must refresh state after an uncertain result. The [Core API](core-api.md) and [theme author guide](themes.md) describe independent apps and local artifacts.
