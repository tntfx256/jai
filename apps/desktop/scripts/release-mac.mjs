import { createHash } from "node:crypto";
import {
  readFile,
  readdir,
  open,
  writeFile,
  access,
  mkdtemp,
  rm,
  copyFile,
} from "node:fs/promises";
import { constants } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { execRunner } from "./mac-signing.mjs";
import { artifactInventory } from "./artifact-inventory.mjs";

const CODESIGN = "/usr/bin/codesign";
const XCRUN = "/usr/bin/xcrun";
const SPCTL = "/usr/sbin/spctl";

/** Sign already-built nested code in caller-supplied inside-out order, then notarize and verify the app. */
export async function releaseMac({
  app,
  nestedCode,
  identity,
  notaryProfile,
  archive,
  entitlements,
  run = execRunner,
}) {
  if (
    typeof app !== "string" ||
    !app.endsWith(".app") ||
    !Array.isArray(nestedCode) ||
    nestedCode.length === 0 ||
    nestedCode.some(
      (entry) =>
        typeof entry !== "string" ||
        !entry.startsWith(`${app}/`) ||
        path.normalize(entry) !== entry,
    ) ||
    new Set(nestedCode).size !== nestedCode.length ||
    typeof identity !== "string" ||
    !identity.startsWith("Developer ID Application:") ||
    typeof notaryProfile !== "string" ||
    !notaryProfile.trim() ||
    typeof archive !== "string" ||
    !archive.endsWith(".zip")
  )
    throw new Error(
      "Release requires an app, its nested code, a Developer ID identity, notary profile and ZIP path.",
    );
  for (const file of nestedCode) {
    await run(CODESIGN, [
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--sign",
      identity,
      ...(entitlements && file.endsWith(".app") ? ["--entitlements", entitlements] : []),
      file,
    ]);
    await run(CODESIGN, ["--verify", "--strict", file]);
  }
  await run(CODESIGN, [
    "--force",
    "--options",
    "runtime",
    "--timestamp",
    "--sign",
    identity,
    ...(entitlements ? ["--entitlements", entitlements] : []),
    app,
  ]);
  await run(CODESIGN, ["--verify", "--deep", "--strict", app]);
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

/** Discover Mach-O files and nested bundles without following symlinks. Sign children first. */
export async function nestedCode(app) {
  const found = [];
  const magic = new Set([
    "feedface",
    "cefaedfe",
    "feedfacf",
    "cffaedfe",
    "cafebabe",
    "bebafeca",
    "cafebabf",
    "bfbafeca",
  ]);
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(file);
        if (/\.(?:app|framework|xpc|bundle|plugin)$/.test(entry.name)) found.push(file);
      } else if (entry.isFile()) {
        const handle = await open(file, "r");
        try {
          const bytes = Buffer.alloc(4);
          const { bytesRead } = await handle.read(bytes, 0, 4, 0);
          if (bytesRead === 4 && magic.has(bytes.toString("hex"))) found.push(file);
        } finally {
          await handle.close();
        }
      }
    }
  }
  await walk(path.join(app, "Contents"));
  return found;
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
  if (
    !identity?.startsWith("Developer ID Application:") ||
    !notaryProfile ||
    !/^[a-f0-9]{40}$/.test(source ?? "")
  )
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
    const code = await nestedCode(app);
    const entitlements = path.join(checkout, "apps/desktop/scripts/release-entitlements.plist");
    await releaseMac({
      app,
      nestedCode: code,
      identity,
      notaryProfile,
      archive: stagedArchive,
      entitlements,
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
