# Rotate the Marketplace index key

The signed delegation says which key may sign the Marketplace index and revocations, and it expires. Installed apps accept a new delegation only with a higher epoch and a new key, signed by the master key. `scripts/rotate-catalog-key.mjs` produces that set. It signs locally and deploys nothing. The weekly renewal of the index and revocations cannot do this.

## Before you start

- Do it about a week before `expiresAt` in `apps/web/catalog/store/v1/delegation.json`, in place of that week's renewal.
- Get the master key. It must be an unencrypted PEM that only you can read (`chmod 600`). Keep it available until step 3 passes.
- Start from the current `main`, after `pnpm install`.

## Steps

1. Run the script. Both new directories must not exist yet, and the key directory must be outside every Git repository.

   ```bash
   node scripts/rotate-catalog-key.mjs /absolute/path/master.pem apps/web/catalog /absolute/path/new-keys /absolute/path/new-catalog
   ```

   It first checks that your catalog equals what `https://jai.tntfx.io` serves. If it does not, update your checkout instead of passing `--offline`, which is for rehearsals only.

   `--days` sets how long the new delegation lasts, from 1 to 366. The default is 30. A longer delegation means using the master key less often. It also means an app that has not yet seen a newer delegation trusts a stolen index key for longer.

2. Back up the new `index.pem`.

3. Build the site from the new catalog into a new directory:

   ```bash
   pnpm --filter @jai/web build:site release /absolute/path/new-catalog /absolute/path/new-site /absolute/path/new-catalog/root-public.pem 1.0.0
   ```

   Then run your weekly renewal tool once with `--offline`, with the new key directory and the new catalog as input and a throwaway output. It must succeed, which shows that the next renewal will work. Discard its output, and take the master key offline again.

4. Open one pull request with:
   - the six files `delegation`, `index` and `revocations` (`.json` and `.sig`) copied from the new catalog into `apps/web/catalog/store/v1/`;
   - the printed `sourceSha256` in place of the old `delegation.json` hash in `scripts/secret-fixtures.json`, without which the secret scan fails;
   - the new dates in `apps/web/README.md`.

5. Just before merging, check that the live delegation, index and revocations are still the ones you started from, which are the ones on `main`. Every line must say `same`. If not, discard the new catalog and keys and start again, or a newer revocation is lost.

   ```bash
   git fetch origin && for f in delegation index revocations; do for e in json sig; do cmp -s <(git show origin/main:apps/web/catalog/store/v1/$f.$e) <(curl -fsS https://jai.tntfx.io/store/v1/$f.$e) && echo "same $f.$e" || echo "DIFFERS $f.$e"; done; done
   ```

6. Merging deploys the site. Ask the owner first.

7. Compare the six live files with the new catalog:

   ```bash
   for f in delegation index revocations; do for e in json sig; do cmp -s /absolute/path/new-catalog/store/v1/$f.$e <(curl -fsS https://jai.tntfx.io/store/v1/$f.$e) && echo "same $f.$e" || echo "DIFFERS $f.$e"; done; done
   ```

   Then refresh the Marketplace in an existing profile and in a clean one. A running app can show an empty Marketplace, and refuse new installs, until its next refresh (up to 3 hours) or a manual one. Installed plugins keep working.

8. Use the new key directory for every later renewal. Delete the old `index.pem` only after step 7. The publisher key does not change.

## If something goes wrong

- Before the merge, delete the new catalog and key directories and run the script again.
- After the merge, never publish the old set again and never a second delegation with the same epoch. Apps that saw the new one reject both. Fix forward by rotating again, which raises the epoch. If the new index key is lost, that is also the fix, with the master key.
- The old key ID stays in `revokedKeyIds` for good.
- Offline Marketplace downloads made before the rotation no longer import in apps that have seen the new delegation. Download them again.
- If the delegation expires before you rotate, new installs, updates and the site build stop. Installed plugins keep working, and rotating still recovers.
