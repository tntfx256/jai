# Plugin packages

JAI's installed-plugin desktop starts with a fresh profile and supports a locally signed Marketplace for development. The compatibility source host remains available separately. See [development](development.md#plugin-packages) for configuration.

## Build a package

Use Node.js and pnpm versions from the [development guide](development.md). A plugin directory contains `plugin.json`, a standalone ESM entry, and any declared assets. The `io.tntfx.jai` extension of the [Agent Plugins manifest](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json) describes the JAI interface. For examples, read [`plugins/jai/context/plugin.json`](../../../plugins/jai/context/plugin.json) and [`plugins/jai/web/entry.ts`](../../../plugins/jai/web/entry.ts).

Declare only what your plugin needs. A plugin declares exactly one kind. An ID that starts with `jai/` needs JAI's own publisher signature, checked at install, at every start and before each call; only JAI run from source accepts unsigned builds of it.

### Manifest fields

All of these are required, except `signIn`, `model`, `routes` and `accountPrefix`. Use `[]` for a list you don't need. An unknown field is refused.

| Field | Value |
|---|---|
| `id` | `publisher/name`. Each part has up to 64 small letters, digits, `.` and `-`, starts and ends with a letter or digit, and has no `--` or `..`. The second part must be the same as `name` at the top of the file |
| `version` | Such as `1.0.0`, the same as `version` at the top of the file |
| `apiVersion` | The plugin API you need. `^1.0.0`; `^1.1.0` if you use the setting fields `title`, `help`, `choices`, `default` and `needed`, or `signIn`; `^1.2.0` if you use `model`, or leave out `routes` or `accountPrefix` |
| `label` | The name people see. Up to 30 letters, digits and single spaces, nothing else |
| `line` | What it does, with the same limits as `label` |
| `publisher` | Your name, up to 128 characters. For a Marketplace plugin, the signed catalog must agree |
| `kinds` | A list with one of them, such as `["logs"]`: `provider`, `organizer`, `context`, `memory`, `router`, `instructions`, `skills` or `logs` |
| `choices` | The interface you implement, such as `[{ "kind": "logs", "tag": "file@1" }]`. The tags are in [Write a plugin](write-a-plugin.md#what-a-plugin-can-do) |
| `model` | Only for a `provider`, see [Model plugins](#model-plugins) |
| `routes`, `accountPrefix` | The older way for a `provider`: the model routes it serves, and what its account IDs start with. Left out, they are `[]` and `null`. With `model`, leave them out: your plugin ID is then both names |
| `things` | Names of what the plugin works with. Shown when an update changes them |
| `hosts` | The sites it reaches, such as `api.example.com` or `*.example.com:8443`. Shown before the install |
| `programs` | The programs it starts, up to 512 characters each. Shown before the install |
| `operations` | What it asks JAI to do, see [Operation permissions](#operation-permissions). `[]` if it asks for nothing |
| `settings` | Its form, see [Settings](every-plugin.md#settings) |
| `signIn` | Its accounts, see [Sign-in](every-plugin.md#sign-in) |
| `where` | `mac`, or `both` for the Mac and phones |
| `entry` | The JavaScript file, such as `io.tntfx.jai/entry.mjs`. It must be in `io.tntfx.jai/` and end in `.mjs` |
| `assets` | Every other file in `io.tntfx.jai/` that the plugin reads |
| `migrations` | The older versions whose data this version changes, see [Local execution and recovery](#local-execution-and-recovery) |

JAI does not enforce `hosts`, `programs` and `things`: they tell the person what to expect. `operations` are checked only for calls made through JAI.

### Model plugins

`model` says who pays for a reply: `{ "pays": "plan" }` for a plan the person has, `"key"` for a key that is billed, or `"free"`. The install page shows it as what your plugin says: **It says you pay with: your plan / your key / nothing**. It opens nothing.

JAI reads and shows `model` but can't run the models of such a plugin yet. A later version will.

The model side of the API is in `packages/plugin-api`:

| File | What is in it |
|---|---|
| [`model-runtime.ts`](../../../packages/plugin-api/src/model-runtime.ts) | `providerRuntime`, the part that runs inside your plugin. Export `definePlugin(providerRuntime(create, hostMethods))` |
| [`plain-session.ts`](../../../packages/plugin-api/src/plain-session.ts) | `plainSession`, one reply for a service of your own: it counts the sizes and keeps the order of events |
| [`model-session.ts`](../../../packages/plugin-api/src/model-session.ts) | The session and round types, `ContextExhaustedError` and `OutputLimitError` |
| [`model-wire.ts`](../../../packages/plugin-api/src/model-wire.ts) | The shape and the check of every call and event |

JAI needs five calls from a model plugin: list models (`provider.routes`), open (`provider.open`), send (`provider.send`), results (`provider.results`) and close (`provider.close`). `providerRuntime` serves them from your `routes` and `openSession`, and the session's `send`, `results` and `close`. The other calls are optional: JAI gets an error from one you don't have. For a session they are `beforeCall`, `maskObservations`, `maskableChars`, `steer` and `commitContinuation`.

### The entry

The ESM entry exports a named `activate` function. Use [`definePlugin`](../../../packages/plugin-api/src/runtime.ts) to declare method input and result validators, optional time limits of at most 20 minutes and the host methods required by the package. The host validates each message independently. Runtime values are JSON of at most 8 MB, 32 levels deep, with at most 100,000 values; callbacks, database connections and other native objects remain with their owner. Use the host methods for scoped resources. For a Context adapter, see the [Context wire contract](../../../packages/plugin-api/src/context-wire.ts). For tool discovery, a tool can announce structured `search` and `read` capabilities, and a user must enable each capability for the consumer. A search permission alone does not allow a consumer to read the underlying result.

### Operation permissions

Each plugin declares the effects of its operations and chooses `allow`, `ask` or `deny`. Use `overrides` to select a different decision for `ask`, `auto`, `bypass` or the Planner context. An unconfigured desktop profile uses Ask. The host evaluates the declaration against the current approved package and invocation, shows any required prompt, and records the result in the private Activity log. An install review is separate from an operation approval.

One ask is answered without a prompt: `provider.send` in a turn that answers a message the person sent in that chat, typed or an answer to a question. Sending the message is the approval, and Activity records it as **Sent by the user**. A `deny` still refuses. Resume without a new message, scheduled, sub-agent and other turns are not covered.

The host's scope checks, account and billing rules, file access boundaries, browser send approvals and other mandatory protections apply to every operation. An approval is valid only for the authorized invocation. Changing plugin identity, permissions or relevant lifecycle state invalidates outstanding approval. In the installed desktop, an Ask with no available person is refused and recorded. Plugins need to handle refusal and cancellation as normal outcomes. These checks cover requests through JAI's mediated interfaces. Plugins also have the operating-system permissions of the person running the app.

Build and inspect an unsigned archive in a new output directory:

```sh
node scripts/plugin-pack.mjs plugin /absolute/path/staged-plugin /absolute/path/output 1.2.0
```

The packager validates paths, manifest compatibility, allowed file types and the ESM entry, and emits an inventory with the immutable package and manifest digests. Use the same bytes for testing and publisher signing. Include your redistribution license and required notices in the archive. Keep credentials, machine-specific state and vendor executables out of it.

To build JAI's official packages locally:

```sh
node scripts/plugin-pack.mjs official public /absolute/path/public-packages 1.2.0
node scripts/plugin-pack.mjs official local-models /absolute/path/local-model-packages 1.2.0
```

The public build produces 15 archives. The separate local-model build produces Claude and Antigravity adapters, whose public availability is conditional on provider admission and verification. See [native model adapters](../../../plugins/jai/NATIVE-MODELS.md). Both commands produce an inventory and never publish files.

## Packs and Marketplace verification

A `.jaipack` is data. It identifies exact Marketplace package IDs, versions, hashes and publisher identities, selected choices and typed pack-settable values. Packs contain no secrets or executable code and cannot include local packages or nested packs. Starter Pack has seven members. Pro Pack has the same seven plus four additional tools and a Router as listed in its recipe. Both require a separately connected Models plugin.

The Advanced Import Local Plugin action explicitly treats unsigned archives and folders as Local. Import Plugin accepts verified offline Marketplace downloads. Select the package archive, its detached publisher proof, and the signed delegation, index and revocations together. For a pack, include the exact pinned member archives and their proofs. Verified Marketplace installation requires a signed delegation, index, compatible revocation snapshot and detached Ed25519 publisher proof. The package hash and manifest hash must match its index entry. Publisher key rotation requires signed identity continuity. Already installed lineages retain verified predecessor keys when updated. A new app release can pin the current approved publisher key for fresh installations. JAI persists accepted metadata high-water marks separately from install and rollback state. An expired index cannot approve a new package or update. An already approved installed version can remain available offline, with stale metadata shown.

JAI's own publisher key also decides whether a `jai/` plugin runs, so a change of that key needs care:

- An app release that pins the new key must keep the old one in `keyIds` (up to eight) while plugins it signed are in use. Without it, those plugins stop until each is updated.
- An older app refuses a fresh `jai/` plugin that only the new key signed. An update that the old key vouched for still works.
- When the old key is revoked, an older app also stops the plugins it vouched for, until the app is updated.

A personal pack is an unchecked list. Each member still needs its own exact Marketplace archive and proof, including when the list is imported offline. The install review shows the source and ownership of each member, permission changes, signing-key fingerprints and package hashes. Newer signed versions appear as updates after a twelve-hour observation period. Installation and compatibility checks take place on explicit review.

The trust root, index delegation and publisher signing keys have separate responsibilities. Keep the master key and its backups offline, rotate the delegated metadata key by issuing a higher-epoch signed delegation ([steps](rotate-catalog-key.md)), and keep publisher keys private. Use `plugin-pack.mjs`'s explicit `publisher`, `continuity`, `delegation`, `index` and `revocations` commands on a private signing machine. Always verify every finished artifact and metadata file through the production reader before publication. Use increasing signed sequences for new decisions and for recovery. A compromised master key requires an app update with a new trusted root. Offline devices receive no new revocations until they reconnect. An authorized compromised index signer could introduce a new apparently trusted publisher on a device that has no prior identity record.

### Extensions in signed metadata

The delegation, index and revocations may each carry one optional `extensions` object at the top level. JAI checks that it is an object and then ignores it: it is in no returned value and not in the stored trust state. The signature and the JSON limits cover everything inside it. Every other unknown field is refused, including `extensions` anywhere below the top level. A build without this support refuses the whole document, so do not publish the field while such a build is in use.

- Never put anything in it that an app must obey for safety, because apps may ignore it. Such a change needs a new format.
- Put per-package data in the index's `extensions`, keyed by package ID and version. The publisher's signature does not cover it; only the index signature does.
- A changed index or revocations extension needs a new sequence.
- A changed delegation extension needs a higher epoch and a new index key, like any other delegation change.

## Local execution and recovery

Installed plugins run in separate local processes with the operating-system permissions of the user. The process boundary allows JAI to control its own host RPCs and process lifecycle. A signed package establishes its claimed origin and integrity. Review package behavior, requested capabilities and source before use.

The host owns the installed ledger, verified package directories, per-lineage data, account access and protected credentials. Imports require explicit review. Turning a plugin off retains its data. Removing a pack preserves independently owned members. Updates require a new review. A prior version can be restored while a rollback record remains valid. For a declared data migration, export a `migration.apply` runtime method accepting `{from, to}` and returning `true` after closing all data handles. The host runs it with no reverse services in an isolated copy of the plugin data, records the verified change, and retains the prior bytes for recovery. Rollback refuses to overwrite data that changed after the migration. A successful qualifying Core turn under the new version retires its predecessor. A revoked package cannot be reactivated until an eligible signed restoration and a fresh user approval.

Choosing a plugin manually establishes your own installation ownership. Removing your copy leaves other pack owners in place. Removing the last owner keeps private data by default for a future reinstall with a matching verified identity. Delete Data is a separate confirmation and removes the selected retained namespace and its protected credentials. A different publisher or local source gets a separate lineage. A later install of the same model plugin ID takes over the model source names of the earlier one, without its accounts. Saved model picks stay only for the same publisher identity and a source name the new version still uses; otherwise JAI asks for a new pick. Review changes to a linked folder before using its new files. The original folder remains yours.

After an interrupted install, JAI checks the committed ledger, settings receipt, verified bytes and known revocation state before activating plugins. Previously committed metadata may have expired during the interruption. Recovery can complete its verified local cleanup, while new installation or update authorization requires current metadata. The Activity view records lifecycle decisions and mediated permission outcomes.

Keep the entire separately owned profile when making a backup. Close all writers first. Do not edit the installed ledger or package directory by hand. If install recovery reports an error, preserve the profile and report the affected package, version and error using synthetic or redacted evidence. See [security reporting](../../../SECURITY.md).
