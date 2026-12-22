// The Electron fuses the build sets. The cookie-encryption fuse: with it on, Chromium encrypts the value of every cookie it writes, with a key it keeps in
// the login Keychain under "<app name> Safe Storage" (for JAI that is `jai-desktop Safe Storage`, the item Electron's safeStorage
// already uses for the saved API keys: no new item). The fuse is a byte inside the Electron Framework binary, so it is flipped in
// the packaged copy after it is copied and before it is signed (flipping breaks the signature).
//
// The other three are turned off, so that the signed app cannot be made to run other code with its identity and macOS permissions:
// RunAsNode (`ELECTRON_RUN_AS_NODE=1` would turn the app into a plain Node), the NODE_OPTIONS environment variable and the
// `--inspect` arguments (which would let another program run code inside it). Turning NODE_OPTIONS off also makes Electron ignore
// NODE_EXTRA_CA_CERTS and remove it from the environment, so a signed test build (JAI_SIGNED_FIXTURE, never the official app),
// which trusts its local HTTPS Marketplace through that variable, keeps that one fuse on. The app needs none of them: plugins run
// in `utilityProcess`.
//
// Shared by `package-mac.mjs`, `release-mac.mjs` (which reads the fuses back) and by the test that flips the cookie fuse on a
// temporary copy of Electron (cookie-encryption-electron.test.mjs), so what the test checks is what the build does. `@electron/fuses` is a devDependency: only the packaging script and tests import it,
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

const expectedFuses = (signedFixture) =>
  new Map([
    [FuseV1Options.RunAsNode, false],
    [COOKIES, true],
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable, signedFixture],
    [FuseV1Options.EnableNodeCliInspectArguments, false],
  ]);
const wanted = (on) => (on ? FuseState.ENABLE : FuseState.DISABLE);

/** Throws unless every fuse in `expected` has its state in `after` and nothing else differs from `before` (two wires as getCurrentFuseWire reads them). */
function checkFuses(before, after, expected) {
  for (const [key, on] of expected)
    if (after[key] !== wanted(on))
      throw new Error(
        `${fuseName(key)} is not ${on ? "on" : "off"} after flipping it (it is ${stateName(after[key])})${key === COOKIES ? ": the build would store cookies in plain text" : ""}.`,
      );
  if (before.version !== after.version)
    throw new Error(`The fuse wire version changed from ${before.version} to ${after.version}.`);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  keys.delete("version");
  for (const key of expected.keys()) keys.delete(String(key));
  for (const key of keys) {
    if (before[key] !== after[key])
      throw new Error(
        `${fuseName(key)} changed from ${stateName(before[key])} to ${stateName(after[key])}: only ${[...expected.keys()].map(fuseName).join(", ")} may change.`,
      );
  }
}

/** Throws unless cookie encryption is on in `after` and nothing else differs from `before`. */
export function checkCookieFuse(before, after) {
  checkFuses(before, after, new Map([[COOKIES, true]]));
}

/**
 * Sets the fuses in `expected` in the Electron app at `app` (a `.app` folder) and reads the fuse wire back: it throws if one of them
 * does not have its state afterwards, if any other fuse changed, or if the flip did not write exactly one fuse wire.
 */
async function setFuses(app, expected, { flip, read, resetAdHocDarwinSignature }) {
  const before = await read(app);
  const flipped = await flip(app, {
    version: FuseVersion.V1,
    ...Object.fromEntries(expected),
    ...(resetAdHocDarwinSignature ? { resetAdHocDarwinSignature: true } : {}),
  });
  // flipFuses returns how many copies of the fuse wire it wrote: a universal Electron has two (one per architecture), and the read
  // below sees only the first, so the other would go unchecked. This build is for one architecture: anything else fails.
  if (flipped !== 1)
    throw new Error(
      `Flipping the fuse changed ${flipped} copies of the fuse wire, not 1 (a universal Electron has two, and only one is read back): this build only checks a single-architecture Electron.`,
    );
  const after = await read(app);
  checkFuses(before, after, expected);
  return { before, after };
}

/**
 * Turns cookie encryption on and changes nothing else. `resetAdHocDarwinSignature` re-signs the app ad hoc after the flip, which
 * only a copy that is going to be run unsigned needs (the test's).
 */
export async function enableCookieEncryption(
  app,
  { flip = flipFuses, read = getCurrentFuseWire, resetAdHocDarwinSignature = false } = {},
) {
  return setFuses(app, new Map([[COOKIES, true]]), { flip, read, resetAdHocDarwinSignature });
}

/** The fuses of a packaged app, set before it is signed. `signedFixture` keeps NODE_OPTIONS on (see the top of this file). */
export async function setPackageFuses(
  app,
  { signedFixture = false, flip = flipFuses, read = getCurrentFuseWire } = {},
) {
  return setFuses(app, expectedFuses(signedFixture), { flip, read });
}

/** Throws unless the app at `app` has exactly the fuses of a release, read without changing anything. */
export async function assertReleaseFuses(app, read = getCurrentFuseWire) {
  const wire = await read(app);
  const wrong = [...expectedFuses(false)]
    .filter(([key, on]) => wire[key] !== wanted(on))
    .map(([key, on]) => `${fuseName(key)} must be ${on ? "on" : "off"} (${stateName(wire[key])})`);
  if (wrong.length) throw new Error(`${app} has the wrong fuses: ${wrong.join(", ")}.`);
}

/** Whether cookie encryption is on in the Electron app at `app`, read without changing anything. */
export async function cookieEncryptionIsOn(app, read = getCurrentFuseWire) {
  return (await read(app))[COOKIES] === FuseState.ENABLE;
}
