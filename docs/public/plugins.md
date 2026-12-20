# Plugin packages

JAI's installed-plugin desktop starts with a fresh profile and supports a locally signed Marketplace for development. The compatibility source host remains available separately. See [development](development.md#plugin-packages) for configuration.

## Build a package

Use Node.js and pnpm versions from the [development guide](development.md). A plugin directory contains `plugin.json`, a standalone ESM entry, and any declared assets. The `io.tntfx.jai` extension of the [Agent Plugins manifest](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json) describes the JAI interface. For examples, read [`plugins/jai/context/plugin.json`](../../plugins/jai/context/plugin.json) and [`plugins/jai/web/entry.ts`](../../plugins/jai/web/entry.ts).

The manifest identifies the plugin as `publisher/name`, declares the package version, compatible API range, kinds, versioned choices, provider account and route claims, things, host names, executable programs, operations, settings, supported platforms, entry, assets and reversible migration requirements. Use the declarations for what your package actually needs. A choice such as `workspace@2` is a versioned interface selection. An operation describes an effect, its default decision and supported overrides. A protected secret setting is never pack-settable. The display publisher is bound by signed catalog verification.

The ESM entry exports a named `activate` function. Use [`definePlugin`](../../packages/plugin-api/src/runtime.ts) to declare method input and result validators, optional bounded deadlines and the host methods required by the package. The host validates each message independently. Runtime values are bounded JSON; callbacks, database connections and other native objects remain with their owner. Use the host methods for scoped resources. For a Context adapter, see the [Context wire contract](../../packages/plugin-api/src/context-wire.ts). For tool discovery, a tool can announce structured `search` and `read` capabilities, and a user must enable each capability for the consumer. A search permission alone does not allow a consumer to read the underlying result.

Build and inspect an unsigned archive in a new output directory:

```sh
node scripts/plugin-pack.mjs plugin /absolute/path/staged-plugin /absolute/path/output 1.0.0
```

The packager validates paths, manifest compatibility, allowed file types and the ESM entry, and emits an inventory with the immutable package and manifest digests. Use the same bytes for testing and publisher signing. Include your redistribution license and required notices in the archive. Keep credentials, machine-specific state and vendor executables out of it.

To build JAI's official packages locally:

```sh
node scripts/plugin-pack.mjs official public /absolute/path/public-packages 1.0.0
node scripts/plugin-pack.mjs official local-models /absolute/path/local-model-packages 1.0.0
```

The public build produces 15 archives. The separate local-model build produces Claude and Antigravity adapters, whose public availability is conditional on provider admission and verification. See [native model adapters](../../plugins/jai/NATIVE-MODELS.md). Both commands produce an inventory and never publish files.

## Packs and Marketplace verification

A `.jaipack` is data. It identifies exact Marketplace package IDs, versions, hashes and publisher identities, selected choices and typed pack-settable values. Packs contain no secrets or executable code and cannot include local packages or nested packs. Starter Pack has seven members. Pro Pack has the same seven plus four additional tools and a Router as listed in its recipe. Both require a separately connected Models plugin.

The Advanced Import Local Plugin action explicitly treats unsigned archives and folders as Local. Import Plugin accepts verified offline Marketplace downloads. Select the package archive, its detached publisher proof, and the signed delegation, index and revocations together. For a pack, include the exact pinned member archives and their proofs. Verified Marketplace installation requires a signed delegation, index, compatible revocation snapshot and detached Ed25519 publisher proof. The package hash and manifest hash must match its index entry. Publisher key rotation requires signed identity continuity. Already installed lineages retain verified predecessor keys when updated. A new app release can pin the current approved publisher key for fresh installations. JAI persists accepted metadata high-water marks separately from install and rollback state. An expired index cannot approve a new package or update. An already approved installed version can remain available offline, with stale metadata shown.

The trust root, index delegation and publisher signing keys have separate responsibilities. Keep the master key and its backups offline, rotate the delegated metadata key by issuing a higher-epoch signed delegation, and keep publisher keys private. Use `plugin-pack.mjs`'s explicit `publisher`, `continuity`, `delegation`, `index` and `revocations` commands on a private signing machine. Always verify every finished artifact and metadata file through the production reader before publication. Use increasing signed sequences for new decisions and for recovery. A compromised master key requires an app update with a new trusted root. Offline devices receive no new revocations until they reconnect. An authorized compromised index signer could introduce a new apparently trusted publisher on a device that has no prior identity record.

## Local execution and recovery

Installed plugins run in separate local processes with the operating-system permissions of the user. The process boundary allows JAI to control its own host RPCs and process lifecycle. A signed package establishes its claimed origin and integrity. Review package behavior, requested capabilities and source before use.

The host owns the installed ledger, verified package directories, per-lineage data, account access and protected credentials. Imports require explicit review. Turning a plugin off retains its data. Removing a pack preserves independently owned members. Updates require a new review. A prior version can be restored while a rollback record remains valid. For a declared data migration, export a `migration.apply` runtime method accepting `{from, to}` and returning `true` after closing all data handles. The host runs it with no reverse services in an isolated copy of the plugin data, records the verified change, and retains the prior bytes for recovery. Rollback refuses to overwrite data that changed after the migration. A successful qualifying Core turn under the new version retires its predecessor. A revoked package cannot be reactivated until an eligible signed restoration and a fresh user approval.

Keep the entire separately owned profile when making a backup. Close all writers first. Do not edit the installed ledger or package directory by hand. If install recovery reports an error, preserve the profile and report the affected package, version and error using synthetic or redacted evidence. See [security reporting](../../SECURITY.md).
