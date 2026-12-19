// Signs the packaged JAI.app, for `package-mac.mjs`. Kept apart from it so tests can import this file: package-mac.mjs builds an app.
//
// Why the signature matters. The cookie-encryption fuse (cookie-fuse.mjs) makes the app read the profile-specific Safe Storage item of
// the login Keychain at every launch. The Keychain lets an app keep reading an item after a rebuild only if the new build is signed by
// the same team (a `teamid:` partition). An ad-hoc signature has none, so the Keychain asks again at every rebuild, and so does macOS
// for Full Disk Access. An Apple Development certificate has a Team ID, so JAI is signed with one.
//
// Identity: `JAI_SIGN_IDENTITY` (the name or the SHA-1 of an `Apple Development:` or older `Mac Developer:` certificate: any other is
// refused, since the checks after signing are written for those) or, when that is unset, the one `Apple Development:` identity of
// `security find-identity -v -p codesigning` (metadata only: no key is touched). Several of them and no variable is an error, a
// listed-but-invalid one (no Apple WWDR intermediate, expired) is an error, and none at all signs ad hoc with a warning. The app is
// signed by SHA-1 so two certificates with one name are never ambiguous, with no hardened runtime and no entitlements, and a codesign
// failure (a key that may not be used, a locked keychain) fails the build: it never falls back to ad hoc.
//
// The steps to get the certificate, and the Keychain prompts to expect, are in docs/public/development.md.
import { execFile } from "node:child_process";

export const SECURITY = "/usr/bin/security";
export const CODESIGN = "/usr/bin/codesign";
export const APPLE_DEVELOPMENT = "Apple Development:";
/** The certificate names JAI_SIGN_IDENTITY may pick: Xcode's current kind and the one it made before Xcode 11. */
const ACCEPTED_PREFIXES = [APPLE_DEVELOPMENT, "Mac Developer:"];
const isDevelopmentName = (name) => ACCEPTED_PREFIXES.some((prefix) => name.startsWith(prefix));

/** The real runner: `run(file, args)` resolves to `{ stdout, stderr }` and rejects with the tool's own words. Tests pass a fake. */
export function execRunner(file, args) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve({ stdout, stderr });
        const said = String(stderr || stdout || error.message).trim();
        reject(new Error(`${file.split("/").pop()} failed: ${said}`));
      },
    );
  });
}

// `  1) 0123…(40 hex)… "Apple Development: Name (TEAMID)"`, in the non-`-v` list followed by ` (CSSMERR_TP_CERT_EXPIRED)` for one that
// is not valid. Anything else (the policy line, "1 valid identities found", blank lines) is skipped.
const IDENTITY_LINE = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.*?)"(?:\s*\(([^)]*)\))?\s*$/;

/** The identities in the output of `security find-identity`, once each by SHA-1 (without -v the same one can be listed twice). */
export function parseIdentities(output) {
  const found = new Map();
  for (const line of String(output).split("\n")) {
    const match = IDENTITY_LINE.exec(line.replace(/\r$/, ""));
    if (!match) continue;
    const sha1 = match[1].toUpperCase();
    if (!found.has(sha1)) found.set(sha1, { sha1, name: match[2], problem: match[3] ?? null });
  }
  return [...found.values()];
}

const describe = (identities) =>
  identities.map((i) => `  ${i.sha1}  ${i.name}${i.problem ? ` (${i.problem})` : ""}`).join("\n");

async function listIdentities(run, valid) {
  let result;
  try {
    result = await run(SECURITY, ["find-identity", ...(valid ? ["-v"] : []), "-p", "codesigning"]);
  } catch (error) {
    throw new Error(`Could not list the code signing identities: ${error.message}`);
  }
  return parseIdentities(result.stdout);
}

const NOT_VALID =
  "open Xcode to install the Apple WWDR intermediate certificate (or the certificate has expired). " +
  "The build does not fall back to an ad-hoc signature here: that would ask for the Keychain again at every rebuild.";

/**
 * The identity to sign with, `{ sha1, name }`, or null when there is none (the caller signs ad hoc, loudly). Throws, with what to do,
 * when a choice was asked for and cannot be met or cannot be made.
 */
export async function findIdentity({ env = process.env, run = execRunner } = {}) {
  const wanted = String(env.JAI_SIGN_IDENTITY ?? "").trim();
  const isHash = /^[0-9A-Fa-f]{40}$/.test(wanted);
  const refuse = (what) =>
    new Error(
      `JAI_SIGN_IDENTITY ${what} is not an Apple Development identity. Only a certificate whose name starts with ` +
        `${ACCEPTED_PREFIXES.map((prefix) => `"${prefix}"`).join(" or ")} can be used: the build checks that the signed app's requirement ` +
        `pins that certificate's name and that it carries a Team ID, which no other kind does.`,
    );
  // Refused before anything is listed, and so before the build deletes anything.
  if (wanted && !isHash && !isDevelopmentName(wanted)) throw refuse(`"${wanted}"`);
  const valid = await listIdentities(run, true);
  if (wanted) {
    const matches = (list) =>
      list.filter((i) => (isHash ? i.sha1 === wanted.toUpperCase() : i.name === wanted));
    const hit = matches(valid);
    if (hit.length === 1) {
      if (!isDevelopmentName(hit[0].name)) throw refuse(`${wanted} ("${hit[0].name}")`);
      return { sha1: hit[0].sha1, name: hit[0].name };
    }
    if (hit.length > 1)
      throw new Error(
        `JAI_SIGN_IDENTITY "${wanted}" names ${hit.length} identities; set it to one SHA-1:\n${describe(hit)}`,
      );
    const present = matches(await listIdentities(run, false));
    if (present.length)
      throw new Error(
        `JAI_SIGN_IDENTITY "${wanted}" is in the keychain but is not valid (${present[0].problem ?? "not trusted"}): ${NOT_VALID}`,
      );
    throw new Error(
      `JAI_SIGN_IDENTITY "${wanted}" is not one of the valid code signing identities` +
        (valid.length ? `:\n${describe(valid)}` : " (there are none)."),
    );
  }
  const development = valid.filter((i) => i.name.startsWith(APPLE_DEVELOPMENT));
  if (development.length === 1) return { sha1: development[0].sha1, name: development[0].name };
  if (development.length > 1)
    throw new Error(
      `More than one Apple Development identity: set JAI_SIGN_IDENTITY to the name or SHA-1 of the one to use:\n${describe(development)}`,
    );
  const invalid = (await listIdentities(run, false)).filter((i) =>
    i.name.startsWith(APPLE_DEVELOPMENT),
  );
  if (invalid.length)
    throw new Error(
      `An Apple Development identity is present but not valid:\n${describe(invalid)}\n${NOT_VALID}`,
    );
  return null;
}

const output = (result) => `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
const quoted = (name) => name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

/**
 * Whether a designated requirement pins the certificate's common name. Written as a quoted string, as Apple's requirement dumper prints
 * a name; a name with anything but printable ASCII in it (a Ç, a ğ) may also be printed as `0x` and the hex of its UTF-8 bytes, which
 * is how the dumper prints a string it does not print raw, so that form is accepted for those names and no other.
 */
export function pinsCertificateName(requirement, name) {
  if (requirement.includes(`certificate leaf[subject.CN] = "${quoted(name)}"`)) return true;
  if (/^[\x20-\x7e]*$/.test(name)) return false;
  const hex = Buffer.from(name, "utf8").toString("hex");
  return new RegExp(`certificate leaf\\[subject\\.CN\\] = 0x${hex}(?![0-9a-f])`, "i").test(
    requirement,
  );
}

/**
 * Checks the signature of a build signed with `identity`: the designated requirement is anchored at Apple and pins the certificate's
 * common name (an Apple Development requirement names no Team ID or OU) and holds no cdhash, which would change at every build; the
 * Team ID, which the Keychain partition is made from, is set; and the whole bundle verifies. Returns the Team ID.
 */
export async function checkSignature(app, identity, { run = execRunner } = {}) {
  const requirement = /^designated => (.*)$/m.exec(
    output(await run(CODESIGN, ["-d", "-r-", app])),
  )?.[1];
  if (!requirement)
    throw new Error("codesign printed no designated requirement for the signed app.");
  const pinned = `certificate leaf[subject.CN] = "${quoted(identity.name)}"`;
  if (
    !requirement.includes("anchor apple generic") ||
    !pinsCertificateName(requirement, identity.name) ||
    /cdhash/.test(requirement)
  )
    throw new Error(
      `The designated requirement of the signed app is not the stable one (anchor apple generic, ${pinned}, no cdhash): ${requirement}`,
    );
  const team = /^TeamIdentifier=(.*)$/m
    .exec(output(await run(CODESIGN, ["-dv", app])))?.[1]
    ?.trim();
  if (!team || team === "not set")
    throw new Error(
      `The signed app has no Team ID (TeamIdentifier is ${team ? `"${team}"` : "missing"}): the Keychain would ask again at every rebuild.`,
    );
  await run(CODESIGN, ["--verify", "--deep", "--strict", app]);
  return team;
}

/**
 * Signs `app` with `identity`, or ad hoc when it is null, and checks the result. Any codesign failure throws. Logs through `log.log`
 * and `log.warn`.
 */
/**
 * Signs one helper program inside the app (dictation's speech-helper, the wake helper's programs) with the app's identity, or ad hoc when
 * there is none. `identifier` names its signing identifier, which is otherwise the file's name.
 */
export async function signHelper(file, identity, { run = execRunner, identifier } = {}) {
  await run(CODESIGN, [
    "--force",
    ...(identity ? ["--timestamp=none", "--sign", identity.sha1] : ["--sign", "-"]),
    ...(identifier ? ["--identifier", identifier] : []),
    file,
  ]);
  await run(CODESIGN, ["--verify", "--strict", file]);
}

export async function signApp(app, identity, { run = execRunner, log = console } = {}) {
  if (!identity) {
    log.warn(
      [
        "",
        "!! No Apple Development signing identity was found: signing AD HOC.",
        "!! The cookie-encryption fuse is on, so macOS may ask for the application’s Safe Storage Keychain item again on the first launch",
        "!! of a rebuild, and Full Disk Access may need to be granted again. To use stable development signing, create a certificate (Xcode > Settings >",
        "!! Accounts > Manage Certificates > + > Apple Development): see docs/public/development.md.",
        "",
      ].join("\n"),
    );
    await run(CODESIGN, ["--force", "--deep", "--sign", "-", app]);
    await run(CODESIGN, ["--verify", "--deep", "--strict", app]);
    return { adhoc: true };
  }
  log.log(`Signing with ${identity.name} (${identity.sha1})`);
  await run(CODESIGN, ["--force", "--deep", "--timestamp=none", "--sign", identity.sha1, app]);
  const team = await checkSignature(app, identity, { run });
  log.log(
    `Signed: team ${team}, a designated requirement that names the certificate and no build hash.`,
  );
  return { adhoc: false, team };
}
