import { cp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";

async function locatePackage(file) {
  for (
    let directory = path.dirname(file);
    directory !== path.dirname(directory);
    directory = path.dirname(directory)
  ) {
    try {
      const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
      if (manifest.name && manifest.version) return directory;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  throw Error("Could not locate a package manifest for a renderer dependency.");
}

/** Copy upstream notices for the packages that actually contribute to the renderer. */
export async function writeRendererNotices({ desktop, design, metafiles, extraPackages }) {
  const packages = new Set(extraPackages);
  for (const metafile of metafiles) {
    for (const input of Object.keys(metafile.inputs)) {
      if (input.includes("node_modules/"))
        packages.add(await locatePackage(await realpath(path.resolve(design, input))));
    }
  }
  const target = path.join(desktop, "renderer-licenses");
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  const entries = [];
  const missing = [];
  const seen = new Set();
  for (const directory of [...packages].sort()) {
    const { name, version, license } = JSON.parse(
      await readFile(path.join(directory, "package.json"), "utf8"),
    );
    if (name.startsWith("@jai/") || name.startsWith("@tntfx/jai-")) continue;
    const key = `${name}@${version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const upstream = {
      "@headless-tree/core@1.8.1": "headless-tree-1.8.1",
      "@headless-tree/react@1.8.1": "headless-tree-1.8.1",
      "react-remove-scroll-bar@2.3.9": "react-remove-scroll-bar-2.3.9",
    }[key];
    const upstreamLicense = upstream
      ? path.resolve(design, "../../../third_party/renderer", upstream)
      : directory;
    const licenses = (await readdir(upstreamLicense, { withFileTypes: true })).filter(
      (entry) =>
        entry.isFile() && /^(?:LICEN[CS]E|COPYING|NOTICE|COPYRIGHT)(?:[._-].*)?$/i.test(entry.name),
    );
    if (!licenses.some(({ name }) => /^(?:LICEN[CS]E|COPYING)(?:[._-].*)?$/i.test(name))) {
      missing.push(key);
      continue;
    }
    const relative = key.replace(/[^a-zA-Z0-9@._-]/g, "_");
    const folder = path.join(target, relative);
    await mkdir(folder, { recursive: true });
    await Promise.all(
      licenses.map(({ name }) => cp(path.join(upstreamLicense, name), path.join(folder, name))),
    );
    entries.push({
      name,
      version,
      license: license ?? null,
      notices: licenses.map(({ name }) => `${relative}/${name}`).sort(),
    });
  }
  if (missing.length) throw Error(`Missing renderer licenses: ${missing.join(", ")}`);
  entries.sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`));
  await writeFile(path.join(target, "inventory.json"), JSON.stringify(entries, null, 2) + "\n");
  return entries;
}
