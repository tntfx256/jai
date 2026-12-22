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
// signed by SHA-1 so two certificates with one name are never ambiguous, with hardened runtime and per-executable entitlements.
// A signing failure (a key that may not be used, a locked keychain) fails the build: it never falls back to ad hoc.
//
// The steps to get the certificate, and the Keychain prompts to expect, are in docs/public/developers/development.md.
import { execFile } from "node:child_process";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";

export const SECURITY = "/usr/bin/security";
export const CODESIGN = "/usr/bin/codesign";
export const APPLE_DEVELOPMENT = "Apple Development:";
/** The certificate names JAI_SIGN_IDENTITY may pick: Xcode's current kind and the one it made before Xcode 11. */
const ACCEPTED_PREFIXES = [APPLE_DEVELOPMENT, "Mac Developer:"];
const isDevelopmentName = (name) => ACCEPTED_PREFIXES.some((prefix) => name.startsWith(prefix));

/** The real runner: `run(file, args)` resolves to `{ stdout, stderr }` and rejects with the tool's own words. Tests pass a fake. */
export function execRunner(file, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve({ stdout, stderr });
        const said = String(stderr || stdout || error.message).trim();
        reject(new Error(`${file.split("/").pop()} failed: ${said}`));
      },
    );
    if (input !== undefined) child.stdin.end(input);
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

const DEVELOPER_ID = "Developer ID Application:";

/** Release uses a single explicitly selected, valid Developer ID Application certificate. */
export async function findReleaseIdentity(wanted, { run = execRunner } = {}) {
  if (
    typeof wanted !== "string" ||
    (!wanted.startsWith(DEVELOPER_ID) && !/^[A-Fa-f0-9]{40}$/.test(wanted))
  )
    throw Error("Release requires a Developer ID Application identity.");
  const matches = (await listIdentities(run, true)).filter(
    (identity) =>
      identity.name.startsWith(DEVELOPER_ID) &&
      (identity.name === wanted || identity.sha1 === wanted.toUpperCase()),
  );
  if (matches.length !== 1)
    throw Error(
      "Release requires one valid Developer ID Application identity. Select an unambiguous SHA-1 if names coincide.",
    );
  return { sha1: matches[0].sha1, name: matches[0].name };
}

// The code shipped by the pinned Electron distribution and JAI's native helpers. A new executable,
// library or bundle requires an explicit inventory change, including its entitlement assignment.
export const helperSuffixes = new Map([
  ["Electron Helper.app", "helper"],
  ["Electron Helper (GPU).app", "helper.gpu"],
  ["Electron Helper (Plugin).app", "helper.plugin"],
  ["Electron Helper (Renderer).app", "helper.renderer"],
]);
const CONTENTS = "Contents";
const FRAMEWORKS = `${CONTENTS}/Frameworks`;
const RESOURCES = `${CONTENTS}/Resources/app`;
const frameworks = ["Electron Framework", "Mantle", "ReactiveObjC", "Squirrel"];
const nativeHelpers = ["speech-helper", "reminders-helper", "file-move"];
const machOMagic = new Set([
  "feedface",
  "cefaedfe",
  "feedfacf",
  "cffaedfe",
  "cafebabe",
  "bebafeca",
  "cafebabf",
  "bfbafeca",
]);

const JIT = "com.apple.security.cs.allow-jit";
const AUDIO = "com.apple.security.device.audio-input";
const EVENTS = "com.apple.security.automation.apple-events";
const entitlements = {
  main: { file: "release-entitlements.plist", keys: [JIT, AUDIO, EVENTS] },
  jit: { file: "helper-entitlements.plist", keys: [JIT] },
  speech: { file: "speech-entitlements.plist", keys: [AUDIO] },
};

/** Inventory of approved bundle targets, their executable paths, and standalone native code. */
function codeLayout() {
  const bundles = new Map();
  const binaries = new Map();
  const links = new Map();
  const bundle = (relative, executable, options = {}) => {
    bundles.set(relative, options);
    binaries.set(executable, { primary: true });
  };
  bundle("", `${CONTENTS}/MacOS/Electron`, { entitlement: "main" });
  for (const [helper, suffix] of helperSuffixes) {
    const relative = `${FRAMEWORKS}/${helper}`;
    bundle(relative, `${relative}/Contents/MacOS/${helper.slice(0, -4)}`, {
      suffix,
      ...(suffix === "helper" || suffix === "helper.renderer" ? { entitlement: "jit" } : {}),
    });
  }
  for (const framework of frameworks) {
    const relative = `${FRAMEWORKS}/${framework}.framework`;
    bundle(relative, `${relative}/Versions/A/${framework}`);
    links.set(`${relative}/Versions/Current`, "A");
    for (const item of [
      framework,
      "Resources",
      ...(framework === "Electron Framework" ? ["Libraries", "Helpers"] : []),
    ])
      links.set(`${relative}/${item}`, `Versions/Current/${item}`);
  }
  const electron = `${FRAMEWORKS}/Electron Framework.framework/Versions/A`;
  for (const file of [
    "Libraries/libffmpeg.dylib",
    "Libraries/libvk_swiftshader.dylib",
    "Helpers/app_shim_loader",
    "Helpers/chrome_crashpad_handler",
  ])
    binaries.set(`${electron}/${file}`, {});
  binaries.set(`${FRAMEWORKS}/Squirrel.framework/Versions/A/Resources/ShipIt`, {});
  for (const helper of nativeHelpers)
    binaries.set(
      `${RESOURCES}/dist/${helper}`,
      helper === "speech-helper" ? { entitlement: "speech" } : {},
    );
  const pty = `${RESOURCES}/node_modules/node-pty/prebuilds`;
  for (const arch of ["darwin-arm64", "darwin-x64"])
    for (const file of ["pty.node", "spawn-helper"])
      binaries.set(`${pty}/${arch}/${file}`, { optional: true });
  return { bundles, binaries, links, pty };
}

async function isMachO(file) {
  const handle = await open(file, "r");
  try {
    const bytes = Buffer.alloc(4);
    const { bytesRead } = await handle.read(bytes, 0, 4, 0);
    return bytesRead === 4 && machOMagic.has(bytes.toString("hex"));
  } finally {
    await handle.close();
  }
}

/** Validate the entire bundle before signing anything, and return one inside-out target per code object.
 * Bundle signatures cover their own primary executable. Only other Mach-O files are separate targets.
 */
async function signingInventory(app) {
  if (
    typeof app !== "string" ||
    !app.endsWith(".app") ||
    !path.isAbsolute(app) ||
    path.normalize(app) !== app
  )
    throw Error("Expected an absolute, normalized app bundle path.");
  if (!(await lstat(app)).isDirectory()) throw Error("Expected a real app directory.");
  const { bundles, binaries, links, pty } = codeLayout();
  const seen = new Set();
  const targets = [];
  async function walk(relative) {
    const directory = path.join(app, relative);
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const rel = path.join(relative, entry.name);
      const file = path.join(app, rel);
      // Known framework aliases are part of the distribution. Never traverse any link.
      if (entry.isSymbolicLink()) {
        if (!links.has(rel) || (await readlink(file)) !== links.get(rel))
          throw Error(`Unexpected symlink in app: ${rel}`);
        seen.add(rel);
      } else if (entry.isDirectory()) {
        if (/\.(?:app|framework|xpc|bundle|plugin)$/.test(entry.name) && !bundles.has(rel))
          throw Error(`Unexpected nested code bundle: ${rel}`);
        await walk(rel);
        if (bundles.has(rel)) {
          seen.add(rel);
          targets.push({ file, ...bundles.get(rel) });
        }
      } else if (entry.isFile()) {
        const expected = binaries.get(rel);
        if (!(await isMachO(file))) {
          if (expected || /\.(?:node|dylib)$/.test(entry.name))
            throw Error(`Expected Mach-O code: ${rel}`);
          continue;
        }
        if (!expected) throw Error(`Unexpected Mach-O code: ${rel}`);
        if ((await lstat(file)).nlink !== 1) throw Error(`Unexpected hard-linked code: ${rel}`);
        seen.add(rel);
        if (!expected.primary) targets.push({ file, ...expected });
      } else throw Error(`Unexpected file type in app: ${rel}`);
    }
  }
  await walk("");
  for (const [relative, expected] of [...bundles, ...binaries, ...links]) {
    if (relative && !expected.optional && !seen.has(relative))
      throw Error(`Missing packaged code or link: ${relative}`);
  }
  // Check the aliases only after walking the real directory tree and rejecting all other links.
  const root = await realpath(app);
  for (const [relative, destination] of links) {
    const expected = path
      .resolve(root, path.dirname(relative), destination)
      .replace(/\/Versions\/Current\//, "/Versions/A/");
    if ((await realpath(path.join(root, relative))) !== expected)
      throw Error(`Unexpected framework alias: ${relative}`);
  }
  let ptyPresent = false;
  for (const arch of ["darwin-arm64", "darwin-x64"]) {
    const node = seen.has(`${pty}/${arch}/pty.node`);
    const spawn = seen.has(`${pty}/${arch}/spawn-helper`);
    if (node !== spawn) throw Error(`Incomplete node-pty prebuild for ${arch}.`);
    ptyPresent ||= node;
  }
  if (!ptyPresent) throw Error("Missing node-pty macOS prebuilds.");
  targets.push({ file: app, ...bundles.get("") });
  return targets;
}

/** Used by the release rehearsal to display the exact nested targets that will be signed. */
export async function nestedCode(app) {
  return (await signingInventory(app)).slice(0, -1).map(({ file }) => file);
}

function releaseTeam(identity) {
  const team = /\(([A-Z0-9]{10})\)$/.exec(identity.name)?.[1];
  if (!team) throw Error("Developer ID Application certificate name must identify its team.");
  return team;
}

/** Inspect the signed identity and the designated requirement. A stable app identifier is checked
 * for the app and each Electron helper. Development pins the certificate CN; Developer ID pins
 * the team and the Apple Developer ID certificate category.
 */
export async function checkSignature(
  app,
  identity,
  { run = execRunner, bundleId, release = false, deep = true } = {},
) {
  if (bundleId || deep) {
    const requirement = /^designated => (.*)$/m.exec(
      output(await run(CODESIGN, ["-d", "-r-", app])),
    )?.[1];
    if (!requirement) throw Error(`codesign printed no designated requirement for ${app}.`);
    const stable = requirement.includes("anchor apple generic") && !/cdhash/.test(requirement);
    const pins = (field, value) => {
      const words = requirement.split(/\s+/);
      return (
        requirement.includes(`${field} "${quoted(value)}"`) ||
        words.some(
          (word, i) =>
            word === value && words.slice(i - field.split(" ").length, i).join(" ") === field,
        )
      );
    };
    const identityPinned = release
      ? pins("certificate leaf[subject.OU] =", releaseTeam(identity)) &&
        requirement.includes("certificate 1[field.1.2.840.113635.100.6.2.6]") &&
        requirement.includes("certificate leaf[field.1.2.840.113635.100.6.1.13]")
      : pinsCertificateName(requirement, identity.name);
    if (!stable || !identityPinned || (bundleId && !pins("identifier", bundleId)))
      throw Error(`The designated requirement of ${app} is not the stable one: ${requirement}`);
  }
  const info = output(await run(CODESIGN, ["-dv", "--verbose=4", app]));
  const team = /^TeamIdentifier=(.*)$/m.exec(info)?.[1]?.trim();
  if (!team || team === "not set") throw Error(`The signed app has no Team ID: ${app}`);
  if (release && team !== releaseTeam(identity)) throw Error(`Wrong Developer ID team: ${app}`);
  if (bundleId && /^Identifier=(.*)$/m.exec(info)?.[1]?.trim() !== bundleId)
    throw Error(`Wrong signed bundle identifier: ${app}`);
  if (!/^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/m.test(info))
    throw Error(`Hardened runtime is missing: ${app}`);
  if (/^Authority=(.*)$/m.exec(info)?.[1]?.trim() !== identity.name)
    throw Error(`Wrong signing certificate: ${app}`);
  if (release && !/^Timestamp=.+$/m.test(info)) throw Error(`Secure timestamp is missing: ${app}`);
  await run(CODESIGN, ["--verify", ...(deep ? ["--deep"] : []), "--strict", "--verbose=2", app]);
  return team;
}

async function checkEntitlements(file, policy, run) {
  // codesign prints the property list to stdout, metadata to stderr. plutil handles plist decoding.
  const display = await run(CODESIGN, ["-d", "--entitlements", ":-", file]);
  const xml = display.stdout?.trim();
  const actual = xml
    ? JSON.parse(
        (await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], { input: xml }))
          .stdout,
      )
    : {};
  const expected = Object.fromEntries((policy?.keys ?? []).map((key) => [key, true]));
  const keys = Object.keys(actual).sort();
  if (
    JSON.stringify(keys) !== JSON.stringify(Object.keys(expected).sort()) ||
    keys.some((key) => actual[key] !== true)
  )
    throw Error(`Unexpected entitlements: ${file}`);
}

/** Shared inside-out signer for development, forks and release. Every nested native binary and
 * bundle is verified before the outer signature. Ad hoc remains a visibly marked local fallback.
 */
export async function signApp(
  app,
  identity,
  { bundleId, release = false, run = execRunner, log = console } = {},
) {
  if (!bundleId || !/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(bundleId))
    throw Error("Expected a stable bundle identifier.");
  if (
    identity &&
    (!/^[A-Fa-f0-9]{40}$/.test(identity.sha1) ||
      (release ? !identity.name.startsWith(DEVELOPER_ID) : !isDevelopmentName(identity.name)))
  )
    throw Error("Invalid signing identity for this build.");
  if (!identity && release) throw Error("Release requires a Developer ID Application identity.");
  if (release) releaseTeam(identity);
  const targets = await signingInventory(app);
  if (!identity)
    log.warn(
      "No Apple Development identity: signing AD HOC for local development. The Safe Storage Keychain item may prompt again after a rebuild. See docs/public/developers/development.md.",
    );
  else log.log(`Signing with ${identity.name} (${identity.sha1})`);
  let team;
  for (const target of targets) {
    const main = target.file === app;
    const id = main ? bundleId : target.suffix ? `${bundleId}.${target.suffix}` : undefined;
    const policy = entitlements[target.entitlement];
    await run(CODESIGN, [
      "--force",
      ...(identity ? ["--options", "runtime", release ? "--timestamp" : "--timestamp=none"] : []),
      "--sign",
      identity?.sha1 ?? "-",
      ...(policy ? ["--entitlements", path.join(import.meta.dirname, policy.file)] : []),
      target.file,
    ]);
    if (identity) {
      const signedTeam = await checkSignature(target.file, identity, {
        run,
        bundleId: id,
        release,
        deep: main,
      });
      if (team && signedTeam !== team) throw Error(`Mixed signing teams: ${target.file}`);
      team = signedTeam;
    } else {
      await run(CODESIGN, [
        "--verify",
        ...(main ? ["--deep"] : []),
        "--strict",
        "--verbose=2",
        target.file,
      ]);
    }
    await checkEntitlements(target.file, policy, run);
  }
  if (!identity) return { adhoc: true };
  log.log(`Signed hardened runtime: team ${team}.`);
  return { adhoc: false, team };
}
