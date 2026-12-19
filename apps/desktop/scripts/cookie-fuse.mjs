// The cookie-encryption fuse of Electron. With it on, Chromium encrypts the value of every cookie it writes, with a key it keeps in
// the login Keychain under "<app name> Safe Storage" (for JAI that is `jai-desktop Safe Storage`, the item Electron's safeStorage
// already uses for the saved API keys: no new item). The fuse is a byte inside the Electron Framework binary, so it is flipped in
// the packaged copy after it is copied and before it is signed (flipping breaks the signature).
//
// Shared by `package-mac.mjs` and by the test that flips it on a temporary copy of Electron (cookie-encryption-electron.test.mjs), so
// what the test checks is what the build does. `@electron/fuses` is a devDependency: only the packaging script and tests import it,
// and the packaged app never does.
import {
  FuseState,
  FuseV1Options,
  FuseVersion,
  flipFuses,
  getCurrentFuseWire,
} from "@electron/fuses";

const COOKIES = FuseV1Options.EnableCookieEncryption;
const fuseName = (key) => FuseV1Options[key] ?? `fuse ${key}`;
const stateName = (state) =>
  state === undefined ? "missing" : (FuseState[state] ?? String(state));

/** Throws unless cookie encryption is on in `after` and nothing else differs from `before` (two wires as getCurrentFuseWire reads them). */
export function checkCookieFuse(before, after) {
  if (after[COOKIES] !== FuseState.ENABLE)
    throw new Error(
      `${fuseName(COOKIES)} is not on after flipping it (it is ${stateName(after[COOKIES])}): the build would store cookies in plain text.`,
    );
  if (before.version !== after.version)
    throw new Error(`The fuse wire version changed from ${before.version} to ${after.version}.`);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  keys.delete("version");
  keys.delete(String(COOKIES));
  for (const key of keys) {
    if (before[key] !== after[key])
      throw new Error(
        `${fuseName(key)} changed from ${stateName(before[key])} to ${stateName(after[key])}: only ${fuseName(COOKIES)} may change.`,
      );
  }
}

/**
 * Turns cookie encryption on in the Electron app at `app` (a `.app` folder) and reads the fuse wire back: it throws if the fuse is
 * not on afterwards, if any other fuse changed, or if the flip did not write exactly one fuse wire. `resetAdHocDarwinSignature` re-signs the app ad hoc after the flip, which only a
 * copy that is going to be run unsigned needs (the test's); the build signs right afterwards and leaves it off.
 */
export async function enableCookieEncryption(
  app,
  { flip = flipFuses, read = getCurrentFuseWire, resetAdHocDarwinSignature = false } = {},
) {
  const before = await read(app);
  const flipped = await flip(app, {
    version: FuseVersion.V1,
    [FuseV1Options.EnableCookieEncryption]: true,
    ...(resetAdHocDarwinSignature ? { resetAdHocDarwinSignature: true } : {}),
  });
  // flipFuses returns how many copies of the fuse wire it wrote: a universal Electron has two (one per architecture), and the read
  // below sees only the first, so the other would go unchecked. This build is for one architecture: anything else fails.
  if (flipped !== 1)
    throw new Error(
      `Flipping the fuse changed ${flipped} copies of the fuse wire, not 1 (a universal Electron has two, and only one is read back): this build only checks a single-architecture Electron.`,
    );
  const after = await read(app);
  checkCookieFuse(before, after);
  return { before, after };
}

/** Whether cookie encryption is on in the Electron app at `app`, read without changing anything. */
export async function cookieEncryptionIsOn(app, read = getCurrentFuseWire) {
  return (await read(app))[COOKIES] === FuseState.ENABLE;
}
