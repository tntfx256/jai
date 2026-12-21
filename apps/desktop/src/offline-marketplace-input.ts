import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";
import type { KeyObject } from "node:crypto";
import type {
  CatalogEntry,
  OfflineMarketplaceProof,
  SignedDocument,
} from "@jai/plugin-api/marketplace";
import { parsePack } from "@jai/plugin-store/pack";
import { digest } from "@jai/plugin-store/json";
import { acceptMarketplaceMetadata } from "@jai/plugin-store/verify";
import type { TrustState } from "@jai/plugin-store/trust";

export const MAX_OFFLINE_MEMBERS = 128;
export const MAX_OFFLINE_BYTES = 256 * 1024 * 1024;
const MAX_ARCHIVE = 25 * 1024 * 1024;
const MAX_METADATA = 4 * 1024 * 1024;
const MAX_FILES = 6 + (MAX_OFFLINE_MEMBERS + 1) * 3;
type MetadataName = "delegation" | "index" | "revocations";
type Metadata = Pick<OfflineMarketplaceProof, MetadataName>;
export interface OfflineMember {
  id: string;
  version: string;
  bytes: Uint8Array;
  proof: OfflineMarketplaceProof;
  continuity?: Uint8Array;
}
export interface OfflineBatch {
  members: OfflineMember[];
  pack?: { bytes: Uint8Array; proof?: OfflineMarketplaceProof; continuity?: Uint8Array };
}

const metadataFilename = /^(delegation|index|revocations)(?: \(\d+\))?\.(json|sig)$/i;

function limitFor(filename: string): number {
  const extension = extname(filename).toLowerCase();
  const meta = metadataFilename.exec(basename(filename));
  if (meta) return meta[2].toLowerCase() === "json" ? MAX_METADATA : 64;
  if (extension === ".jaiplugin" || extension === ".jaipack") return MAX_ARCHIVE;
  if (extension === ".sig") return 128; // Ed25519 publisher signature or two-signature continuity.
  throw new Error("Choose only Marketplace archives, metadata and detached signatures.");
}

/** Read the exact selected regular file, without following symlinks or allocating past its checked size. */
async function readSelected(filename: string, limit: number, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  if (!isAbsolute(filename)) throw new Error("Invalid native file selection.");
  const before = await lstat(filename);
  if (!before.isFile() || before.size < 1 || before.size > limit)
    throw new Error("Choose actual Marketplace files within the import size limits.");
  const file = await open(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.dev !== before.dev ||
      info.ino !== before.ino ||
      info.size !== before.size ||
      info.mtimeMs !== before.mtimeMs ||
      info.ctimeMs !== before.ctimeMs
    )
      throw new Error("Selected file changed during import.");
    const bytes = Buffer.alloc(info.size);
    for (let offset = 0; offset < bytes.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        bytes,
        offset,
        Math.min(bytes.length - offset, 1024 * 1024),
        offset,
      );
      if (bytesRead === 0) throw new Error("Selected file changed during import.");
      offset += bytesRead;
    }
    const after = await file.stat();
    const pathAfter = await lstat(filename);
    if (
      after.size !== info.size ||
      after.mtimeMs !== info.mtimeMs ||
      after.ctimeMs !== info.ctimeMs ||
      !pathAfter.isFile() ||
      pathAfter.dev !== info.dev ||
      pathAfter.ino !== info.ino
    )
      throw new Error("Selected file changed during import.");
    signal.throwIfAborted();
    return bytes;
  } finally {
    await file.close();
  }
}

/** The web's ordinary archive, metadata and detached signature downloads form one offline selection.
 * The signed catalog, never filenames or renderer input, decides which package each archive belongs to.
 */
export async function readOfflineMarketplaceFiles(
  files: readonly string[],
  root: KeyObject,
  trust: TrustState,
  now: number,
  signal: AbortSignal,
): Promise<OfflineBatch> {
  if (!files.length || files.length > MAX_FILES || new Set(files).size !== files.length)
    throw new Error("Select one set of Marketplace files.");
  const documents = new Map<string, Buffer>();
  const signatures = new Map<string, Buffer>();
  const archives: { kind: CatalogEntry["kind"]; bytes: Buffer; hash: string }[] = [];
  let total = 0;
  for (const filename of files) {
    const bytes = await readSelected(
      filename,
      Math.min(limitFor(filename), MAX_OFFLINE_BYTES - total),
      signal,
    );
    total += bytes.length;
    const meta = metadataFilename.exec(basename(filename));
    const extension = extname(filename).toLowerCase();
    if (meta) {
      const name = `${meta[1].toLowerCase()}.${meta[2].toLowerCase()}`;
      if (documents.has(name)) throw new Error("Select one matching set of Marketplace metadata.");
      documents.set(name, bytes);
    } else if (extension === ".sig") {
      if (![64, 128].includes(bytes.length))
        throw new Error("Invalid detached Marketplace signature.");
      const hash = digest(bytes);
      if (signatures.has(hash)) throw new Error("Select each Marketplace proof once.");
      signatures.set(hash, bytes);
    } else {
      archives.push({
        kind: extension === ".jaipack" ? "pack" : "plugin",
        bytes,
        hash: digest(bytes),
      });
    }
  }
  if (!archives.length || archives.length > MAX_OFFLINE_MEMBERS + 1)
    throw new Error("Select the plugin or pack archives and their Marketplace proofs.");

  function document(name: MetadataName): SignedDocument {
    const bytes = documents.get(`${name}.json`);
    const signature = documents.get(`${name}.sig`);
    if (!bytes || !signature || signature.length !== 64)
      throw new Error(
        "Select index, delegation and revocations JSON files with all three matching signature files.",
      );
    return { bytes, signature };
  }
  const metadata: Metadata = {
    delegation: document("delegation"),
    index: document("index"),
    revocations: document("revocations"),
  };
  const accepted = acceptMarketplaceMetadata(root, trust, metadata, now);
  const seen = new Set<string>();
  const usedProofs = new Set<string>();
  function proof(hash: string, length: number): Buffer {
    const bytes = signatures.get(hash);
    if (!bytes || bytes.length !== length)
      throw new Error("A matching publisher or continuity signature is missing.");
    usedProofs.add(hash);
    return bytes;
  }
  let pack: OfflineBatch["pack"];
  const members: OfflineMember[] = [];
  for (const archive of archives) {
    signal.throwIfAborted();
    const matching = accepted.index.entries.filter(
      (entry) =>
        entry.kind === archive.kind &&
        entry.size === archive.bytes.length &&
        entry.sha256 === archive.hash,
    );
    if (!matching.length && archive.kind === "pack") {
      const personal = parsePack(archive.bytes);
      if (personal.source !== "personal" || pack)
        throw new Error("A selected pack does not match the signed Marketplace catalog.");
      pack = { bytes: archive.bytes };
      continue;
    }
    if (matching.length !== 1)
      throw new Error("A selected archive does not match the signed Marketplace catalog.");
    const [entry] = matching;
    const identity = `${entry.kind}:${entry.id}`;
    if (seen.has(identity)) throw new Error("Select only one version of each package.");
    seen.add(identity);
    const publisherProof = proof(entry.proof.sha256, 64);
    const continuity = entry.proof.continuitySha256
      ? proof(entry.proof.continuitySha256, 128)
      : undefined;
    const detached = { ...metadata, publisherProof };
    if (entry.kind === "pack") {
      if (pack) throw new Error("Import one Marketplace pack at a time.");
      pack = { bytes: archive.bytes, proof: detached, continuity };
    } else {
      members.push({
        id: entry.id,
        version: entry.version,
        bytes: archive.bytes,
        proof: detached,
        continuity,
      });
    }
  }
  if (members.length < 1 || members.length > MAX_OFFLINE_MEMBERS)
    throw new Error(
      "Download the plugin archives pinned by this pack, with their publisher proofs.",
    );
  if (usedProofs.size !== signatures.size)
    throw new Error("A selected signature does not belong to the chosen Marketplace archives.");
  return { members, ...(pack ? { pack } : {}) };
}
