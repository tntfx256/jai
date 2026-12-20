import { createHash } from "node:crypto";
import { readFile, writeFile, access, mkdtemp, rm, copyFile } from "node:fs/promises";
import { constants } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { execRunner, findReleaseIdentity, nestedCode, signApp } from "./mac-signing.mjs";
import { packageIdentity } from "./app-identity.mjs";
import { artifactInventory } from "./artifact-inventory.mjs";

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

async function main() {
  const [mode, arg] = process.argv.slice(2);
  if (!arg || process.argv.length !== 4 || (mode !== "--rehearse" && mode !== "--release"))
    throw Error("Usage: node release-mac.mjs --rehearse APP or --release ARCHIVE.zip");
  if (mode === "--rehearse") {
    const app = path.resolve(arg);
    if (!app.endsWith(".app")) throw Error("Expected an app bundle.");
    const code = await nestedCode(app);
    if (!code.length) throw Error("No nested Mach-O code found.");
    console.log(JSON.stringify({ app, nestedCode: code }, null, 2));
    return;
  }
  const identity = process.env.JAI_RELEASE_SIGN_IDENTITY;
  const notaryProfile = process.env.JAI_NOTARY_PROFILE;
  const source = process.env.JAI_SOURCE_SHA;
  if (!releaseIdentitySelection(identity) || !notaryProfile || !/^[a-f0-9]{40}$/.test(source ?? ""))
    throw Error(
      "Release requires a ZIP destination, Developer ID signing identity, notary profile and frozen source SHA.",
    );
  const archive = path.resolve(arg);
  if (!archive.endsWith(".zip")) throw Error("Expected a ZIP destination.");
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
    run("pnpm", ["package:mac"], checkout, {
      JAI_UNSIGNED_PACKAGE: "1",
      JAI_VERIFY_ARTIFACT_LICENSES: "1",
      JAI_OFFICIAL_PACKAGE: "1",
    });
    const app = path.join(checkout, "release", "JAI.app");
    const stagedArchive = path.join(scratch, "JAI.zip");
    const inventory = await artifactInventory(app, { requireRenderer: true });
    await releaseMac({
      app,
      identity,
      notaryProfile,
      archive: stagedArchive,
    });
    const checksum = await sha256(stagedArchive);
    await copyFile(stagedArchive, archive, constants.COPYFILE_EXCL);
    created.push(archive);
    await writeFile(`${archive}.sha256`, `${checksum}  ${path.basename(archive)}\n`, {
      flag: "wx",
    });
    created.push(`${archive}.sha256`);
    await writeFile(
      `${archive}.json`,
      JSON.stringify({ source, archive: path.basename(archive), inventory }, null, 2) + "\n",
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
