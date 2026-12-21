import type { CatalogEntry, OfflineMarketplaceProof } from "@jai/plugin-api/marketplace";
import {
  artifactPath,
  continuityProofPath,
  publisherProofPath,
} from "@jai/plugin-api/marketplace-paths";
import { downloadArtifact } from "./download.ts";
import { digest } from "./json.ts";

const PROOF_LIMIT = 1024 * 1024;
async function proofBytes(
  origin: URL,
  pathname: string,
  expected: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<Buffer> {
  const url = new URL(pathname, origin);
  if (
    url.origin !== origin.origin ||
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw new Error("Proof request outside configured Marketplace");
  const response = await fetcher(url, { signal, redirect: "error" });
  if (
    !response.ok ||
    !response.body ||
    response.redirected ||
    (response.url && new URL(response.url).origin !== origin.origin)
  )
    throw new Error("Publisher proof download failed");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > PROOF_LIMIT) throw new Error("Publisher proof exceeds size limit");
      chunks.push(Buffer.from(value));
    }
    const bytes = Buffer.concat(chunks, size);
    if (!size || digest(bytes) !== expected) throw new Error("Publisher proof hash mismatch");
    return bytes;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

/** No download occurs until a host asks to prepare an explicit verified entry. */
export async function downloadCatalogEntry(
  origin: URL,
  entry: CatalogEntry,
  metadata: Omit<OfflineMarketplaceProof, "publisherProof">,
  fetcher: typeof fetch,
  signal?: AbortSignal,
) {
  const continuityPath = continuityProofPath(entry);
  const [bytes, publisherProof, continuity] = await Promise.all([
    downloadArtifact(
      origin,
      new URL(artifactPath(entry), origin),
      entry.size,
      entry.sha256,
      fetcher,
      signal,
    ),
    proofBytes(origin, publisherProofPath(entry), entry.proof.sha256, fetcher, signal),
    continuityPath && entry.proof.continuitySha256
      ? proofBytes(origin, continuityPath, entry.proof.continuitySha256, fetcher, signal)
      : undefined,
  ]);
  return { bytes, proof: { ...metadata, publisherProof }, ...(continuity ? { continuity } : {}) };
}
