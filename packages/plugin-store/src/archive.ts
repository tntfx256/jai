import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { crc32 } from "node:zlib";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import yazl from "yazl";
import { checkBundle } from "./bundle.ts";
import { digest, parseJson } from "./json.ts";
import { admitManifest, type AdmissionOptions } from "./manifest.ts";
import { archivePath, pathKey } from "./paths.ts";

export const ARCHIVE_LIMIT = 25 * 1024 * 1024;
const FILE_LIMIT = 16 * 1024 * 1024;
const TOTAL_LIMIT = 64 * 1024 * 1024;
const ENTRY_LIMIT = 512;
const EXPANSION_LIMIT = 500;
type Inventory = ReadonlyMap<string, Uint8Array>;

class Paths {
  readonly names = new Map<string, { path: string; directory: boolean; explicit: boolean }>();
  add(path: string, directory: boolean, explicit = true) {
    archivePath(path);
    const key = pathKey(path);
    const known = this.names.get(key);
    if (
      known &&
      (known.path !== path || known.directory !== directory || (known.explicit && explicit))
    )
      throw new Error("Archive path collision");
    this.names.set(key, { path, directory, explicit: explicit || !!known?.explicit });
    const parent = dirname(path);
    if (parent !== ".") this.add(parent, true, false);
    if (this.names.size > ENTRY_LIMIT * 4) throw new Error("Archive has too many paths");
  }
}

function nativeMagic(bytes: Uint8Array): boolean {
  const hex = Buffer.from(bytes.subarray(0, 4)).toString("hex");
  return (
    [
      "7f454c46",
      "feedface",
      "feedfacf",
      "cefaedfe",
      "cffaedfe",
      "cafebabe",
      "bebafeca",
      "cafebabf",
      "bfbafeca",
    ].includes(hex) || hex.startsWith("4d5a")
  );
}

async function boundedStream(stream: AsyncIterable<Uint8Array>, limit: number): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const raw of stream) {
    size += raw.length;
    if (size > limit) throw new Error("Stream exceeds size limit");
    chunks.push(Buffer.from(raw));
  }
  return Buffer.concat(chunks, size);
}

function checkEntry(entry: Entry, directory: boolean) {
  const mode = entry.externalFileAttributes >>> 16;
  const type = mode & 0o170000;
  if (
    entry.externalFileAttributes & 0x400 ||
    (type !== 0 && type !== (directory ? 0o040000 : 0o100000)) ||
    (!directory && mode & 0o7111) ||
    (directory !== !!(entry.externalFileAttributes & 0x10) && type === 0)
  ) {
    throw new Error("Archive contains a link, special or executable entry");
  }
  if (entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod))
    throw new Error("Unsupported archive compression");
  // Only ZIP64 and standard extended timestamp metadata can affect our package interpretation.
  if (entry.extraFields.some(({ id }) => ![0x0001, 0x5455].includes(id)))
    throw new Error("Unsupported archive metadata");
  if (
    entry.uncompressedSize > FILE_LIMIT ||
    entry.uncompressedSize > Math.max(1, entry.compressedSize) * EXPANSION_LIMIT
  )
    throw new Error("Archive entry exceeds size or expansion limit");
  if (directory && (entry.uncompressedSize || entry.compressedSize))
    throw new Error("Directory contains data");
}

async function checkLocalHeader(zip: ZipFile, entry: Entry) {
  const header = await zip.readLocalFileHeaderPromise(entry);
  if (
    !header.fileName.equals(entry.fileNameRaw) ||
    header.compressionMethod !== entry.compressionMethod ||
    header.generalPurposeBitFlag !== entry.generalPurposeBitFlag ||
    (!(entry.generalPurposeBitFlag & 8) &&
      (header.crc32 !== entry.crc32 ||
        header.uncompressedSize !== entry.uncompressedSize ||
        header.compressedSize !== entry.compressedSize))
  )
    throw new Error("Archive headers disagree");
  // Reject unknown local metadata too (Unix extra fields can describe links).
  const extra = header.extraField;
  const seen = new Set<number>();
  if (extra.length > 64) throw new Error("Unsupported local archive metadata");
  for (let offset = 0; offset < extra.length;) {
    if (offset + 4 > extra.length) throw new Error("Malformed local archive metadata");
    const id = extra.readUInt16LE(offset);
    const length = extra.readUInt16LE(offset + 2);
    if (![0x0001, 0x5455].includes(id) || seen.has(id) || offset + 4 + length > extra.length)
      throw new Error("Unsupported local archive metadata");
    seen.add(id);
    offset += 4 + length;
  }
  return [entry.relativeOffsetOfLocalHeader, header.fileDataStart + entry.compressedSize] as const;
}

/** The reader's own errors repeat a file's name, and the name is a stranger's words. */
async function* entriesOf(zip: ZipFile) {
  try {
    yield* zip.eachEntry();
  } catch {
    throw new Error("Archive has an unsafe path or is damaged");
  }
}

/** Read and check the entire bounded archive before any content is written. */
export async function readArchive(bytes: Uint8Array): Promise<Inventory> {
  if (bytes.length > ARCHIVE_LIMIT) throw new Error("Archive exceeds size limit");
  const zip = await yauzl.fromBufferPromise(Buffer.from(bytes), {
    lazyEntries: true,
    strictFileNames: true,
    validateEntrySizes: true,
  });
  const paths = new Paths();
  const files = new Map<string, Uint8Array>();
  const ranges: (readonly [number, number])[] = [];
  let total = 0;
  let compressed = 0;
  try {
    if (zip.entryCount > ENTRY_LIMIT) throw new Error("Archive has too many entries");
    for await (const entry of entriesOf(zip)) {
      const directory = entry.fileName.endsWith("/");
      const path = directory ? entry.fileName.slice(0, -1) : entry.fileName;
      paths.add(path, directory);
      checkEntry(entry, directory);
      ranges.push(await checkLocalHeader(zip, entry));
      total += entry.uncompressedSize;
      compressed += entry.compressedSize;
      if (total > TOTAL_LIMIT || compressed > ARCHIVE_LIMIT)
        throw new Error("Archive aggregate exceeds limit");
      if (directory) continue;
      const stream = await zip.openReadStreamPromise(entry);
      const data = await boundedStream(stream, Math.min(FILE_LIMIT, entry.uncompressedSize));
      if (data.length !== entry.uncompressedSize || crc32(data) !== entry.crc32)
        throw new Error("Archive content does not match metadata");
      files.set(path, data);
    }
    ranges.sort((a, b) => a[0] - b[0]);
    if (ranges.some((range, i) => i > 0 && ranges[i - 1][1] > range[0]))
      throw new Error("Overlapping archive entries");
    for (const { path, directory } of paths.names.values()) {
      if (directory && ![...files.keys()].some((file) => file.startsWith(path + "/")))
        throw new Error("Unexpected empty directory");
    }
    return files;
  } finally {
    if (zip.isOpen) zip.close();
  }
}

const DATA_EXTENSION = /\.(?:md|txt|json|html|css|svg|png|jpe?g|webp|gif|avif|woff2?|ya?ml|csv)$/i;
function validateInventory(files: Inventory, options: AdmissionOptions) {
  const raw = files.get("plugin.json");
  if (!raw) throw new Error("Missing plugin.json");
  const admitted = admitManifest(raw, options);
  const entry = files.get(admitted.manifest.entry);
  if (!entry) throw new Error("Missing plugin entry");
  checkBundle(entry);
  const required = new Set(admitted.manifest.assets);
  for (const [path, bytes] of files) {
    if (nativeMagic(bytes)) throw new Error("Native payload is not supported");
    if (path === "plugin.json" || path === admitted.manifest.entry) continue;
    if (required.delete(path) || path.startsWith("skills/")) {
      if (!DATA_EXTENSION.test(path)) throw new Error("Unexpected executable or asset type");
    } else if (path === "mcp.json") {
      parseJson(bytes);
    } else if (!["LICENSE", "NOTICE", "README.md"].includes(path)) {
      throw new Error("Undeclared archive file");
    }
  }
  if (required.size) throw new Error("Missing declared asset");
  return { ...admitted, manifestSha256: digest(raw) };
}

export async function inspectPlugin(bytes: Uint8Array, options: AdmissionOptions) {
  if (bytes.length > ARCHIVE_LIMIT) throw new Error("Archive exceeds size limit");
  bytes = Buffer.from(bytes);
  const files = await readArchive(bytes);
  return {
    ...validateInventory(files, options),
    sha256: digest(bytes),
    inventory: [...files].map(([path, content]) => ({
      path,
      size: content.length,
      sha256: digest(content),
    })),
  };
}

/** Read a stable copy, rejecting symbolic and hard links and executable files. */
export async function readPluginFolder(folder: string): Promise<Inventory> {
  const root = await realpath(folder);
  if (!(await lstat(folder)).isDirectory())
    throw new Error("Plugin folder must be a real directory");
  const paths = new Paths();
  const files = new Map<string, Uint8Array>();
  let total = 0;
  async function read(directory: string) {
    for (const entry of await readdir(join(root, directory))) {
      const path = directory ? directory + "/" + entry : entry;
      archivePath(path);
      const fullPath = join(root, path);
      const info = await lstat(fullPath);
      paths.add(path, info.isDirectory());
      if ((await realpath(fullPath)) !== fullPath) throw new Error("Plugin folder contains a link");
      if (info.isDirectory()) {
        await read(path);
      } else {
        if (
          !info.isFile() ||
          info.nlink !== 1 ||
          info.mode & 0o7111 ||
          info.size > FILE_LIMIT ||
          total + info.size > TOTAL_LIMIT ||
          files.size >= ENTRY_LIMIT
        )
          throw new Error("Invalid plugin folder file");
        const file = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const opened = await file.stat();
          if (
            opened.ino !== info.ino ||
            opened.dev !== info.dev ||
            opened.size !== info.size ||
            opened.nlink !== 1
          )
            throw new Error("Plugin file changed while opening");
          const data = await boundedStream(file.createReadStream({ autoClose: false }), info.size);
          const after = await file.stat();
          if (
            data.length !== info.size ||
            after.mtimeMs !== opened.mtimeMs ||
            after.ctimeMs !== opened.ctimeMs
          )
            throw new Error("Plugin file changed while reading");
          total += data.length;
          files.set(path, data);
        } finally {
          await file.close();
        }
      }
    }
  }
  await read("");
  return files;
}

/** Deterministically build a package from checked content, then inspect the same bytes as the reader. */
export async function buildPlugin(files: Inventory, options: AdmissionOptions): Promise<Buffer> {
  const paths = new Paths();
  let total = 0;
  if (files.size > ENTRY_LIMIT) throw new Error("Too many files");
  for (const [path, bytes] of files) {
    paths.add(path, false);
    total += bytes.length;
    if (bytes.length > FILE_LIMIT || total > TOTAL_LIMIT) throw new Error("Package exceeds limit");
  }
  validateInventory(files, options);
  const zip = new yazl.ZipFile();
  const output = zip.outputStream as Readable;
  const result = boundedStream(output, ARCHIVE_LIMIT);
  zip.on("error", (error) => output.destroy(error));
  for (const path of [...files.keys()].sort()) {
    zip.addBuffer(Buffer.from(files.get(path)!), path, {
      mtime: new Date("2000-01-01T00:00:00Z"),
      mode: 0o100444,
      compress: false, // deterministic, avoids producer-dependent compression and expansion limits
    });
  }
  zip.end();
  const bytes = await result;
  await inspectPlugin(bytes, options);
  return bytes;
}

/** Validate before writing into a newly created private directory owned by the caller. */
export async function stagePlugin(bytes: Uint8Array, options: AdmissionOptions, parent: string) {
  if (bytes.length > ARCHIVE_LIMIT) throw new Error("Archive exceeds size limit");
  bytes = Buffer.from(bytes);
  const files = await readArchive(bytes);
  const admitted = validateInventory(files, options);
  const root = await realpath(parent);
  const info = await lstat(root);
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.())
    throw new Error("Staging parent must be private and owned by the caller");
  const directory = await mkdtemp(join(root, ".incoming-"));
  try {
    for (const [path, data] of files) {
      const fullPath = join(directory, path);
      await mkdir(dirname(fullPath), { recursive: true, mode: 0o700 });
      await writeFile(fullPath, data, { flag: "wx", mode: 0o600 });
    }
    return { directory, ...admitted, sha256: digest(bytes) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
