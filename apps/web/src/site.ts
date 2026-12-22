import { createPublicKey } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildCatalog } from "./catalog.ts";
import { parseOfficialPublisher } from "./official-publisher.ts";
import { renderPages } from "./pages.ts";
import { readReleaseDownload } from "./release-download.ts";

type SiteOptions = Parameters<typeof buildCatalog>[0] & {
  download?: { archive: string; config: string };
};
const webRoot = fileURLToPath(new URL("../", import.meta.url)); // identical in src and dist
const repoRoot = resolve(webRoot, "../..");

/** A site is a snapshot of the exact verified catalog and artifacts. Every path is a real static file. */
export async function buildSite(options: SiteOptions) {
  if (options.mode === "fixture" && options.download)
    throw new Error("A public download is release-only");
  const listings = await buildCatalog(options);
  const target = resolve(options.output);
  try {
    const download = options.download
      ? await readReleaseDownload(
          options.download.archive,
          options.download.config,
          options.root,
          listings,
        )
      : undefined;
    const pages = renderPages(listings, options.mode, download);
    for (const [path, html] of pages) {
      const file = join(target, path.slice(1), "index.html");
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, html, { flag: "wx" });
    }
    await cp(join(webRoot, "assets"), join(target, "assets"), {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
    // Without a 404 page, Cloudflare Pages answers a missing URL with the home page and status 200.
    await cp(join(webRoot, "404.html"), join(target, "404.html"), {
      force: false,
      errorOnExist: true,
    });
    // Use the app's existing theme tokens. A light fallback applies before JavaScript resolves the system preference.
    const tokens = await readFile(join(repoRoot, "packages/ui/src/tokens.css"), "utf8");
    await writeFile(
      join(target, "assets/tokens.css"),
      tokens.replace(':root[data-theme="light"]', ':root:not([data-theme="dark"])'),
      { flag: "wx" },
    );
    return { listings, paths: [...pages.keys()] };
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
}

async function main() {
  const [mode, input, output, publicKeyFile, apiVersion, ...rest] = process.argv.slice(2);
  const publisherAt = rest.indexOf("--official-publisher");
  const publisherFile = publisherAt === -1 ? undefined : rest.splice(publisherAt, 2)[1];
  const downloadAt = rest.indexOf("--download");
  const admissions = downloadAt === -1 ? rest : rest.slice(0, downloadAt);
  const archive = rest[downloadAt + 1];
  const config = rest[downloadAt + 2];
  if (
    downloadAt !== -1 &&
    (mode !== "release" || !archive || !config || rest.length !== downloadAt + 3)
  )
    throw new Error("--download requires the final ZIP and Marketplace config in release mode");
  if (
    (mode !== "fixture" && mode !== "release") ||
    !input ||
    !output ||
    !publicKeyFile ||
    !apiVersion ||
    (publisherAt !== -1 && !publisherFile)
  ) {
    throw new Error(
      "Usage: build:site <fixture|release> <signed input directory> <new output directory> <root public key PEM> <API version> [explicit provider admission IDs] [--official-publisher <JSON>] [--download <final ZIP> <Marketplace config>]",
    );
  }
  if (admissions.some((id) => id !== "jai/claude" && id !== "jai/antigravity"))
    throw new Error("Unexpected provider admission ID");
  if (mode !== "release" && admissions.length)
    throw new Error("Provider admissions are release-only");
  const publicKey = await readFile(publicKeyFile, "utf8");
  if (!publicKey.startsWith("-----BEGIN PUBLIC KEY-----"))
    throw new Error("Root verification requires a public key PEM");
  const root = createPublicKey(publicKey);
  const officialPublisher = publisherFile
    ? parseOfficialPublisher(await readFile(publisherFile))
    : undefined;
  const result = await buildSite({
    input,
    output,
    root,
    mode,
    now: Date.now(),
    admission: { apiVersion },
    providerAdmissions: new Set(admissions),
    ...(officialPublisher ? { officialPublisher } : {}),
    ...(downloadAt !== -1 ? { download: { archive: archive!, config: config! } } : {}),
  });
  console.log(
    `Built ${result.paths.length} pages from ${result.listings.length} verified listings.`,
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
