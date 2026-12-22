import { createHash } from "node:crypto";
import { readFile, writeFile, access, mkdtemp, rm, copyFile, readdir } from "node:fs/promises";
import { constants } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { execRunner, findReleaseIdentity, nestedCode, signApp } from "./mac-signing.mjs";
import { packageIdentity } from "./app-identity.mjs";
import { assertReleaseFuses } from "./cookie-fuse.mjs";
import { archiveVersion, assertAppVersion } from "./release-version.mjs";
import { artifactInventory } from "./artifact-inventory.mjs";
import { readMarketplaceConfig } from "../src/marketplace-config.ts";

const XCRUN = "/usr/bin/xcrun";
const SPCTL = "/usr/sbin/spctl";
const releaseIdentitySelection = (identity) =>
  typeof identity === "string" &&
  (identity.startsWith("Developer ID Application:") || /^[A-Fa-f0-9]{40}$/.test(identity));

/** Sign already-built code using the shared inventory, then notarize and verify the app. */
export async function releaseMac({ app, identity, notaryProfile, archive, run = execRunner }) {
  if (
    typeof app !== "string" ||
    !app.endsWith(".app") ||
    typeof identity !== "string" ||
    !releaseIdentitySelection(identity) ||
    typeof notaryProfile !== "string" ||
    !notaryProfile.trim() ||
    typeof archive !== "string" ||
    !archive.endsWith(".zip")
  )
    throw new Error(
      "Release requires an app, a Developer ID identity, notary profile and ZIP path.",
    );
  const certificate = await findReleaseIdentity(identity, { run });
  await signApp(app, certificate, {
    bundleId: packageIdentity("", { official: true }).bundle,
    release: true,
    run,
  });
  await run("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, archive]);
  const submission = await run(XCRUN, [
    "notarytool",
    "submit",
    archive,
    "--keychain-profile",
    notaryProfile,
    "--wait",
    "--output-format",
    "json",
  ]);
  let status;
  try {
    status = JSON.parse(submission.stdout).status;
  } catch {
    throw Error("Notary service returned an unreadable result.");
  }
  if (status !== "Accepted") throw Error("Notary service did not accept the app.");
  await run(XCRUN, ["stapler", "staple", app]);
  await run(XCRUN, ["stapler", "validate", app]);
  await run(SPCTL, ["--assess", "--type", "execute", "--verbose", app]);
  // Recreate the distributable after stapling so its app contains the ticket.
  await run("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, archive]);
}

export async function sha256(file) {
  return createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
}

/** Approval covers the exact public trust configuration as well as the frozen source. */
export async function validateReleaseMarketplace(file, rehearsal, expectedHash) {
  const config = readMarketplaceConfig(file, false);
  const hash = await sha256(file);
  if (
    !rehearsal &&
    (config.origin.origin !== "https://jai.tntfx.io" ||
      config.officialPublisher.id !== "jai" ||
      !/^[a-f0-9]{64}$/.test(expectedHash ?? "") ||
      hash !== expectedHash)
  )
    throw new Error(
      "Release requires the approved JAI Marketplace origin, publisher and exact public configuration SHA-256.",
    );
  return hash;
}

/** A clean-slate desktop release cannot contain the in-process compatibility composition or bundled plugin implementations. */
export function assertCleanSlateInventory(inventory) {
  const names = new Set(inventory.packages.map(({ name }) => name));
  const forbidden = [...names].filter(
    (name) =>
      name === "@jai/providers" || name === "@tntfx/jai-core" || /^@jai\/[^/]+-plugin$/.test(name),
  );
  if (forbidden.length)
    throw new Error(
      `Clean Slate release still bundles plugin implementations: ${forbidden.sort().join(", ")}`,
    );
  for (const required of [
    "@jai/core-host",
    "@jai/account-auth",
    "@jai/plugin-store",
    "@jai/plugin-host",
    "@jai/native-shell",
  ])
    if (!names.has(required)) throw new Error(`Clean Slate release is missing ${required}`);
  if (
    !inventory.code ||
    inventory.code.fixture ||
    !Array.isArray(inventory.code.dependencies) ||
    !inventory.content?.length
  )
    throw Error("Clean Slate release requires a production payload and complete code inventory");
}

/** What the app in a release must be, besides its contents: the release's version, and the fuses that keep it from running other code. */
export async function assertReleaseApp(app, release, { read, run } = {}) {
  await assertReleaseFuses(app, read);
  assertAppVersion(app, release, run);
}

/** Round trip the distribution with the same macOS archive tool used to create it. */
export async function verifyReleaseArchive(archive, app, inventory, scratch, release) {
  const extracted = path.join(scratch, "archive-check");
  await execRunner("/usr/bin/ditto", ["-x", "-k", archive, extracted]);
  const entries = await readdir(extracted);
  if (entries.length !== 1 || entries[0] !== path.basename(app))
    throw Error("Release ZIP contains unexpected entries outside the app bundle");
  const unpacked = path.join(extracted, path.basename(app));
  await assertReleaseApp(unpacked, release);
  const archived = await artifactInventory(unpacked, {
    requireRenderer: true,
    cleanSlate: true,
  });
  assertCleanSlateInventory(archived);
  if (
    JSON.stringify(archived.content) !== JSON.stringify(inventory.content) ||
    JSON.stringify(archived.links) !== JSON.stringify(inventory.links)
  )
    throw Error("Release ZIP does not contain the exact final app inventory");
}

async function main() {
  const [mode, arg] = process.argv.slice(2);
  if (!arg || process.argv.length !== 4 || (mode !== "--rehearse" && mode !== "--release"))
    throw Error(
      "Usage: node release-mac.mjs --rehearse APP or ARCHIVE.zip, or --release ARCHIVE.zip",
    );
  if (mode === "--rehearse" && arg.endsWith(".app")) {
    const app = path.resolve(arg);
    if (!app.endsWith(".app")) throw Error("Expected an app bundle.");
    const code = await nestedCode(app);
    if (!code.length) throw Error("No nested Mach-O code found.");
    const inventory = await artifactInventory(app, { requireRenderer: true, cleanSlate: true });
    assertCleanSlateInventory(inventory);
    console.log(JSON.stringify({ app, nestedCode: code, inventory }, null, 2));
    return;
  }
  const rehearsal = mode === "--rehearse";
  // The ZIP's name is where the version comes from: refused before anything is cloned or built.
  const archive = path.resolve(arg);
  const release = archiveVersion(archive);
  const identity = process.env.JAI_RELEASE_SIGN_IDENTITY;
  const notaryProfile = process.env.JAI_NOTARY_PROFILE;
  const source = process.env.JAI_SOURCE_SHA;
  if (
    (!rehearsal && (!releaseIdentitySelection(identity) || !notaryProfile)) ||
    !/^[a-f0-9]{40}$/.test(source ?? "")
  )
    throw Error(
      rehearsal
        ? "Rehearsal requires a ZIP destination and frozen source SHA."
        : "Release requires a ZIP destination, Developer ID signing identity, notary profile and frozen source SHA.",
    );
  const config = process.env.JAI_MARKETPLACE_CONFIG;
  if (!config || !path.isAbsolute(config))
    throw Error("JAI_MARKETPLACE_CONFIG must name an absolute public configuration file.");
  const configHash = await validateReleaseMarketplace(
    config,
    rehearsal,
    process.env.JAI_MARKETPLACE_CONFIG_SHA256,
  );
  for (const output of [archive, `${archive}.sha256`, `${archive}.json`]) {
    if (
      await access(output).then(
        () => true,
        () => false,
      )
    )
      throw Error("Release output already exists.");
  }
  const current = await execRunner("git", ["rev-parse", "HEAD"]);
  const changes = await execRunner("git", ["status", "--porcelain"]);
  if (current.stdout.trim() !== source || changes.stdout.trim())
    throw Error("Release requires a clean checkout of the frozen SHA.");
  const root = (await execRunner("git", ["rev-parse", "--show-toplevel"])).stdout.trim();
  if (archive === root || archive.startsWith(root + path.sep))
    throw Error("Release output must be outside the source checkout.");
  const scratch = await mkdtemp(path.join(tmpdir(), "jai-release-"));
  const created = [];
  try {
    const checkout = path.join(scratch, "source");
    const env = Object.fromEntries(
      ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"]
        .filter((key) => process.env[key] !== undefined)
        .map((key) => [key, process.env[key]]),
    );
    const run = (file, args, cwd, additional = {}) =>
      execFileSync(file, args, {
        cwd,
        env: { ...env, ...additional },
        stdio: "inherit",
        timeout: 900_000,
      });
    run("git", ["clone", "--no-local", "--no-tags", "--no-checkout", root, checkout], scratch);
    run("git", ["checkout", "--detach", source], checkout);
    run("pnpm", ["install", "--frozen-lockfile"], checkout);
    const stagedConfig = path.join(scratch, "marketplace.json");
    await copyFile(config, stagedConfig, constants.COPYFILE_EXCL);
    if (
      (await validateReleaseMarketplace(
        stagedConfig,
        rehearsal,
        process.env.JAI_MARKETPLACE_CONFIG_SHA256,
      )) !== configHash
    )
      throw new Error("Marketplace configuration changed during the release preparation.");
    run("pnpm", ["package:mac"], checkout, {
      JAI_MARKETPLACE_CONFIG: stagedConfig,
      JAI_UNSIGNED_PACKAGE: "1",
      JAI_VERIFY_ARTIFACT_LICENSES: "1",
      JAI_OFFICIAL_PACKAGE: "1",
      JAI_RELEASE_VERSION: release.version,
    });
    const app = path.join(checkout, "release", "JAI.app");
    const stagedArchive = path.join(scratch, "JAI.zip");
    const unsignedInventory = await artifactInventory(app, {
      requireRenderer: true,
      cleanSlate: true,
    });
    assertCleanSlateInventory(unsignedInventory);
    // Before the app is sent for notarization: a wrong fuse or version stops here.
    await assertReleaseApp(app, release);
    if (rehearsal) {
      await nestedCode(app);
      await execRunner("/usr/bin/ditto", ["-c", "-k", "--keepParent", app, stagedArchive]);
    } else {
      await releaseMac({ app, identity, notaryProfile, archive: stagedArchive });
    }
    await assertReleaseApp(app, release);
    const inventory = await artifactInventory(app, { requireRenderer: true, cleanSlate: true });
    assertCleanSlateInventory(inventory);
    if (
      JSON.stringify(unsignedInventory.code.dependencies) !==
      JSON.stringify(inventory.code.dependencies)
    )
      throw Error("Dependency source provenance changed after packaging");
    await verifyReleaseArchive(stagedArchive, app, inventory, scratch, release);
    const checksum = await sha256(stagedArchive);
    await copyFile(stagedArchive, archive, constants.COPYFILE_EXCL);
    created.push(archive);
    await writeFile(`${archive}.sha256`, `${checksum}  ${path.basename(archive)}\n`, {
      flag: "wx",
    });
    created.push(`${archive}.sha256`);
    await writeFile(
      `${archive}.json`,
      JSON.stringify(
        {
          source,
          archive: path.basename(archive),
          archiveSha256: checksum,
          rehearsal,
          marketplaceConfigSha256: configHash,
          inventory,
        },
        null,
        2,
      ) + "\n",
      { flag: "wx" },
    );
    created.push(`${archive}.json`);
  } catch (error) {
    await Promise.all(created.map((output) => rm(output, { force: true })));
    throw error;
  } finally {
    await rm(scratch, { force: true, recursive: true });
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
