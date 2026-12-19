import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

// License expressions present in the reviewed desktop artifact. New expressions require review.
const reviewedLicenses = new Set(["MIT", "ISC", "Apache-2.0", "0BSD"]);
const requireLicense = (name, license) => {
  if (!reviewedLicenses.has(license)) throw Error(`Unreviewed license for ${name}`);
};

/** Inventory package metadata and license files in the actual packaged app. */
export async function artifactInventory(app, { requireRenderer = false } = {}) {
  const root = path.resolve(app, "Contents");
  const files = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) files.push(file);
    }
  }
  await walk(root);
  files.sort();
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
  return { packages, renderer, electron, licenses: assets };
}
