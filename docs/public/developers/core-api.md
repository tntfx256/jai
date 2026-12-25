# Build your own JAI UI

JAI Core is the local conversation engine and provider/tool composition. The official Electron and phone hosts use the shared Core engine, account services and chat handlers. An independent app uses the same chat methods with its own trusted launcher and profile. The UI and theme packages are independent of the engine.

## Start here

Install Node 26.15.1 and pnpm 12.10.1 on a supported Mac. The developer examples use local packed artifacts and a scripted model. From a clean JAI checkout:

```sh
pnpm install --frozen-lockfile
pnpm pack:core /absolute/path/core-packages
pnpm --filter @tntfx/jai-theme pack --pack-destination /absolute/path/core-packages
```

See [the Node example](../../../examples/hello-core/README.md), [Tauri example](../../../examples/alternate-ui-tauri/README.md) and [Python example](../../../examples/core-wire.py). The local install instructions override the unpublished `@tntfx/jai-core-client` dependency to the exact local tarball so pnpm does not attempt a registry lookup. The fixture package is separate from production Core. Published package names and standalone distribution have separate release approval and verification.

`@tntfx/jai-core` exports `createCore({profile, keyStore?})` for trusted Node applications. It returns the same typed `CoreClient` methods as `@tntfx/jai-core-client`. `@tntfx/jai-core-client/node` provides `stdioTransport(child)` for a launcher-owned process. `@tntfx/jai-core-client/protocol` exports the version, request types and method inventory. All return promises. `onChange(listener)` and `onDisconnect(listener)` return unsubscribe functions. `close()` releases the connection. A Node launcher closes its transport to end stdin and supervise the Core process. The launcher's host capabilities and permissions are distinct from the untrusted renderer.

The executable `jai-core --profile /absolute/path/your-profile` uses an independent local SQLite profile and protected macOS Keychain storage. `jai-core-fixture` accepts the same arguments and uses only fake providers. Do not point either executable at an official JAI profile. Use an independent directory. A second Core process cannot acquire the profile's lock. If upgrading from older app data, close the old application, retain a backup and use an explicit compatible import. Provider credentials remain bound to the application identity. Reconnect under the independent app. No passwords or tokens are returned by the API.

## Tested development setup

The independent Node SDK, Python pipe client and native Tauri example were exercised on Apple silicon macOS 27.3 with Node 26.15.1 and pnpm 12.8.1. The native Tauri build used Rust 1.100.1. Other desktop architectures and operating systems have not been verified. The production independent runtime accepts OpenRouter and OrcaRouter API keys through its protected store. The independent fixture uses a scripted provider. The official mobile debug fixture was exercised on iOS 27.2 Simulator and Android 17 (API 37) arm64 emulator. Physical-device and signed distribution verification are separate release steps.

## Distribution prototype

The supported developer setup uses installed Node 26.15.1 and packed Core artifacts. A macOS arm64 prototype using the official pinned Node archive measured the following byte counts (gzip at level 6 for SEA):

| Artifact | Compressed bytes | Uncompressed bytes |
| --- | ---: | ---: |
| Full Node distribution | 58,495,756 | 222,005,285 |
| Node binary | Included above | 147,683,328 |
| Production Core SEA executable | 44,400,448 | 147,459,632 |
| Compiled Core entry (bundled) | — | 1,449,039 |
| Native Keychain helper | — | 96,480 |

The prototype bundled Core into Node's ESM single executable application (SEA), ad hoc signed the executable and relocated it. A relocated fixture streamed a conversation and loaded it after restart. The relocated production executable opened an independent SQLite profile and invoked the adjacent native Keychain helper for removal. Warm hello latency was 49–64 ms for SEA and 52–56 ms for the installed Node launcher. A first launch measured 1.50 s and 0.18 s respectively. These are single-machine measurements, including process startup and profile initialization. The SEA still needs the separate platform helpers, license notices (including Node's LICENSE), and full distribution signing and validation. Provider authentication and a signed distributable SEA remain unverified. Developers and the Tauri example use installed Node. No standalone binary is published.

## Send and stop

`send(chatId, text, preferred?, options?)` preserves the application's current semantics. A queued message resolves with the chat plus `queued: true`. An immediately running turn streams change events before the promise settles, which can take minutes. Subscribe before sending. A chat whose saved route is `pick-again`, because its model plugin was replaced, refuses every turn, whatever `preferred` says: save a new pick with `setPreferredRoute` first. `stopReply(chatId, replyId)` returns true when it requests an abort of the exact active reply. Observe terminal status through events or `getChat`. A stop does not cancel another queued reply. A transport failure during mutation returns `OUTCOME_UNKNOWN`. Read the current chat or related entity after reconnect. Only a new explicit user action initiates another send. Never replay a mutation automatically.

## Wire protocol

The launcher starts Core using private inherited pipes. Stdout is JSON-RPC 2.0, one UTF-8 JSON object plus LF per frame. Stderr is diagnostics. Send `{ "jsonrpc": "2.0", "id": 1, "method": "core.hello", "params": [{ "major": 1, "minor": 0 }] }` first. The response contains the negotiated `version`, `instanceId` and supported method names in `capabilities`. Unsupported major or minor versions and malformed version objects are refused before opening the profile. The current supported version is 1.0. Unknown/unsupported methods are explicit errors. Other requests use positional arrays, for example `{"jsonrpc":"2.0","id":2,"method":"createChat","params":[]}`. `core.change` notifications contain `{instanceId,sequence,event}`. A chat change includes `chatId`, domain `type`, and for deltas `messageId`, `delta` and a UTF-16 `offset`. Sequence is per connection. A gap or new instance requires a fresh subscription and authoritative read. There is no automatic mutation retry or replay log.

Frames are limited to 8 MiB, 64 concurrent requests, with up to 56 active sends so stop/status and decision requests have capacity. A send has no short request timeout. A locally oversized request returns `PAYLOAD_TOO_LARGE` before it is sent. Reduce the input and make a new explicit request. Text attachments are limited to 512 KiB in the independent binding. Other types and native desktop tools are advertised as unsupported there. Official hosts retain their native attachment paths.

Large chat results use `{paged:true,chatId,queued?}`. Query `core.getChatPage` with `[chatId,null]` then `[chatId,next]`. Each page is bounded to 1 MiB and at most 100 records. The cursor is `{revision,index,offset,headerOffset,metadataOffset}`. Concatenate `headerFragment` values and parse as the JSON chat header without messages. For each message, concatenate and parse its `metadataFragment` values as JSON without content, then assemble `entries` with `messageId`, UTF-16 `offset`, `text`, and `done`. The metadata fragments precede the text entries for that message. `next` is null at the end. The revision fences structural changes. Appends to existing streaming text preserve the fence. If the revision changes, restart the affected read. Large summary lists, previews and layout results use `{pagedValue:true,method}`. Read `core.getValuePage` with `[method,null]` then `[method,next]`, concatenating `fragment` strings and parsing JSON when `next` is null. The cursor is `{revision,offset}`. A large mutation result can direct the reader to the authoritative `layout` without reissuing the mutation.

Large snapshots arrive as sequenced invalidations that retain the original event type. An oversized chat event includes `transition` with `draftCleared` (boolean), `chatStatus`, `reply` (`{id,status}` or null), `decisionId` (string or null) and `queuedCount`. These bounded fields record the authoritative state at that transition. The SDK emits each original event immediately in stream order, including started, queued and completed, then separately emits a `snapshot` event with the complete refreshed chat or layout. Global oversized state identifies the affected type for a fresh read. Raw wire clients apply the transition and request the affected pages. The client assembles pages, reconciles UTF-16 offsets, and refreshes affected chats or lists. Independent wire clients must handle invalidations and refresh the relevant state, including draft clearing and terminal/decision status. Gap detection rejects in-flight calls with `OUTCOME_UNKNOWN` and requires an authoritative resnapshot before another mutation. The official Electron IPC and phone Worker use native structured clone with a negotiated instance/session, one ordered domain stream and a synchronous snapshot cursor. Their private event buffer is bounded to 8 MiB or 1,024 events, after which clients attach a new session and refresh. Device-specific presentation channels stay in the native host.

Errors include `CAPABILITY_UNAVAILABLE`, `PROFILE_IN_USE`, `VERSION_UNSUPPORTED`, `INVALID_ARGUMENT`, `PERMISSION_DENIED`, `PAYLOAD_TOO_LARGE`, `BUSY`, `RESYNC_REQUIRED` and `OUTCOME_UNKNOWN`. Display messages directly and reread authoritative state after connection loss. The host owns grants, native tools, protected storage, identity and lifecycle. Never expose unrestricted process launch, raw stdin, filesystem access, provider tokens or the host's grant interface to an untrusted WebView. No TCP listener is required.

The Core wire version is independent of the app and plugin API. The initial developer preview supports major 1/minor 0. Additive compatible changes use a minor bump. Breaking changes require a new major and migration notes.

## Interface inventory

Each row accounts for a callable leaf of the desktop preload or phone bridge, or a corresponding event. These are existing host operations and their disposition. Only the methods listed in `CoreMethods` and the Core change stream are public Core API operations.

- **D** = official desktop (`window.jai`), **P** = official phone (`PhoneBridge`), **I** = independent Core. **Core** owns portable domain operations, **Host** owns platform/service capability adapters, and **Private** marks official host UI hooks or domain adapters outside the preview API. `I` means the independent runtime implements the operation, subject to its advertised method list and any stated restrictions. A name without `I` is unavailable through the independent Core preview.
- The capability column identifies the required service and, for independent Core method rows, the negotiated capability name is the operation in the first column. The Core change stream is part of the connection itself. The other capability labels describe host dependencies, not wire names: profile = engine/profile storage. Routes = configured provider transport. Key store = protected provider credentials. Accounts = host OAuth and account store. Planner = account/calendar/task service. Files = Electron local filesystem and chat workspace or explicit file grant. Browser = Electron isolated browser views. Terminal = host PTY. Native = macOS/Electron UI or OS service. Schedules = desktop scheduler. Settings = host settings and plugins. The phone excludes the desktop inspector, native desktop services, scheduler and plugin diagnostics. Its Planner is read/undo only. The independent runtime exposes portable engine and provider operations, without an official desktop/phone UI, native browser, PTY, account OAuth, Planner or schedules.
- Inputs are in argument order, with `?` for optional and `null` explicitly nullable. IDs, paths, names, routes, text and keys are strings. Indexes/counts are numbers and flags booleans. Named DTOs are the existing source types. Results are promises unless marked sync or one-way. An event row takes a callback and returns an unsubscribe function (the event payload is shown). The phone relay has its own `onChange` callback separate from `PhoneBridge`. `void` means no result value. JSON-RPC represents it as null. `reject` indicates an ordinary host error/rejected promise. The host does not supply a stable machine-readable code for these existing failures. Structured result codes are shown where the host defines them. All official calls retain sender/relay checks and may reject on storage, provider, I/O or transport failure. Native event loss requires refreshing the relevant read. For independent operations see the wire errors above.

Sources: [desktop preload](../../../apps/desktop/src/preload.cts), [desktop renderer bridge](../../../apps/desktop/renderer/src/mac/JaiApp.tsx) and its imported API types, [desktop handlers](../../../apps/desktop/src/main.ts) and their imported IPC modules, [phone bridge](../../../apps/mobile/src/host/bridge.ts), [phone host](../../../apps/mobile/src/host/host.ts), [Core host binding](../../../packages/core/src/host.ts), [public types](../../../packages/core-client/src/protocol.ts) and [independent runtime](../../../packages/core/src/runtime.ts). The engine implements the domain actions in [ChatEngine](../../../packages/engine/src/index.ts).

| Operation | Host / owner | Inputs → result/event | Capability | Behavior / failure |
| --- | --- | --- | --- | --- |
| `listChats` | D / Private | () → Chat[] | profile | Full transcript snapshots for legacy desktop callers. |
| `listChatSummaries` | D P I / Core | () → ChatSummary[] | profile | All sidebar summaries without transcripts. |
| `chatPreviews` | P I / Core | () → {id, preview}[] | profile | Last words of chats for a list. Desktop sidebar does not show these. |
| `createChat` | D P I / Core | (title?, placement?: {folderId?, folderName?}) → Chat | profile | Creates a chat, optionally in a specified folder. Invalid placement/name rejects. |
| `getChat` | D P I / Core | (id) → Chat | profile | Authoritative snapshot including buffered deltas. Unknown chat rejects. |
| `renameChat` | D P I / Core | (id, name) → Chat | profile | Trims title, disables auto-title. Blank/over 200 characters, missing/read-only/deleting chat reject. |
| `deleteChat` | D P I / Core | (id) → void | profile | Final deletion, stops owned work and removes chat data. Unknown, agent or deleting chat rejects. |
| `scheduleChatDelete` | D P I / Core | (id) → {id, undoUntil} | profile | Hides chat, stops work, retains pending input for undo until deadline. Missing, agent, already deleting or shutdown rejects. |
| `undoChatDelete` | D P I / Core | (id) → Chat | profile | Restores pending deletion with its place and stopped work. Rejects once final deletion begins. |
| `moveChat` | D P I / Core | (id, folderId: string or null, before?) → ChatLayout | profile | Reorders/moves normal chat to folder or root. Unknown folder/chat, invalid insertion or deleting chat rejects. |
| `markChatUsed` | D P I / Core | (id) → ISO timestamp | profile | Advances last-used sort marker. Unknown/read-only chat rejects. |
| `saveDraft` | D P I / Core | (id, text) → void | profile | Saves unsent composer text and emits draft change. Missing/read-only chat rejects, except clearing an agent's draft. |
| `saveDraftRefs` | D P I / Core | (id, refs: Ref[]) → void | profile | Saves draft references. Invalid references or non-writable chat reject. I supports chat and message references only. |
| `listSkills` | D I / Core | (id) → {name, description}[] | profile | Lists skills discoverable by chat. I has no desktop skill discovery environment, P has no skill picker call. Malformed ID rejects. |
| `setPreferredRoute` | D P I / Core | (id, route) → void | profile | Persists preferred route for chat or agent. Engine may fall back based on available routes. Missing chat or blank/invalid route rejects. |
| `setPreferredEffort` | D P I / Core | (id, effort: string or null) → void | profile | Saves effort for chat or agent (null clears). Unknown chat or invalid effort rejects. |
| `toolActivity` | D P I / Core | (id) → ToolActivityEntry[] | profile | Per-chat tool activity without full call details. |
| `toolDetail` | D P I / Core | (id, callId) → ToolDetail or null | profile | Reads arguments/result for a chat's own call. Absent or foreign call returns null. |
| `layout` | D P I / Core | () → ChatLayout | profile | Reads folders and ordered chat IDs. |
| `createFolder` | D P I / Core | (name, parentId?, folder?: string or null [D]) → ChatLayout | profile. D folder picker | Creates folder and optional desktop working directory. Rejects invalid name/parent or ungranted folder. P has no workspace service (nonnull path rejects). I has no path argument. |
| `renameFolder` | D P I / Core | (id, name) → ChatLayout | profile | Changes folder name. Duplicate/invalid name or missing folder rejects. |
| `removeFolder` | D P I / Core | (id) → ChatLayout | profile | Moves contents one level up, retains folder's undo record in process. Missing folder rejects. |
| `restoreFolder` | D P I / Core | (id) → ChatLayout | profile | Restores removed folder and still-eligible contents. Missing undo record, parent or conflicting name rejects. |
| `moveFolder` | D P I / Core | (id, before?, parentId?: string or null) → ChatLayout | profile | Reorders/reparents. Invalid siblings, missing parent or cycles reject. |
| `send` | D P I / Core | (id, text, preferred?, options?: {attachmentIds?, now?, refs?}) → SendResult | profile, routes | Durably queues or runs immediately. Streams while pending. Rejects invalid/empty input, missing refs, media or route failure. I excludes native refs/tools. See Send and stop. |
| `stopReply` | D P I / Core | (id, replyId) → boolean | profile | Aborts exact active normal-chat reply. False for missing/stale/already-aborted/agent reply. Queued work survives. |
| `sendQueuedNow` | D P I / Core | (id, eventId) → Chat | profile | Marks one waiting message to enter the active turn at its next step or start a turn. Already-taken message, open question or attachments during a running turn reject. |
| `undoSendQueuedNow` | D P I / Core | (id, eventId) → Chat | profile | Clears send-now flag while still waiting. Rejects missing/already-taken message. |
| `editQueued` | D P I / Core | (id, eventId, text) → Chat | profile | Edits waiting text and keeps attachments/refs. Rejects non-waiting or empty payload. |
| `holdQueued` | D P I / Core | (id, eventId, held) → void | profile | Holds waiting message during edit, releases on false. Acquiring invalid/stale hold rejects. |
| `removeQueued` | D P I / Core | (id, eventId) → Chat | profile | Cancels waiting message, releases edit hold, caches undo. Missing/already-claimed message rejects. |
| `restoreQueued` | D P I / Core | (id, eventId) → Chat | profile | Restores unclaimed cancelled message and its applicable pause. Non-restorable message rejects. |
| `resumeQueue` | D P I / Core | (id) → Chat | profile | Clears pause and wakes oldest pending message. Open question must be answered first. |
| `answerDecision` | D P I / Core | (decisionId, option: index) → Chat or null | profile. Planner when applicable | Records answer to open decision, wakes chat. Stale, unknown, stopping/deleting or invalid option rejects. Official Planner Apply can await provider outcome. |
| `resumeInbox` | D / Private | (id) → turn result | profile | Wakes one pending agent-report batch even when automatic wakes exhausted. Running chat, no reports or no coordination inbox rejects. |
| `stopTurn` | D / Private | (id) → boolean | profile, browser | Browser strip Stop for chat or agent, including browser-use guard against late stop of another reply. False when nothing eligible is running. |
| `listAgents` | D / Private | (id) → ListedAgent[] | profile | Child agents with work states, activity and counts. Empty if none. |
| `stopAgent` | D / Private | (id) → {id, workState} or null | profile, owned tools | Stops run/jobs, retains agent, reports stopped to parent. Unknown, already stopping or cleanup failure rejects. |
| `archiveAgent` | D / Private | (id) → {id, archived: true} | profile | Hides ended agent from active list, keeps transcript. Unknown/deleting/working agent rejects. |
| `listJobs` | D / Private | (chatId) → JobInfo[] | profile, host background jobs | Lists owned jobs. Empty if none. |
| `jobOutput` | D / Private | (chatId, jobId) → JobOutput or null | profile, host background jobs | Reads owned job output. Null if unavailable. |
| `stopJob` | D / Private | (chatId, jobId) → boolean | host background jobs | Stops owned job. False if missing or cannot stop. |
| `archiveJob` | D / Private | (chatId, jobId) → boolean | host background jobs | Archives owned ended job. False when ineligible. |
| `onJobs` | D / Private | subscribe → chatId | host background jobs | Invalidation when a chat's jobs change. |
| `recoverCore` | D / Private | (chatIds, apply) → void | ordered Core session | Reads summaries, loaded/active chats, layout and previews at a connection cursor, applies the snapshot and drains newer events. Invalidated or lost sessions reject. |
| `onCoreRecovery` | D / Private | subscribe → void | ordered Core session | Signals a missing event or connection loss. Refresh authoritative state before further operations. |
| `onChange` | D I / Core | subscribe → ChatEvent / CoreChangeEvent | profile, change stream | Chat deltas and snapshots, layout, drafts, inbox and state changes. D includes host events/agents. I uses sequence/resync semantics above. P multiplexes changes below. |
| `PhoneChange` | P / Private | relay onChange(callback) → {kind: chat, event} or {kind: planner} or {kind: accounts, provider} | phone Worker relay | Multiplexes chat, Planner and accounts changes. The relay pushes ordered bridgeChange envelopes to the page. Callback registration returns unsubscribe outside PhoneBridge. Its recover and onRecovery hooks use the same snapshot cursor and gap behavior as desktop. |
| `onUndo` | D / Private | subscribe → void | native | Desktop menu/keyboard undo command. |
| `pickAttachments` | D / Host | (chatId) → {added: AttachmentSummary[], errors: string[]} | native picker, media | Opens multi-file picker and ingests selected files. Empty if cancelled, per-file errors for failed import. |
| `addAttachmentBytes` | D P / Host | (chatId, {filename, bytes: Uint8Array or ArrayBuffer, mimeTypeHint?}) → AttachmentSummary | host media ingest | Adds validated draft media. Rejects invalid payload/ID, empty/unsupported/oversize data or engine limits. P supports pictures/text, not PDFs. |
| `addTextAttachment` | I / Core | (id, filename, text) → AttachmentSummary | profile, text media | Independent text ingest up to 512 KiB, subject to existing attachment limits. Too large/invalid input rejects. |
| `removeAttachment` | D P I / Core | (chatId, attachmentId) → Chat | profile | Removes owned draft attachment. Foreign/missing/non-draft attachment is a no-op. Missing or non-writable chat rejects. |
| `previewAttachment` | D P / Host | (chatId, attachmentId, mode: thumb/full) → {summary, mimeType, bytes?, text?} | host media | Returns owned thumbnail/full bytes or text. Invalid ID/mode or missing/foreign attachment rejects. Thumbnail may fall back to full image. |
| `routes` | D P I / Core | () → Route[] | routes | Enumerates available model routes from host providers. |
| `routeCooldowns` | D P I / Core | () → RouteCooldown[] | routes | Reports active model/account cooldowns. |
| `providerStatus` | D P I / Core | () → {id, status, detail?}[] | routes, key store | Redacted connection status, refreshes official routes. I reports its supported keyed providers, fixture reports fake. |
| `saveProviderKey` | D P I / Core | (provider, key) → void | routes, key store | Validates and stores key write-only. Unknown provider, invalid key or provider validation rejects. Official hosts trim input. I accepts printable ASCII 1–1024 chars. |
| `removeProviderKey` | D P I / Core | (provider) → void | key store | Removes key, invalidates routes. P/I reject unknown providers. |
| `getSettings` | D P I / Core | () → settings record | profile, settings | Reads persisted non-secret settings. |
| `setSetting` | D P / Private | (key, value) → AppSettings | settings | Validates and saves a supported setting. Unknown/invalid values reject. Account defaults have dedicated validated calls. |
| `onSettingsChanged` | D / Private | subscribe → AppSettings | settings | Changes initiated from elsewhere in desktop host. |
| `chatgptAccounts` | D P / Host | () → {id, name, connected, inUse}[] | provider accounts | Redacted account list. Credentials never returned. |
| `useChatGPTAccount` | D P / Host | (profileId, chatId?, replyId?) → void | provider accounts | Selects account, refreshes routes, optionally retries exact eligible ended reply. Invalid account rejects. Stale reply is left alone. |
| `signInProvider` | D P / Host | (provider, profileId?) → void | provider accounts, browser | Starts host sign-in. P supports codex only, D supported subscription providers. Unknown provider/invalid account or failed flow rejects. |
| `cancelSignIn` | P / Host | (provider) → void | provider accounts | Cancels current redirect-waiting sign-in regardless of named supported provider. Begun token exchange finishes. Invalid provider rejects. |
| `signOutProviderAccount` | D P / Host | (provider, profileId) → void | provider accounts | Removes account credentials and forgets route account. Invalid provider/account rejects. P supports codex only. |
| `eraseAll` | P / Host | () → void | phone profile, key store | Cancels sign-in, closes host, clears secrets and database. Refuses before erasure if reply active. Page must restart host. |
| `toolPlugins` | D P / Private | () → ToolPluginView[] | settings, tool store | Reads installed tool families, choice and key-presence status. |
| `chooseToolPlugin` | D P / Private | (family, key) → void | settings | Selects configured plugin implementation. Invalid family/choice rejects. |
| `saveToolSecret` | D P / Host | (id, value) → void | tool store | Validates and writes secret, never returns it. Invalid secret/ID or storage failure rejects. |
| `removeToolSecret` | D P / Host | (id) → void | tool store | Removes tool secret. Invalid ID/store failure rejects. |
| `loggerStatus` | D / Private | () → LoggerStatus | settings, desktop logging | Logger, default, override, caps, usage and optional write error. |
| `logsOverCaps` | D / Private | (caps: partial FileSettings) → {files, bytes, days} | desktop logging | Estimates what lower retention caps would remove. Ignores nonnumeric cap fields. |
| `chatHasLogs` | D / Private | (chatId) → boolean | desktop logging | Checks for existing chat log folder. False if invalid/missing. |
| `showLogs` | D / Host | (chatId?) → boolean | native Finder, desktop logging | Opens whole logs directory or a chat log folder. False if unavailable/open failed. |
| `instructionsStatus` | D / Private | () → InstructionsStatus | settings, desktop instruction discovery | Current instructions source, scope and discovered files. |
| `promptStatus` | D / Private | () → PromptStatus | settings | Current prompt fields and values. |
| `skillsStatus` | D / Private | () → SkillsStatus | settings, desktop skills | Effective skills implementation, default, overrides and available choices. |
| `routerStatus` | D / Private | () → SkillsStatus | settings, routes | Effective routing implementation, default, overrides and choices. |
| `contextStatus` | D / Private | () → SkillsStatus | settings | Effective history/context implementation and options. |
| `memoryStatus` | D / Private | () → MemoryStatus | settings | Effective memory implementation, default, launch switch and choices. |
| `chooseFolder` | D / Host | () → path or null | native picker, files | Opens directory picker and records canonical selected folder grant. Cancel/invalid directory returns null. |
| `setChatWorkspace` | D / Host | (id, folder: path or null) → Chat | files | Binds chosen working directory or inherits when null. Missing chat, unselected, vanished or changed path rejects. Existing run keeps its starting directory. |
| `setFolderWorkspace` | D / Host | (id, folder: path or null) → ChatLayout | files | Changes folder's inherited work location. Same directory grant and existence checks. Missing folder rejects. |
| `folderWorksIn` | D / Host | (id) → ChatWorkspace | files | Reports explicit or inherited work location and missing flag. Absent folder yields no location. |
| `chatWorkspace` | D / Host | (id) → ChatWorkspace | files | Reports explicit/inherited work location including host fallback. Unknown chat rejects. |
| `chatRepo` | D / Host | (chatId) → string or null | files, GitHub refs | Resolves repository of chat's workspace. Null when unknown/unavailable. |
| `githubRefStatus` | D / Host | ({owner, name, number}[]) → record of RefStatus or null | GitHub refs | Resolves issue/PR statuses. Null entries for unavailable refs. |
| `githubRefCard` | D / Host | ({owner, name, number}) → RefCard or null | GitHub refs | Reads issue/PR card. Null when missing/unavailable. |
| `openLink` | D / Host | (href) → boolean | native URL handler | Opens HTTP, HTTPS or mailto in default app. Invalid/other schemes false, OS failure rejects. |
| `linkBrowsers` | D / Host | () → {id, name}[] | native browser discovery | Lists supported installed browsers. |
| `openLinkWith` | D / Host | (href, browser) → boolean | native browser discovery | Opens HTTP(S) with a discovered browser. Unsupported URL/browser false, launch failure rejects. |
| `pathStatus` | D / Host | (chatId: string or null, paths[]) → record of PathTarget or null | files | Resolves file/folder link candidates. Missing/invalid paths give null. |
| `openPath` | D / Host | (chatId: string or null, target) → opened/revealed/false | native, files | Shell opens a resolved local target, reveals executable programs instead of launching. Missing target or returned OS failure false. |
| `revealPath` | D / Host | (chatId: string or null, target) → boolean | native, files | Reveals resolved target in Finder. False if missing/failure. |
| `locatePath` | D / Host | (viewChatId: string or null, chatId: string or null, target) → Located or null | files | Resolves actual path, folder flag, relative path inside viewed workspace or null relative. Null for unknown target. |
| `pathApps` | D / Host | (chatId: string or null, target) → FileApp[] | native, files | Discovers apps for resolved target, default first. Empty if unavailable. |
| `openPathWith` | D / Host | (chatId: string or null, target, app) → boolean | native, files | Opens local path with a discovered app. Invalid target/app false, launch failure rejects. |
| `listFiles` | D / Host | (chatId, relative) → ListAnswer | files | Lists bounded workspace entries and `more`. Missing/refused/unreadable workspace or entry returns FileCode. |
| `readFile` | D / Host | (chatId, relative) → ReadAnswer | files | Reads bounded workspace preview with stamp and media kind. Denies escaped paths. FileCode on failure. Large/binary/unsupported may return metadata-only preview. |
| `readFilePath` | D / Host | (absolute, chatId?, interactive?) → ReadAnswer | files, exact path grant | Reads workspace or explicitly approved canonical file. Interactive true can prompt for one file. Passive call cannot obtain an outside grant. Refused/missing/unreadable returns FileCode. |
| `fileStamp` | D / Host | (chatId, relative) → StampAnswer | files | Gets workspace file version without contents. Same path checks and FileCode. |
| `fileStampPath` | D / Host | (absolute, chatId?) → StampAnswer | files, exact path grant | Version of already accessible absolute file. Ungranted/missing path fails with FileCode, never prompts. |
| `searchFiles` | D / Host | (chatId, query) → {ok:true, found: FoundPath[]} or {ok:false, code: FileCode} | files | Bounded workspace filename search, best matches first. Structured path failure. |
| `fileAction` | D / Host | (FileActionRequest: chatId, folder, source, kind, identity?, destination?) → FileActionAnswer | files | Inspects, copies, moves or trashes within workspace. Identity checks before mutation. Failure codes unsafe, changed, exists, descendant, failed, partial. |
| `htmlPage` | D / Host | (chatId, target) → address or null | files, native preview | Returns scoped address for HTML page in separate preview context. Unsafe/missing/unavailable returns null. |
| `gitStatus` | D / Host | (chatId, options?: {fresh?}) → GitAnswer | files, Git | Reads bounded workspace Git status. Codes no-repo, no-git, too-slow, too-big, failed, cancelled. |
| `cancelGitStatus` | D / Host | (chatId) → void | files, Git | Cancels outstanding status work for chat. |
| `pdfAsset` | D / Host | (kind, name) → Uint8Array or null | files, bundled PDF viewer | Reads whitelisted viewer asset from app bundle. Unknown/unsafe/missing asset returns null. |
| `termOpen` | D / Host | (chatId, {cols, rows}) → TermOpenAnswer | terminal, files | Starts a host-selected shell after native approval for the current chat, working folder, shell program and window page. Returns id/folder/fellBack/shell or {ok:false, code, message}. Codes too-many, failed, including denied access. |
| `termWrite` | D / Host | (id, data) → void | terminal | Writes input to an approved existing PTY in the current page. Gone/invalid input ignored. Page detach revokes the grant and ends its shells. |
| `termResize` | D / Host | (id, cols, rows) → void | terminal | Updates dimensions of existing PTY, clamps dimensions or keeps former values. Gone session ignored. |
| `termAck` | D / Host | (id, chars) → void | terminal | Acknowledges displayed character count for flow control. Invalid/gone session ignored. |
| `termRestart` | D / Host | (id) → TermRestartAnswer | terminal | Restarts in the host-determined directory under the same scoped grant or a fresh native approval if the directory changes. Success reports folder/fellBack. Failure codes gone, too-many, failed with message. |
| `termClose` | D / Host | (id) → void | terminal | Closes PTY, already gone is a no-op. |
| `onTermData` | D / Host | subscribe → {id, data} | terminal | PTY character stream. Acknowledge via termAck. |
| `onTermExit` | D / Host | subscribe → {id, code: number or null, signal: string or null} | terminal | Child process exit. |
| `notify` | D / Host | ({key, title, body, subtitle?, button?}) → {focused, paused?} | native notifications | Posts OS notice when app behind. Ghost mode pauses it. Focus/paused result controls in-app toast. |
| `notifyClear` | D / Host | (key) → void | native notifications | Clears notice by key. |
| `onNotificationOpen` | D / Host | subscribe → {key, button} | native notifications | Notice clicked, including action button indicator. |
| `onPausedNotice` | D / Host | subscribe → {key, title, body?, kind?} | native notifications | Host-origin notice deferred by Ghost mode. |
| `onNoticeCleared` | D / Host | subscribe → key | native notifications | Host-origin notice settled/cleared. |
| `ghostStatus` | D / Host | () → {shortcut: boolean} | native global shortcut | Whether Ghost toggle shortcut is registered. False when unavailable. |
| `onGhostStatus` | D / Host | subscribe → {shortcut: boolean} | native global shortcut | Registration status changed. |
| `onOpenSettings` | D / Private | subscribe → void | native menu | Opens Settings when the menu requests it. |
| `marketplace.readiness` | D / Private | () → MarketplaceReadiness | installed Core | Reads connected Models, active Context and settings revision from the host. |
| `marketplace.onChange` | D / Private | subscribe → optional catalog snapshot | installed Core, Marketplace | Invalidates installed capabilities and readiness after host changes. |
| `marketplace.list` | D / Private | () → InstalledMarketplace | installed ledger | Reads approved lineages, desired/runtime status, packs and metadata freshness. |
| `marketplace.refresh` | D / Private | (manual?) → catalog, updates, indexError | signed metadata | Refreshes verified metadata and reconciles revocations. |
| `marketplace.prepare` | D / Private | (kind, id, version, hash, replacements?) → review | package store | Prepares the exact verified catalog package or pack and issues a session-bound review token. |
| `marketplace.local` | D / Host | (mode, linked, reuseLineage?, replacements?) → review or null | native picker, package store | Selects signed offline files, unsigned archive, or local folder in the native picker. Renderer supplies no file path. |
| `marketplace.lifecycle` | D / Private | (kind, target?) → review | installed ledger | Prepares enable, disable, removal or rollback of an installed item. |
| `marketplace.approve` | D / Private | (token) → installed state | installed ledger | Applies the exact reviewed operation. Rejects stale, wrong-session and reused approval. |
| `marketplace.cancel` | D / Private | (token?) → void | package store | Cancels preparation or outstanding review. |
| `marketplace.intent` | D / Private | () → intent or null | native install links | Reads one verified catalog intent awaiting user review. |
| `marketplace.intentClosed` | D / Private | (requestId) → boolean | native install links | Acknowledges the exact dismissed or settled intent. |
| `marketplace.modelSetting` | D / Private | (lineage, setting) → connection or redacted status | provider host | Reads supported connection mode or applies explicit sign-in, key or account settings. Secret input is write-only. |
| `marketplace.choice` | D / Private | (revision?, lineage, kind, tag) → result | installed Core | Changes the selected approved plugin slot or tool choice. |
| `marketplace.developerLog` | D / Private | (lineage, clear) → lines or null | installed Core | Reads or clears what a local plugin printed since start. Null for a Marketplace plugin. |
| `marketplace.account` | D / Private | (lineage, list, signIn, use, signOut or cancel, id?) → accounts or outcome | installed Core, protected store | Works with the accounts of a plugin that has a sign-in. |
| `marketplace.settings` | D / Private | lineage → values and which keys are saved | installed Core | Reads the form of an installed plugin. A key itself is never returned. |
| `marketplace.setting` | D / Private | (lineage, id, value) → void | installed settings, protected store | Saves or clears one declared setting or key. |
| `marketplace.discoverySettings` | D / Private | (lineage, hash) → DiscoverySettings | discovery host | Lists live search/read sources and current grants for the consumer. |
| `marketplace.discoveryChange` | D / Private | (consumer, source, operation, revision, enabled) → DiscoverySettings | discovery host | Updates one explicit consumer/source capability grant and rejects stale revisions. |
| `windowSurface` | D / Host | () → solid/vibrant | native window | Reads effective window material. Invalid sender/document rejects. |
| `windowTheme` | D / Host | (system/light/dark) → void | native window | Sets native theme source and refreshes material. Invalid request rejects. |
| `onWindowSurface` | D / Host | subscribe → solid/vibrant | native window | Effective surface changed (OS/display/accessibility). |
| `themeRead` | D / Private | () → ThemeStoreSnapshot or null (sync) | theme store | Pre-paint theme snapshot. Null if sender denied, recovered default on unavailable storage. |
| `themeWrite` | D / Private | (next: ThemeStore, revision) → ThemeStoreSnapshot | theme store | Validates and atomically writes theme state, rejecting stale revision, invalid contents or write failure. |
| `themePick` | D / Host | () → UTF-8 theme JSON text or null | native picker | Chooses .jaitheme file. Cancel null. Non-regular, oversized (64 KiB), changed or invalid UTF-8 file rejects. |
| `permissions.status` | D / Host | () → Record<PermissionId, StatusCode> | native permissions | Reads actual macOS grant statuses (on, off, not-determined, denied, restricted, per-app, unknown). |
| `permissions.request` | D / Host | (row: PermissionId) → RequestCode | native permissions | Requests OS grant or opens guidance. Codes answered, granted, alert, opened, failed. |
| `permissions.revoke` | D / Host | (row: PermissionId) → RevokeCode | native permissions | Attempts OS reset or opens instructions. Codes reset, opened, refused, failed. |
| `permissions.open` | D / Host | (row: PermissionId) → opened/failed | native permissions | Opens OS settings row. Failure is a result code. |
| `permissions.reopen` | D / Host | () → ok/failed | native lifecycle | Requests restart for OS permission activation. Reports failure if restart cannot begin. |
| `screen.attach` | D / Host | (chatId) → ScreenReply | native screen recording, media | Captures screen into draft attachment. Kinds ok (attachment), needs-access, needs-reopen, failed, cancelled, busy. |
| `screen.cancel` | D / Host | () → void | native screen recording | Cancels capture and drops any late picture. |
| `screen.pending` | D / Host | () → PendingScreen or null | native screen recording | Reads menu capture status: ok, needs-access, needs-reopen, failed, waiting or null. |
| `screen.attachPending` | D / Host | (chatId) → ScreenReply | native screen recording, media | Consumes pending menu capture into chat draft. Same result kinds as screen.attach. |
| `screen.onAsk` | D / Host | subscribe → void | native screen recording | Menu asks for a new chat for captured screen. |
| `dictation.start` | D / Host | () → DictationStart | native microphone, on-device speech | Starts recognizer. Status started with sessionId, unavailable, asset-needed, unsupported, failed. |
| `dictation.stop` | D / Host | (sessionId) → stopping/none | native speech | Ends matching session and finalizes words. Noncurrent session reports none. |
| `dictation.install` | D / Host | () → installed/failed/cancelled | native speech | Installs on-device speech assets. |
| `dictation.cancelInstall` | D / Host | () → void | native speech | Cancels in-flight speech asset install. |
| `dictation.audio` | D / Host | (sessionId, chunk: Uint8Array) → void (one-way) | native microphone, speech | Sends 16 kHz mono 16-bit PCM for active session. Stale/invalid chunks ignored. |
| `dictation.onEvent` | D / Host | subscribe → DictationEvent | native speech | Session ready, final/partial text, done, error failed/timeout. Install progress fraction. |
| `browser.open` | D / Host | (chatId, url) → {ok, reason?, tabId?, full?} | browser | Opens link in chat tab. Tab limit may reuse shown tab (`full`). Invalid address/ID rejects, unavailable/unsafe address gives reason. |
| `browser.newTab` | D / Host | (chatId) → {ok, tabId?, reason?} | browser | Creates/reuses empty tab. Tab limit returns failure reason. |
| `browser.go` | D / Host | (chatId, text, tabId: string or null) → {ok, reason?, scheme?, tabId?} | browser | Navigates/searches existing or new tab. Invalid input rejects, closed/blocked address returns reason. |
| `browser.nav` | D / Host | (chatId, action: back/forward/reload/stop/dismiss/proceed/popup, tabId) → void or busy | browser | Navigation or interstitial action. Reload can report busy if all view slots are held. Invalid action/ID rejects. |
| `browser.close` | D / Host | (chatId, tabId?) → void | browser | Closes named tab or all chat tabs. Invalid ID rejects, closed tab no-op. |
| `browser.tabs` | D / Host | () → BrowserTabState[] | browser | Reads all open tabs across chats for reloaded UI. |
| `browser.icons` | D / Host | () → {chatId, tabId, pixels: Uint8Array or null}[] | browser | Tab favicon pixels, null if absent. |
| `browser.still` | D / Host | (chatId, tabId) → string or null | browser | Snapshot of existing page for overlay. Null when unavailable. |
| `browser.device` | D / Host | (chatId, tabId, choice: DeviceChoice or null) → boolean | browser | Emulates supported device or resets size. False if unavailable/unsupported. |
| `browser.point` | D / Host | (chatId, tabId, on) → {ok, reason?} | browser | Starts/stops element pointing. No page/loading/closed returns reason, invalid flag rejects. |
| `browser.pointKey` | D / Host | (chatId, tabId, key: up/down/enter/escape) → void | browser | Navigates element selection, picks or stops pointing. Invalid key rejects. |
| `browser.menu` | D / Host | (chatId, {x,y}, tabId: string or null) → import or null | browser, native menu | Opens tab menu. Null if no import action, invalid position rejects. |
| `browser.answerDialog` | D / Host | (chatId, tabId, id, accept, stopMore, choice?) → boolean | browser | Answers pending page dialog/certificate choice and optional blocking. False if stale/closed. Malformed answers reject. |
| `browser.answerDialogQuietly` | D / Private | (chatId, tabId, id) → boolean | browser | Dismisses a page dialog the app could not display without counting it as user answer. False if stale/closed. |
| `browser.history.search` | D / Host | (query) → Suggestion[] | browser history | Matches visited URLs/titles. Invalid/over-256 query rejects, unavailable returns empty. |
| `browser.history.remove` | D / Host | (url) → boolean | browser history | Forgets address. Invalid address rejects, unavailable/non-removal false. |
| `browser.cookies.sources` | D / Host | () → CookieSources | browser, protected Chrome cookies | Lists Chrome profiles and encryption state, Safari unavailable. {ok:false, code} on unavailable/failure. |
| `browser.cookies.scan` | D / Host | (source: chrome, profile) → CookieScan | browser, protected Chrome cookies | Counts importable/unreadable cookie sites and whether key needed. Codes: unavailable, not-installed, no-cookie-file, file-in-use, unreadable, blocked, too-old, busy, bad-request, failed. |
| `browser.cookies.import` | D / Host | (source: chrome, profile, guided) → CookieImportAnswer | browser, protected Chrome cookies | Imports into isolated browser store. Key guidance required before key access. Returns per-site counts/status/cancelled sites or failure code: scan codes plus refused, needs-guidance, cancelled, decrypt. Never returns cookie names/values. |
| `browser.cookies.cancel` | D / Host | () → {ok:true} or {ok:false, code} | browser, protected Chrome cookies | Cancels key wait immediately or import after current site. Unavailable/failure gives code. |
| `browser.cookies.onProgress` | D / Host | subscribe → CookieProgress | browser, protected Chrome cookies | Keychain wait or site/index/total import progress. |
| `browser.viewport` | D / Private | ({chatId, tabId, rect, visible, still, radius?, background?, ground?, hairline?, editing?, cover?}) → void (one-way) | browser, native views | Places/hides live browser surface. Invalid/untrusted payload ignored. |
| `browser.onEvent` | D / Host | subscribe → BrowserEvent | browser | Browser tab/page/state/dialog/navigation and related changes. |
| `browser.onCommand` | D / Private | subscribe → BrowserCommand | browser | Native browser action for renderer, e.g. address focus. |
| `browser.onKey` | D / Private | subscribe → {key, shift} | browser | Keyboard event forwarded from native view to pane. |
| `schedules.list` | D / Private | () → {schedules, attention, notices} | schedules | Reads schedules, attention and wake/login notices. |
| `schedules.get` | D / Private | (id) → {schedule: EngineSchedule, runs: EngineRun[]} | schedules | Reads schedule and runs. Invalid/missing ID rejects. |
| `schedules.ofChat` | D / Private | (chatId) → {schedule, run} or null | schedules | Finds schedule/run for chat. Null if unrelated. |
| `schedules.chat` | D / Private | (id) → chatId | schedules | Opens/creates schedule's own chat. Invalid/missing ID rejects. |
| `schedules.create` | D / Private | (input: ScheduleInput) → EngineSchedule | schedules, files if folder | Validates and creates schedule. Invalid definition/trigger/unapproved workspace rejects. |
| `schedules.update` | D / Private | (id, patch: Partial<ScheduleInput>) → EngineSchedule | schedules, files if folder | Updates schedule, validates changed fields and workspace grant. Missing/invalid schedule rejects. |
| `schedules.enable` | D / Private | (id, enabled) → EngineSchedule | schedules | Enables/disables schedule. Missing/invalid ID rejects. Only literal true enables. |
| `schedules.remove` | D / Private | (id) → void | schedules | Removes schedule and its run chats, stopping working chat before deletion. Missing/invalid schedule or cleanup failure rejects. |
| `schedules.runNow` | D / Private | (id, again?: runId) → EngineRun | schedules | Starts immediate run or repeats named run. Invalid schedule/run or unavailable trigger context rejects. |
| `schedules.runNowMail` | D / Private | (id) → {run} or {none:true, looked, unreadable} | schedules, accounts | Runs with latest matching email. If none, reports searched/unreadable mailboxes and connect flags. Invalid/ineligible schedule rejects. |
| `schedules.stopRun` | D / Private | (runId) → boolean | schedules | Stops active run. False if nothing to stop. Invalid ID rejects. |
| `schedules.removeRun` | D / Private | (runId) → void | schedules | Removes one run and its chat. Active/invalid run rejects. |
| `schedules.seen` | D / Private | () → void | schedules | Clears unseen schedule attention. |
| `schedules.allowWake` | D / Host | () → WakeAnswer | native wake helper, schedules | Deferred for this preview; returns unavailable. Future helper registration opens approval settings and resyncs wakes. |
| `schedules.wakeStatus` | D / Host | () → WakeAnswer | native wake helper | Returns unavailable in this preview. Future helper state includes optional next wake and reason. |
| `schedules.wakeOff` | D / Host | () → WakeAnswer | native wake helper | Returns unavailable in this preview. Future helper flow clears existing wakes before unregistering. |
| `schedules.openLoginItems` | D / Host | () → {ok:true} or {ok:false, reason} | native settings | Opens OS Login Items settings. Reason if settings could not open. |
| `schedules.loginItem` | D / Host | () → {state, schedulesOn} | native login item | State unavailable/on/off/requires-approval. Includes enabled schedule indicator. |
| `schedules.setLoginItem` | D / Host | (open) → {state, schedulesOn} | native login item | Persists open-at-login preference and registers/unregisters login item. Nonboolean choice rejects. |
| `schedules.onChange` | D / Private | subscribe → {type, scheduleId?} | schedules | Schedule/run/attention/wake invalidation. |
| `planner.open` | D / Private | () → chatId | Planner | Opens/creates Planner's own chat. P has no Planner chat entry. |
| `planner.card` | D P / Host | (tool: calendar_read/todo_read, args, freshTodos?: string[] [D]) → CardData | Planner | Reads cached calendar/todo card data, optional fresh todo account keys. Unknown card tool rejects. |
| `planner.write` | D / Host | (tool, args) → {ok:true, message?, todoReceipt?} or failure with message | Planner, accounts | Executes user's calendar/todo change, reports partial completion and receipt. Provider/validation failures returned as result. P excludes direct writes. |
| `planner.item` | D P / Host | (key) → {ok:true, event} or {ok:false, message} | Planner, accounts | Reads one provider item. Validation/provider failure reports message. |
| `planner.choices` | D P / Host | () → WriteChoices | Planner, accounts | Reads calendars and task lists, with optional unavailable reason for default. |
| `planner.undo` | D P / Host | (chatId, callId) → void | Planner, accounts, profile | Undoes eligible recorded change. Missing change, busy or unavailable capability rejects. Provider failure updates stored card to show undo failure and emits tool activity. |
| `planner.onChange` | D / Private | subscribe → void | Planner | Invalidates Planner UI when provider cache/state changes. P multiplexes through PhoneChange. |
| `reminders.overview` | D / Host | () → {state, lists: ReminderList[]} | native Apple Reminders | Reads permission/connection state and lists exposed to Planner. |
| `reminders.connect` | D / Host | () → {state, lists} | native Apple Reminders | Requests OS access and returns updated overview. Denied/unavailable represented by state. |
| `reminders.disconnect` | D / Host | () → {revoked} | native Apple Reminders | Disconnects local integration, attempts permission revoke. Revoked tells whether complete. |
| `reminders.setList` | D / Host | (id, on) → {state, lists} | native Apple Reminders | Selects which reminder list is available. Invalid input rejects. |
| `accounts.list` | D P / Host | () → AccountsOverview | accounts | Connected account metadata, defaults, client status and legacy address, without tokens. |
| `accounts.connect` | D P / Host | (provider: google/microsoft) → SignInDone | accounts | Starts OAuth and returns redacted account result. Unknown provider, concurrent/failed/cancelled sign-in rejects. |
| `accounts.disconnect` | D P / Host | (id) → void | accounts | Disconnects and forgets account/default, refreshes state. Invalid account rejects. |
| `accounts.setDefault` | D P / Host | (id) → void | accounts | Selects connected account as its provider default. Invalid/disconnected/Mail-only account rejects. |
| `accounts.setDefaultProvider` | D P / Host | (provider: google/microsoft) → void | accounts | Sets provider fallback for unspecified account, unknown provider rejects. |
| `accounts.onChange` | D / Private | subscribe → {provider, id?} | accounts | Account addition/removal/default invalidation. P multiplexes through PhoneChange. |

`FileCode` is `no-folder`, `missing`, `refused`, `unreadable` or `gone`. `PermissionId` is `fullDisk`, `microphone`, `screen`, `accessibility`, `automation`, `localNetwork` or `reminders`. Browser, terminal, file, dictation and permission DTOs and their structured result codes are defined in the feature API types imported by the desktop renderer. These code strings belong to those host APIs.
