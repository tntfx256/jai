# JAI website and Marketplace

`build:site` pre-renders the website from a verified, signed catalog. It copies the exact artifact and metadata bytes used by the desktop installer. It needs no signing key or live service. The output includes local fonts, theme styles, browser-side search, static host header rules and a robots policy.

```sh
pnpm --filter @jai/web build:site fixture <signed-input> <new-output> <root-public-key.pem> 1.0.0
```

The signed input directory contains the `/store/v1/` metadata, detached signatures, archives and publisher proofs. Supply an unused output directory. The build fails before generating the site if a signed package, proof or pack member fails verification. Fixture builds use `noindex` and `nofollow` in the header rules and HTML.

Use `release` with the approved signed catalog after the release admission checks. Native Claude and Antigravity providers require their explicit cleared IDs when included. Legal pages are marked as drafts and the download page remains a release-preparation notice until the public release is ready.

```sh
pnpm --filter @jai/web typecheck
pnpm --filter @jai/web test
```

The tests generate temporary Ed25519 keys, sign the launch packages and both packs, build a fixture site and fetch its real static routes over loopback HTTP. No production keys or network services are required. The production host must apply the generated `_headers` file, or equivalent header rules, and serve directory `index.html` files at their trailing-slash URLs.
