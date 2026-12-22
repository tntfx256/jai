import type { KeyObject } from "node:crypto";
import { lstat, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
  AgentPluginManifest,
  CatalogEntry,
  JaiPluginManifest,
  PluginPack,
  SignedDocument,
} from "@jai/plugin-api/marketplace";
import {
  artifactPath,
  continuityProofPath,
  metadataPath,
  publisherProofPath,
} from "@jai/plugin-api/marketplace-paths";
import { digest } from "@jai/plugin-store/json";
import { parseAgentPlugin, type AdmissionOptions } from "@jai/plugin-store/manifest";
import { readArchive } from "@jai/plugin-store/archive";
import { validatePackMembers } from "@jai/plugin-store/pack";
import { initializeTrust } from "@jai/plugin-store/trust";
import { acceptMarketplaceMetadata, verifyMarketplaceArtifact } from "@jai/plugin-store/verify";
import { isOfficialPublisher, type OfficialPublisher } from "./official-publisher.ts";
import { siteHeaders, siteRobots } from "./site-headers.ts";

export type Listing = {
  entry: CatalogEntry;
  /** The verified publisher identity is the pinned JAI identity. */
  official: boolean;
} & (
  | { kind: "plugin"; manifest: JaiPluginManifest; standard: AgentPluginManifest }
  | { kind: "pack"; pack: PluginPack }
);
const METADATA_LIMIT = 4 * 1024 * 1024;
const ARTIFACT_LIMIT = 25 * 1024 * 1024;
const PROOF_LIMIT = 1024 * 1024;
const CONDITIONAL = new Set(["jai/claude", "jai/antigravity"]);

/** Release inputs already bear the approved catalog and publisher signatures. This build never creates a release signature. */
export async function buildCatalog(options: {
  input: string;
  output: string;
  root: KeyObject;
  now: number;
  admission: AdmissionOptions;
  mode: "fixture" | "release";
  providerAdmissions?: ReadonlySet<string>;
  /** Without it, no listing is labelled "By JAI". */
  officialPublisher?: OfficialPublisher;
}): Promise<Listing[]> {
  const root = resolve(options.input);
  const target = resolve(options.output);
  if (root === target || target.startsWith(root + "/"))
    throw new Error("Catalogue output must be separate from signed inputs");
  const bytes = new Map<string, Buffer>();
  async function load(path: string, limit: number): Promise<Buffer> {
    if (
      !path.startsWith("/store/v1/") ||
      path.split("/").some((part) => part === ".." || part === ".")
    )
      throw new Error("Invalid catalogue path");
    const existing = bytes.get(path);
    if (existing) return existing;
    const filename = join(root, path.slice(1));
    const state = await lstat(filename);
    if (!state.isFile() || state.isSymbolicLink() || state.size > limit || state.size < 1)
      throw new Error("Invalid signed input file");
    const file = await readFile(filename);
    if (file.length !== state.size) throw new Error("Signed input changed during build");
    bytes.set(path, file);
    return file;
  }
  async function metadata(kind: "delegation" | "index" | "revocations"): Promise<SignedDocument> {
    const body = await load(metadataPath(kind, "json"), METADATA_LIMIT);
    const signature = await load(metadataPath(kind, "sig"), 64);
    if (signature.length !== 64) throw new Error("Invalid detached catalogue signature");
    return { bytes: body, signature };
  }
  const proof = {
    delegation: await metadata("delegation"),
    index: await metadata("index"),
    revocations: await metadata("revocations"),
  };
  const accepted = acceptMarketplaceMetadata(
    options.root,
    initializeTrust(options.root),
    proof,
    options.now,
  );
  const listings: Listing[] = [];
  for (const entry of accepted.index.entries) {
    if (
      options.mode === "release" &&
      CONDITIONAL.has(entry.id) &&
      !options.providerAdmissions?.has(entry.id)
    )
      throw new Error("Provider catalogue admission has not been cleared");
    const payload = await load(artifactPath(entry), ARTIFACT_LIMIT);
    const publisherProof = await load(publisherProofPath(entry), PROOF_LIMIT);
    const continuity = continuityProofPath(entry);
    if (continuity && digest(await load(continuity, PROOF_LIMIT)) !== entry.proof.continuitySha256)
      throw new Error("Continuity proof hash mismatch");
    const verified = await verifyMarketplaceArtifact(
      options.root,
      accepted.state,
      { ...proof, publisherProof },
      entry,
      payload,
      options.now,
      options.admission,
    );
    // Only after verification: the publisher proof ties this identity to these bytes.
    const official = isOfficialPublisher(options.officialPublisher, entry.identity);
    if (verified.kind === "plugin") {
      const standard = parseAgentPlugin((await readArchive(payload)).get("plugin.json")!).manifest;
      listings.push({ kind: "plugin", entry, official, manifest: verified.manifest, standard });
    } else listings.push({ kind: "pack", entry, official, pack: verified.pack });
  }
  for (const listing of listings) {
    if (listing.kind !== "pack") continue;
    const members = listing.pack.members.map((pin) => {
      const found = listings.find(
        (candidate) =>
          candidate.kind === "plugin" &&
          candidate.entry.id === pin.id &&
          candidate.entry.version === pin.version &&
          candidate.entry.sha256 === pin.sha256,
      );
      if (found?.kind !== "plugin")
        throw new Error("Pack member is missing from verified catalogue");
      return found;
    });
    validatePackMembers(listing.pack, members);
  }
  // Never expose a partial catalogue when any verification fails. Copy the exact signed bytes to a new output tree.
  await mkdir(target);
  try {
    for (const [path, body] of bytes) {
      const destination = join(target, path.slice(1));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, body, { flag: "wx" });
    }
    await writeFile(join(target, "_headers"), siteHeaders(options.mode), { flag: "wx" });
    await writeFile(join(target, "robots.txt"), siteRobots(options.mode), { flag: "wx" });
  } catch (error) {
    await rm(target, { recursive: true, force: true });
    throw error;
  }
  return listings;
}
