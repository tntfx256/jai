import { createHash, type KeyObject } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { digest, parseJson } from "@jai/plugin-store/json";
import type { Listing } from "./catalog.ts";

export interface ReleaseDownload {
  version: string;
  url: string;
  checksumUrl: string;
  sha256: string;
  size: number;
}

/** Bind the website download to the final macOS release tool's output and the same catalog root. */
export async function readReleaseDownload(
  archive: string,
  configFile: string,
  root: KeyObject,
  listings: readonly Listing[],
): Promise<ReleaseDownload> {
  const name = basename(archive);
  const version = /^JAI-v(\d+\.\d+\.\d+(?:-[a-z0-9]+(?:\.[a-z0-9]+)*)?)-mac-arm64\.zip$/.exec(
    name,
  )?.[1];
  const info = await lstat(archive);
  if (!version || !info.isFile() || info.size === 0)
    throw new Error("Expected a final versioned JAI macOS download ZIP");

  const metadata = parseJson(await readFile(archive + ".json"), 16 * 1024 * 1024) as Record<
    string,
    unknown
  >;
  const configBytes = await readFile(configFile);
  const config = parseJson(configBytes, 16 * 1024) as {
    origin?: string;
    rootPublicKey?: string;
    officialPublisher?: { id: string; lineage: string; keyIds: string[] };
  };
  const publisher = config?.officialPublisher;
  const origin = new URL(config?.origin ?? "");
  if (
    metadata?.archive !== name ||
    metadata.rehearsal !== false ||
    typeof metadata.source !== "string" ||
    !/^[a-f0-9]{40}$/.test(metadata.source) ||
    metadata.marketplaceConfigSha256 !== digest(configBytes) ||
    origin.origin !== "https://jai.tntfx.io" ||
    origin.pathname !== "/" ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    config.rootPublicKey !== root.export({ format: "der", type: "spki" }).toString("base64") ||
    publisher?.id !== "jai" ||
    !Array.isArray(publisher.keyIds) ||
    listings.some(
      ({ entry }) =>
        entry.identity.publisherId === "jai" &&
        (entry.identity.lineageId !== publisher.lineage ||
          !publisher.keyIds.includes(entry.identity.keyId)),
    )
  )
    throw new Error("Download must use the verified release Marketplace configuration");

  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  const checksum = await readFile(archive + ".sha256", "utf8");
  if (metadata.archiveSha256 !== sha256 || checksum !== `${sha256}  ${name}\n`)
    throw new Error("Final download checksum does not match the release ZIP");
  const url = `https://github.com/tntfx256/jai/releases/download/v${version}/${name}`;
  return { version, url, checksumUrl: url + ".sha256", sha256, size: info.size };
}
