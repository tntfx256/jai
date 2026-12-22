# JAI website and Marketplace

`build:site` pre-renders the website from a verified, signed catalog. It copies the exact artifact and metadata bytes used by the desktop installer. It needs no signing key or live service. The output includes local fonts, theme styles, browser-side search, static host header rules and a robots policy.

```sh
pnpm --filter @jai/web build:site fixture <signed-input> <new-output> <root-public-key.pem> 1.0.0
```

The signed input directory contains the `/store/v1/` metadata, detached signatures, archives and publisher proofs. Supply an unused output directory. The build fails before generating the site if a signed package, proof or pack member fails verification. Fixture builds use `noindex` and `nofollow` in the header rules and HTML.

A listing is labelled **By JAI** only when its verified publisher identity matches `official-publisher.json` (publisher ID, lineage and key, with the `ed25519` policy). The publisher name and the package ID prefix do not count. Everything else, and every build without `--official-publisher <file>`, shows **Unverified publisher**. A publisher page or a list row that covers several listings shows By JAI only when all of them match. The label does not mean the code was audited.

The file holds public values only. Keep it in step with `officialPublisher` in the app's Marketplace configuration, which is kept outside this repository. Change it before publishing packages signed with a new publisher key: the website does not accept predecessor keys, although the app does, so until then those packages show Unverified publisher here.

```sh
pnpm --filter @jai/web build:site fixture <signed-input> <new-output> <root-public-key.pem> 1.0.0 --official-publisher <publisher.json>
```

Use `release` with the approved signed catalog after the release admission checks. Native Claude and Antigravity providers require their explicit cleared IDs when included. Legal pages are marked as drafts pending review. To build a release site with a downloadable macOS release, supply the final, versioned ZIP from the notarized release command, its adjacent `.json` and `.sha256` files, and the exact public Marketplace configuration used by that command:

```sh
pnpm --filter @jai/web build:site release <signed-input> <new-output> <root-public-key.pem> 1.0.0 --official-publisher official-publisher.json --download /absolute/path/JAI-v0.1.0-preview.1-mac-arm64.zip /absolute/path/marketplace.json
```

The site checks the ZIP digest against the release checksum and binds the release configuration to the catalog root and JAI publisher. It links to the matching immutable GitHub Release assets, so upload both the ZIP and checksum when publishing. The release ZIP stays outside the static site. Omit `--download` for a release-preparation notice.

```sh
pnpm --filter @jai/web typecheck
pnpm --filter @jai/web test
```

The tests generate temporary Ed25519 keys, sign the launch packages and both packs, build a fixture site and fetch its real static routes over loopback HTTP. No production keys or network services are required. The production host must apply the generated `_headers` file, or equivalent header rules, and serve directory `index.html` files at their trailing-slash URLs.

## Hosting

Cloudflare Pages builds `jai.tntfx.io` from this repository. A merge to `main` that changes the website paths (the Cloudflare build watch paths) deploys it. The build runs `pnpm --filter @jai/web build:production`, which renders the committed signed catalog in `catalog/` into `release/`. `catalog/` holds public files only; signing keys stay outside the repository.

The signed catalog expires, and the build fails once it has. To renew it, sign a new index and revocation list outside the repository, copy `index` and `revocations` (`.json` and `.sig`) into `catalog/store/v1/`, and merge. Never go back to an older catalog sequence: installed apps reject it. The index and revocations last 7 days at most, so renew them weekly (current ones expire 2026-12-29). The delegation in `delegation.json` expires too (the current one on 2027-01-20). Renewing it needs a new index key and a higher epoch, and a new hash in `scripts/secret-fixtures.json`.
