/** Host media capability. The caller authorizes the path before native access. */
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { sniffMagicMime, toolImage, TOOL_IMAGE_LIMITS } from "./media.ts";
import type { NativeImageResult } from "./tool-wire.ts";

export async function inspectToolImage(
  file: string,
  signal: AbortSignal,
  noFollow = false,
): Promise<NativeImageResult> {
  const handle = await fs
    .open(file, constants.O_RDONLY | constants.O_NONBLOCK | (noFollow ? constants.O_NOFOLLOW : 0))
    .catch((error: NodeJS.ErrnoException) => error);
  if (handle instanceof Error)
    return handle.code === "ENOENT" || handle.code === "ENOTDIR"
      ? { status: "missing" }
      : { status: "open-error", code: handle.code ?? "unknown error" };
  let data: Buffer;
  try {
    const stat = await handle.stat();
    if (stat.isDirectory()) return { status: "directory" };
    if (!stat.isFile()) return { status: "special" };
    if (stat.size > TOOL_IMAGE_LIMITS.maxSourceBytes)
      return { status: "too-large", size: stat.size };
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      signal.throwIfAborted();
      bytes += chunk.length;
      if (bytes > TOOL_IMAGE_LIMITS.maxSourceBytes) return { status: "too-large", size: bytes };
      chunks.push(Buffer.from(chunk));
    }
    data = Buffer.concat(chunks, bytes);
  } finally {
    await handle.close();
  }
  signal.throwIfAborted();
  const mime = sniffMagicMime(data);
  if (!mime || mime === "application/pdf")
    return { status: "unsupported", pdf: mime === "application/pdf" };
  const fitted = await toolImage(data, path.basename(file), signal);
  return { status: "ok", ...fitted };
}
