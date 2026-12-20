# Plugin store formats

This package implements the portable Marketplace format readers and cryptographic trust preparation. The host owns authorization, installation, consent, and process lifecycle.

- `manifest.ts` parses the [Agent Plugins 1.0.0 manifest](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json) separately from the stricter JAI namespace admission. JAI rejects multiple accepted aliases, requires the namespace entry and every declared asset, and reports API incompatibility.
- `archive.ts` checks the entire bounded inventory before extraction. The ZIP reader is yauzl, the deterministic writer is yazl, and Acorn checks the bundled module syntax and imports. This is packaging hygiene. Running code has the host process's access to files and network.
- `pack.ts` reads pinned, flat, data-only lists. The caller verifies every member independently before validating the choices and settings.
- `trust.ts` uses the configured master public Ed25519 key. It signs and verifies exact UTF-8 JSON bytes prefixed by `JAI Marketplace v1\0<artifact kind>\0`, where the kind is delegation, index, or revocations and `\0` is a NUL byte. Keys are identified by the lowercase SHA-256 of canonical DER SPKI. Detached signatures are the raw 64-byte Ed25519 output (not base64).
- `verify.ts` checks a package or pack against the full accepted delegation, index and revocations, exact hashes and a selected publisher verifier. Unsupported publisher policies fail closed. Ed25519 is the selected publisher policy.
- `download.ts` accepts a configured origin and injected fetch implementation, bounds the response to its declared size, rejects redirects and verifies its SHA-256.

## Trust state

Every signed document specifies an issue and expiry time in UTC with milliseconds. Issue time allows a 60-second future-clock tolerance. Expiry is strict; delegation validity is capped at 366 days and index and revocations at seven days. A delegation epoch is a monotonically increasing number. A new epoch requires a new everyday key. Delegated index and revocation sequences are scoped to that epoch. Prior accepted revoked everyday keys and explicit package, key and publisher-lineage revocations survive rotation and omission. An explicit newer restore supersedes an earlier revocation for that target. An index requires a revocation snapshot of the same epoch, at least its stated sequence, and matching its digest if exactly that sequence.

Persist each accepted trust transition outside any installer rollback journal. Accept delegation and revocations independently so an unavailable index cannot prevent a revocation from taking effect. Metadata authorizations use current time and exact signed documents. Before commit or activation, reload and compare the durable trust revision, recheck authorization under the lifecycle lock, and reject changed state. Initialize trust only on explicit first setup: deleting the entire trusted state loses rollback history. Revocation omissions fail closed for previously accepted decisions; the first trust source must deliver a complete current revocation snapshot.

Each Ed25519 publisher identity carries a canonical DER SPKI key in base64 and its SHA-256 ID. The signed catalog binds its artifact proof hash. The publisher signs a domain-separated JSON array of kind, ID, version, archive hash, size, manifest hash, display publisher and the full identity tuple. The rotation proof contains the raw 64-byte signatures of both old and new keys over a different domain and the previous identity plus the exact target artifact binding. The index binds the continuity proof hash. The ledger must pin the prior identity; no unsigned or policy-downgrade transition is accepted. Sigstore is not supported.

## Packaging

`node scripts/plugin-pack.mjs plugin <folder> <new output directory> <API version>` creates an archive and inventory. Other commands package a data-only pack or sign a publisher entry, continuity record, delegation, index and revocation documents with an explicitly passed private key file. Artifacts are written only to a new directory. These commands do not publish.

Direct production dependencies are pinned to Acorn 8.19.2, acorn-walk 8.3.5, jsonc-parser 3.3.1, yauzl 3.4.0 and yazl 3.3.1 (MIT), and semver 7.8.6 (ISC). The lockfile also contains their transitive licenses and integrity hashes. Package release dates exceeded the workspace seven-day age policy when added. Audit reported zero known advisories across the lock on 20 December 2026. Source inventories are generated from the workspace lockfile.
