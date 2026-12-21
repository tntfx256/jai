import { createHash } from "node:crypto";
import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { digestFile, rejectEmbeddedArchive, verifyCleanPayload } from "./artifact-code.mjs";
import { nestedCode } from "./mac-signing.mjs";

// License expressions present in the reviewed desktop artifact. New expressions require review.
const reviewedLicenses = new Set(["MIT", "ISC", "Apache-2.0", "0BSD"]);
const requireLicense = (name, license) => {
  if (!reviewedLicenses.has(license)) throw Error(`Unreviewed license for ${name}`);
};

/** Inventory package metadata and license files in the actual packaged app. */
export async function artifactInventory(
  app,
  { requireRenderer = false, cleanSlate = false, allowFixture = false } = {},
) {
  const root = path.resolve(app, "Contents");
  const files = [];
  const links = [];
  if (!(await lstat(root)).isDirectory())
    throw Error("Expected a real artifact Contents directory");
  const realRoot = await realpath(root);
  if (cleanSlate) await nestedCode(path.resolve(app));
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) files.push(file);
      else if (entry.isSymbolicLink()) {
        const target = await readlink(file);
        const resolved = await realpath(file);
        if (path.isAbsolute(target) || !resolved.startsWith(realRoot + path.sep))
          throw Error(`Artifact link escapes bundle: ${path.relative(root, file)}`);
        links.push({ path: path.relative(root, file), target });
      } else throw Error(`Unexpected artifact entry: ${path.relative(root, file)}`);
    }
  }
  await walk(root);
  files.sort();
  const content = [];
  for (const file of files) {
    const relative = path.relative(root, file);
    if (cleanSlate) {
      await rejectEmbeddedArchive(file, relative);
      if (
        !relative.startsWith("Resources/app/") &&
        /\.(?:[cm]?js|ts|wasm|html|map)$/i.test(relative) &&
        relative !== "Resources/LICENSES.chromium.html"
      )
        throw Error(`Unexpected executable content outside app payload: ${relative}`);
    }
    content.push({
      path: relative,
      sha256: await digestFile(file),
      size: (await lstat(file)).size,
    });
  }
  const code = cleanSlate
    ? await verifyCleanPayload(path.join(root, "Resources/app"), { allowFixture })
    : null;
  const licenses = files.filter((file) =>
    /(?:^|\/)(?:LICEN[CS]E(?:[._-].*)?|COPYING(?:[._-].*)?|COPYRIGHT(?:[._-].*)?|LICENSES\.chromium\.html|NOTICE(?:[._-].*)?|THIRD_PARTY_NOTICES\.md)$/i.test(
      file,
    ),
  );
  const packages = [];
  for (const file of files.filter((name) =>
    /\/node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(name),
  )) {
    const data = JSON.parse(await readFile(file, "utf8"));
    if (typeof data.name !== "string" || typeof data.version !== "string")
      throw Error(`Invalid package metadata: ${file}`);
    const directory = path.dirname(file);
    if (cleanSlate && !path.relative(root, directory).endsWith(`/node_modules/${data.name}`))
      throw Error(
        `Copied package identity does not match its path: ${path.relative(root, directory)}`,
      );
    const notices = licenses.filter((notice) => path.dirname(notice) === directory);
    if (!data.name.startsWith("@jai/") && !data.name.startsWith("@tntfx/jai-")) {
      if (!notices.length) throw Error(`Missing package license: ${data.name}`);
      requireLicense(data.name, data.license);
    }
    packages.push({
      name: data.name,
      version: data.version,
      license: data.license ?? null,
      path: path.relative(root, directory),
      notices: notices.map((notice) => path.relative(root, notice)),
    });
  }
  const assets = [];
  for (const file of licenses)
    assets.push({
      path: path.relative(root, file),
      sha256: createHash("sha256")
        .update(await readFile(file))
        .digest("hex"),
    });
  if (!assets.some((asset) => asset.path.endsWith("THIRD_PARTY_NOTICES.md")))
    throw Error("Missing JAI third-party notices.");
  const rendererManifest = path.join(root, "Resources/app/dist/renderer-licenses/inventory.json");
  const renderer = files.includes(rendererManifest)
    ? JSON.parse(await readFile(rendererManifest, "utf8"))
    : [];
  if (requireRenderer && (!Array.isArray(renderer) || renderer.length === 0))
    throw Error("Missing renderer package notices.");
  for (const entry of renderer) {
    if (!entry.name || !entry.version || !Array.isArray(entry.notices) || !entry.notices.length)
      throw Error("Invalid renderer package notice entry.");
    requireLicense(entry.name, entry.license);
    const directory = path.dirname(rendererManifest);
    for (const notice of entry.notices) {
      const file = path.resolve(directory, notice);
      if (!file.startsWith(`${directory}${path.sep}`) || !licenses.includes(file))
        throw Error(`Missing renderer license: ${entry.name}`);
    }
  }
  let electron = null;
  if (requireRenderer) {
    if (!assets.some(({ path: file }) => /(?:^|\/)LICENSES\.chromium\.html$/.test(file)))
      throw Error("Missing Chromium license notices.");
    if (!assets.some(({ path: file }) => file.endsWith("/LICENSE.jai")))
      throw Error("Missing JAI license.");
    if (!assets.some(({ path: file }) => file.endsWith("/LICENSE.electron")))
      throw Error("Missing Electron license.");
    electron = {
      name: "electron",
      version: (await readFile(path.join(root, "Resources/electron-version"), "utf8")).trim(),
      notices: ["Resources/LICENSE.electron", "Resources/LICENSES.chromium.html"],
    };
  }
  return {
    packages,
    renderer,
    electron,
    licenses: assets,
    content,
    links: links.sort((a, b) => a.path.localeCompare(b.path)),
    code,
  };
}
