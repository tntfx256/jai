import { ARCHIVE_LIMIT } from "./archive.ts";
import { digest } from "./json.ts";

/** Caller supplies the configured store origin and fetch. Redirects never extend that trust boundary. */
export async function downloadArtifact(
  origin: URL,
  url: URL,
  size: number,
  sha256: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (
    origin.origin !== url.origin ||
    url.username ||
    url.password ||
    url.hash ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > ARCHIVE_LIMIT
  )
    throw new Error("Artifact download is outside configured store or size limits");
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))
  )
    throw new Error("Artifact download requires HTTPS");
  const response = await fetcher(url, { signal, redirect: "error" });
  if (
    !response.ok ||
    !response.body ||
    response.redirected ||
    (response.url && new URL(response.url).origin !== origin.origin)
  )
    throw new Error("Artifact download failed");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > size) throw new Error("Artifact download exceeds declared size");
      chunks.push(Buffer.from(value));
    }
    const bytes = Buffer.concat(chunks, total);
    if (bytes.length !== size || digest(bytes) !== sha256)
      throw new Error("Artifact download hash or size mismatch");
    return bytes;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}
