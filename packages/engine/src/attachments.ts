import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  AttachmentKind,
  AttachmentStatus,
  AttachmentSummary,
} from "@jai/plugin-api/contracts";
import {
  classifyAttachment,
  estimateMediaTokens,
  MEDIA_LIMITS,
  normalizeImageBuffer,
  sanitizeFilename,
  type SipsRunnerOptions,
} from "@jai/plugin-api/media";
import { PdfExtractor, type PdfExtractResult } from "./pdf.ts";

const OWNER_FILE = ".jai-attachments-owner";
const SHA256_RE = /^[a-f0-9]{64}$/;
const SUMMARY_COLUMNS =
  "id, kind, filename, mime_type, byte_size, width, height, page_count, estimated_tokens, status, error";

/** A name APFS takes (255 UTF-16 units), its extension kept. */
function fittedName(name: string): string {
  if (name.length <= 255) return name;
  const extension = /\.[^.\s]{1,16}$/.exec(name)?.[0] ?? "";
  const base = name.slice(0, 255 - extension.length);
  // Not half of a character.
  return base.replace(/[\ud800-\udbff]$/, "") + extension;
}

export interface AttachmentStoreOptions {
  root?: string | null;
  /** Where the bytes live when `root` is null: a map, memory by default (see the engine's `attachmentBlobs`). */
  blobs?: Map<string, Buffer>;
  dbPath?: string;
  pdfExtractor?: PdfExtractor | null;
  sips?: SipsRunnerOptions;
}

export interface IngestAttachmentInput {
  chatId: string;
  filename: string;
  bytes: Uint8Array | Buffer;
  mimeTypeHint?: string;
  isDraft?: boolean;
  onUpdate?: (chatId: string) => void;
}

export interface AttachmentRepairReport {
  removedTmp: string[];
  removedBlobs: string[];
  removedBlobRows: string[];
  stuckProcessingIds: string[];
  errors: string[];
}

function lstatOrNull(file: string) {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function readRegular(file: string): string | null {
  const st = lstatOrNull(file);
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${file} is a link or not a regular file; JAI leaves it alone.`);
  }
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function toSummary(row: any): AttachmentSummary {
  const summary: AttachmentSummary = {
    id: String(row.id),
    kind: row.kind as AttachmentKind,
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    byteSize: Number(row.byte_size),
    estimatedTokens: Number(row.estimated_tokens ?? 0),
    status: row.status as AttachmentStatus,
  };
  if (row.width != null) summary.width = Number(row.width);
  if (row.height != null) summary.height = Number(row.height);
  if (row.page_count != null) summary.pageCount = Number(row.page_count);
  if (row.error != null) summary.error = String(row.error);
  return summary;
}

/**
 * Content-addressed attachment store backed by SQLite metadata (`attachment_meta`, `attachment_blobs`, `attachments`)
 * and database-owned blob storage (`<root>/blobs/<sha256>`), or an in-memory Map when `root === null`.
 * Never follows symlinks at or below root, never touches roots owned by another database, and creates directories lazily on first ingest.
 */
export class AttachmentStore {
  declare db: DatabaseSync;
  declare root: string | null;
  declare pdfExtractor: PdfExtractor | null;
  declare sips: SipsRunnerOptions;
  declare memoryBlobs: Map<string, Buffer>;
  declare inFlightIngests: Set<string>;
  declare pendingExtractions: Map<string, Promise<void>>;
  #inFlightCounts = new Map<string, number>();

  constructor(db: DatabaseSync, options: AttachmentStoreOptions = {}) {
    this.db = db;
    if (options.root !== undefined) {
      this.root = options.root;
    } else if (options.dbPath && options.dbPath !== ":memory:") {
      this.root = join(dirname(resolve(options.dbPath)), "attachments");
    } else {
      this.root = null;
    }
    this.pdfExtractor =
      options.pdfExtractor === undefined ? new PdfExtractor() : options.pdfExtractor;
    this.sips = options.sips ?? {};
    this.memoryBlobs = options.blobs ?? new Map();
    this.inFlightIngests = new Set();
    this.pendingExtractions = new Map();
  }

  // ---- ownership and path safety

  /** This database's unique owner ID, persisted in `attachment_meta`. */
  ownerId(): string {
    const read = () =>
      this.db.prepare("SELECT value FROM attachment_meta WHERE key='owner_id'").get()?.value as
        | string
        | undefined;
    const known = read();
    if (known) return known;
    this.db
      .prepare("INSERT OR IGNORE INTO attachment_meta(key, value) VALUES('owner_id', ?)")
      .run(randomUUID());
    return read()!;
  }

  /**
   * Resolves the real root path once verified to belong to this database.
   * When `create` is false, never creates the root directory or claims an unclaimed empty folder.
   */
  claimOrVerifyRoot(create: boolean): string | null {
    if (this.root === null) return null;
    let st = lstatOrNull(this.root);
    if (!st) {
      if (!create) return null;
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      st = lstatSync(this.root);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`${this.root} is a link or not a folder; JAI leaves it alone.`);
    }
    const real = realpathSync(this.root);
    const marker = join(real, OWNER_FILE);
    const owner = readRegular(marker)?.trim();
    const uid = this.ownerId();
    if (owner === uid) return real;
    if (owner) {
      throw new Error(`${this.root} belongs to another database; JAI leaves its files alone.`);
    }
    if (readdirSync(real).length > 0) {
      throw new Error(
        `${this.root} holds files from another database (no owner marker); JAI leaves them alone.`,
      );
    }
    if (!create) return null;

    const temp = join(real, `.owner.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    const fd = openSync(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0),
      0o600,
    );
    try {
      writeFileSync(fd, uid + "\n");
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, marker);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(temp, { force: true });
    }
    if (readRegular(marker)?.trim() !== uid) {
      throw new Error(`${this.root} belongs to another database; JAI leaves its files alone.`);
    }
    return real;
  }

  private subDir(
    realRoot: string,
    sub: "tmp" | "blobs" | "uploads",
    create: boolean,
  ): string | null {
    const dir = join(realRoot, sub);
    let st = lstatOrNull(dir);
    if (!st) {
      if (!create) return null;
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      st = lstatSync(dir);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`${dir} is a link or not a folder; JAI leaves it alone.`);
    }
    return dir;
  }

  private resolveExistingBlobPath(sha256: string): string | null {
    if (!SHA256_RE.test(sha256)) {
      throw new Error(`Invalid attachment hash: ${sha256}`);
    }
    if (this.root === null) return null;
    const realRoot = this.claimOrVerifyRoot(false);
    if (!realRoot) throw new Error("Attachment root does not exist.");
    const blobsDir = this.subDir(realRoot, "blobs", false);
    if (!blobsDir) throw new Error("Attachment blobs folder does not exist.");
    const blobPath = join(blobsDir, sha256);
    const st = lstatOrNull(blobPath);
    if (!st) throw new Error(`Attachment blob ${sha256} is missing.`);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`${blobPath} is a link or not a regular file; JAI leaves it alone.`);
    }
    return blobPath;
  }

  private trackInFlight(sha256: string): () => void {
    this.#inFlightCounts.set(sha256, (this.#inFlightCounts.get(sha256) ?? 0) + 1);
    this.inFlightIngests.add(sha256);
    return () => {
      const next = (this.#inFlightCounts.get(sha256) ?? 1) - 1;
      if (next <= 0) {
        this.#inFlightCounts.delete(sha256);
        this.inFlightIngests.delete(sha256);
      } else {
        this.#inFlightCounts.set(sha256, next);
      }
    };
  }

  private write(fn: () => void): void {
    if (this.db.isTransaction) {
      fn();
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---- ingest & extraction

  /**
   * Validates, normalizes, deduplicates, and atomically persists an attachment.
   * PDFs are inserted immediately with `status = 'processing'` and extracted asynchronously.
   */
  async ingest({
    chatId,
    filename,
    bytes,
    mimeTypeHint,
    isDraft = true,
    onUpdate,
  }: IngestAttachmentInput): Promise<AttachmentSummary> {
    const rawBytes = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const safeName = sanitizeFilename(filename);
    const classified = classifyAttachment(rawBytes, safeName, mimeTypeHint);

    let finalBytes: Buffer;
    let mimeType: string;
    let width: number | null = null;
    let height: number | null = null;
    let extractedText: string | null = null;
    let estimatedTokens = 0;
    let status: AttachmentStatus = "ready";

    if (classified.kind === "image") {
      const normalized = await normalizeImageBuffer(rawBytes, classified.mimeType, this.sips);
      if (normalized.bytes.byteLength > MEDIA_LIMITS.maxImageBytes) {
        throw new Error(
          `Image "${safeName}" exceeds the ${MEDIA_LIMITS.maxImageBytes} byte limit (${normalized.bytes.byteLength} bytes).`,
        );
      }
      finalBytes = normalized.bytes;
      mimeType = normalized.mimeType;
      width = normalized.width;
      height = normalized.height;
      estimatedTokens = estimateMediaTokens({
        type: "image",
        width: width ?? undefined,
        height: height ?? undefined,
        byteSize: finalBytes.byteLength,
      });
    } else if (classified.kind === "pdf") {
      if (rawBytes.byteLength > MEDIA_LIMITS.maxPdfBytes) {
        throw new Error(
          `PDF "${safeName}" exceeds the ${MEDIA_LIMITS.maxPdfBytes} byte limit (${rawBytes.byteLength} bytes).`,
        );
      }
      finalBytes = rawBytes;
      mimeType = "application/pdf";
      status = "processing";
      estimatedTokens = estimateMediaTokens({
        type: "pdf",
        byteSize: finalBytes.byteLength,
      });
    } else {
      if (rawBytes.byteLength > MEDIA_LIMITS.maxTextBytes) {
        throw new Error(
          `Text file "${safeName}" exceeds the ${MEDIA_LIMITS.maxTextBytes} byte limit (${rawBytes.byteLength} bytes).`,
        );
      }
      finalBytes = rawBytes;
      mimeType = classified.mimeType;
      extractedText = classified.text;
      estimatedTokens = estimateMediaTokens({
        type: "text_file",
        filename: safeName,
        mimeType,
        text: extractedText,
      });
    }

    const sha256 = createHash("sha256").update(finalBytes).digest("hex");
    const releaseInFlight = this.trackInFlight(sha256);
    const id = randomUUID();
    const now = new Date().toISOString();
    const draftFlag = isDraft ? 1 : 0;

    let committed = false;
    try {
      if (this.root !== null) {
        const realRoot = this.claimOrVerifyRoot(true)!;
        const blobsDir = this.subDir(realRoot, "blobs", true)!;
        const blobPath = join(blobsDir, sha256);
        const existing = lstatOrNull(blobPath);
        if (existing) {
          if (existing.isSymbolicLink() || !existing.isFile()) {
            throw new Error(`${blobPath} is a link or not a regular file; JAI leaves it alone.`);
          }
        } else {
          const tmpDir = this.subDir(realRoot, "tmp", true)!;
          const tempPath = join(tmpDir, `.${sha256}.${process.pid}.${randomUUID()}.tmp`);
          const fd = openSync(
            tempPath,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0),
            0o600,
          );
          try {
            writeFileSync(fd, finalBytes);
          } finally {
            closeSync(fd);
          }
          try {
            const raced = lstatOrNull(blobPath);
            if (raced) {
              if (raced.isSymbolicLink() || !raced.isFile()) {
                throw new Error(
                  `${blobPath} is a link or not a regular file; JAI leaves it alone.`,
                );
              }
            } else {
              renameSync(tempPath, blobPath);
            }
          } finally {
            rmSync(tempPath, { force: true });
          }
        }
      } else if (!this.memoryBlobs.has(sha256)) {
        this.memoryBlobs.set(sha256, Buffer.from(finalBytes));
      }

      this.write(() => {
        const row = this.db
          .prepare(
            "SELECT COALESCE(MAX(position), -1) + 1 AS nextPos FROM attachments WHERE chat_id=? AND is_draft=?",
          )
          .get(chatId, draftFlag);
        const position = Number(row?.nextPos ?? 0);
        this.db
          .prepare(
            "INSERT OR IGNORE INTO attachment_blobs(sha256, mime_type, byte_size, created_at) VALUES(?, ?, ?, ?)",
          )
          .run(sha256, mimeType, finalBytes.byteLength, now);
        this.db
          .prepare(
            `INSERT INTO attachments(
              id, chat_id, message_id, event_id, sha256, kind, filename, mime_type, byte_size,
              width, height, page_count, extracted_text, estimated_tokens, status, error,
              is_draft, position, created_at
            ) VALUES(?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?, ?)`,
          )
          .run(
            id,
            chatId,
            sha256,
            classified.kind,
            safeName,
            mimeType,
            finalBytes.byteLength,
            width,
            height,
            extractedText,
            estimatedTokens,
            status,
            draftFlag,
            position,
            now,
          );
      });
      committed = true;
    } finally {
      releaseInFlight();
      if (!committed && !this.inFlightIngests.has(sha256)) {
        try {
          const stillReferenced = this.db
            .prepare("SELECT 1 FROM attachments WHERE sha256=? LIMIT 1")
            .get(sha256);
          if (!stillReferenced) {
            if (this.root === null) {
              this.memoryBlobs.delete(sha256);
            } else {
              const realRoot = this.claimOrVerifyRoot(false);
              const blobsDir = realRoot ? this.subDir(realRoot, "blobs", false) : null;
              if (blobsDir) {
                const blobPath = join(blobsDir, sha256);
                const st = lstatOrNull(blobPath);
                if (st && !st.isSymbolicLink() && st.isFile()) unlinkSync(blobPath);
              }
            }
          }
        } catch {
          // Repair sweeps any remaining orphan later.
        }
      }
    }

    if (classified.kind === "pdf") {
      this.startPdfExtraction(id, sha256, onUpdate);
    }
    return this.getSummary(id)!;
  }

  private startPdfExtraction(
    id: string,
    sha256: string,
    onUpdate?: (chatId: string) => void,
  ): void {
    if (this.pendingExtractions.has(id)) return;
    let task: Promise<void> | undefined;
    task = (async () => {
      let tempDir: string | null = null;
      try {
        const current = this.db
          .prepare("SELECT id, chat_id, filename, byte_size, status FROM attachments WHERE id=?")
          .get(id) as
          | { id: string; chat_id: string; filename: string; byte_size: number; status: string }
          | undefined;
        if (!current || current.status !== "processing") return;

        let pdfPath: string | null = null;
        try {
          if (this.root !== null) {
            pdfPath = this.resolveExistingBlobPath(sha256);
          } else {
            const buf = this.memoryBlobs.get(sha256);
            if (buf && this.pdfExtractor) {
              tempDir = mkdtempSync(join(tmpdir(), "jai-pdf-mem-"));
              pdfPath = join(tempDir, `${sha256}.pdf`);
              writeFileSync(pdfPath, buf, { mode: 0o600 });
            }
          }
        } catch (pathError) {
          this.db
            .prepare(
              "UPDATE attachments SET status='error', error=? WHERE id=? AND status='processing'",
            )
            .run((pathError as Error).message, id);
          try {
            onUpdate?.(current.chat_id);
          } catch {}
          return;
        }

        const result: PdfExtractResult =
          this.pdfExtractor && pdfPath
            ? await this.pdfExtractor.extract(pdfPath)
            : { pageCount: null, text: null, unavailable: true };

        const fresh = this.db
          .prepare("SELECT id, chat_id, filename, byte_size, status FROM attachments WHERE id=?")
          .get(id) as
          | { id: string; chat_id: string; filename: string; byte_size: number; status: string }
          | undefined;
        if (!fresh || fresh.status !== "processing") return;

        if (result.locked) {
          this.db
            .prepare(
              "UPDATE attachments SET page_count=NULL, extracted_text=NULL, status='error', error=? WHERE id=? AND status='processing'",
            )
            .run("This PDF is password-protected and cannot be read.", id);
        } else if (result.invalid) {
          this.db
            .prepare(
              "UPDATE attachments SET page_count=NULL, extracted_text=NULL, status='error', error=? WHERE id=? AND status='processing'",
            )
            .run("This PDF is corrupt or could not be opened.", id);
        } else if (result.pageCount !== null && result.pageCount > MEDIA_LIMITS.hardMaxPdfPages) {
          const msg = `PDF "${fresh.filename}" has ${result.pageCount} pages, exceeding the ${MEDIA_LIMITS.hardMaxPdfPages}-page maximum.`;
          this.db
            .prepare(
              "UPDATE attachments SET page_count=?, extracted_text=NULL, status='error', error=? WHERE id=? AND status='processing'",
            )
            .run(result.pageCount, msg, id);
        } else if (result.pageCount !== null || result.unavailable === true) {
          const tokens = estimateMediaTokens({
            type: "pdf",
            mimeType: "application/pdf",
            filename: fresh.filename,
            byteSize: fresh.byte_size,
            ...(result.pageCount !== null ? { pageCount: result.pageCount } : {}),
          });
          this.db
            .prepare(
              "UPDATE attachments SET page_count=?, extracted_text=?, estimated_tokens=?, status='ready', error=NULL WHERE id=? AND status='processing'",
            )
            .run(result.pageCount, result.text, tokens, id);
        } else {
          this.db
            .prepare(
              "UPDATE attachments SET page_count=NULL, extracted_text=NULL, status='error', error=? WHERE id=? AND status='processing'",
            )
            .run("This PDF is corrupt or could not be opened.", id);
        }

        try {
          onUpdate?.(fresh.chat_id);
        } catch {}
      } catch {
        try {
          const fresh = this.db
            .prepare("SELECT id, chat_id, status FROM attachments WHERE id=?")
            .get(id) as { id: string; chat_id: string; status: string } | undefined;
          if (fresh && fresh.status === "processing") {
            this.db
              .prepare(
                "UPDATE attachments SET status='error', error=? WHERE id=? AND status='processing'",
              )
              .run("This PDF is corrupt or could not be opened.", id);
            try {
              onUpdate?.(fresh.chat_id);
            } catch {}
          }
        } catch {
          // Database closed or unavailable.
        }
      } finally {
        if (tempDir) rmSync(tempDir, { recursive: true, force: true });
        if (this.pendingExtractions.get(id) === task) {
          this.pendingExtractions.delete(id);
        }
      }
    })();
    this.pendingExtractions.set(id, task);
  }

  /** Re-enqueues any persisted PDF attachments left in `status = 'processing'` after a restart/crash. */
  requeueProcessing(onUpdate?: (chatId: string) => void): string[] {
    const rows = this.db
      .prepare(
        "SELECT id, sha256, kind FROM attachments WHERE status='processing' ORDER BY created_at, rowid",
      )
      .all() as { id: string; sha256: string; kind: string }[];
    const requeued: string[] = [];
    for (const row of rows) {
      if (row.kind !== "pdf") {
        this.db
          .prepare("UPDATE attachments SET status='ready' WHERE id=? AND status='processing'")
          .run(row.id);
        continue;
      }
      requeued.push(row.id);
      this.startPdfExtraction(row.id, row.sha256, onUpdate);
    }
    return requeued;
  }

  /** Waits for any pending extractions among `attachmentIds` to settle, honoring `signal`. */
  async awaitReady(
    attachmentIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<AttachmentSummary[]> {
    const ids = [...new Set(attachmentIds)].filter(Boolean);
    if (!ids.length) return [];
    signal?.throwIfAborted();

    const rows = this.db
      .prepare(
        "SELECT id, kind, sha256, status FROM attachments WHERE id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(ids)) as { id: string; kind: string; sha256: string; status: string }[];
    for (const row of rows) {
      if (
        row.status === "processing" &&
        row.kind === "pdf" &&
        !this.pendingExtractions.has(row.id)
      ) {
        this.startPdfExtraction(row.id, row.sha256);
      }
    }

    const tasks = ids
      .map((id) => this.pendingExtractions.get(id))
      .filter((p): p is Promise<void> => Boolean(p));

    if (tasks.length) {
      const allDone = Promise.all(tasks).then(() => undefined);
      if (!signal) {
        await allDone;
      } else {
        await new Promise<void>((resolvePromise, rejectPromise) => {
          const onAbort = () => {
            rejectPromise(
              signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }),
            );
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          allDone.then(
            () => {
              signal.removeEventListener("abort", onAbort);
              resolvePromise();
            },
            (error) => {
              signal.removeEventListener("abort", onAbort);
              rejectPromise(error);
            },
          );
        });
      }
    }

    const finalRows = this.db
      .prepare(
        `SELECT ${SUMMARY_COLUMNS} FROM attachments WHERE id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids));
    const byId = new Map<string, AttachmentSummary>();
    for (const row of finalRows) byId.set(row.id, toSummary(row));
    return ids.map((id) => byId.get(id)).filter((s): s is AttachmentSummary => Boolean(s));
  }

  // ---- startup repair and orphan cleanup

  /**
   * Synchronously sweeps orphaned `tmp/` files, unreferenced `attachment_blobs` rows, and unindexed blob files,
   * and recovers stuck `'processing'` PDFs. Never creates directories or touches roots owned by another database.
   */
  repair(options: { onUpdate?: (chatId: string) => void } = {}): AttachmentRepairReport {
    const report: AttachmentRepairReport = {
      removedTmp: [],
      removedBlobs: [],
      removedBlobRows: [],
      stuckProcessingIds: [],
      errors: [],
    };

    try {
      const orphanRows = this.collectOrphanHashes();
      for (const sha256 of orphanRows) {
        this.db.prepare("DELETE FROM attachment_blobs WHERE sha256=?").run(sha256);
        report.removedBlobRows.push(sha256);
      }
    } catch (error) {
      report.errors.push((error as Error).message);
    }

    try {
      report.stuckProcessingIds = this.requeueProcessing(options.onUpdate);
    } catch (error) {
      report.errors.push((error as Error).message);
    }

    if (this.root === null) {
      const live = new Set(
        (this.db.prepare("SELECT sha256 FROM attachment_blobs").all() as { sha256: string }[]).map(
          (r) => r.sha256,
        ),
      );
      for (const key of this.memoryBlobs.keys()) {
        if (!live.has(key) && !this.inFlightIngests.has(key)) {
          this.memoryBlobs.delete(key);
          report.removedBlobs.push(key);
        }
      }
      return report;
    }

    let realRoot: string | null = null;
    try {
      if (!lstatOrNull(this.root)) return report;
      realRoot = this.claimOrVerifyRoot(false);
      if (!realRoot) return report;
    } catch (error) {
      report.errors.push((error as Error).message);
      return report;
    }

    try {
      this.removeUploads(realRoot);
    } catch (error) {
      report.errors.push((error as Error).message);
    }

    try {
      const tmpDir = this.subDir(realRoot, "tmp", false);
      if (tmpDir) {
        for (const entry of readdirSync(tmpDir)) {
          const full = join(tmpDir, entry);
          const st = lstatOrNull(full);
          if (!st) continue;
          if (st.isSymbolicLink() || !st.isFile()) {
            report.errors.push(`${full} is a link or not a regular file; JAI leaves it alone.`);
            continue;
          }
          unlinkSync(full);
          report.removedTmp.push(full);
        }
      }
    } catch (error) {
      report.errors.push((error as Error).message);
    }

    try {
      const blobsDir = this.subDir(realRoot, "blobs", false);
      if (blobsDir) {
        const live = new Set(
          (
            this.db.prepare("SELECT sha256 FROM attachment_blobs").all() as { sha256: string }[]
          ).map((r) => r.sha256),
        );
        for (const entry of readdirSync(blobsDir)) {
          const full = join(blobsDir, entry);
          const st = lstatOrNull(full);
          if (!st) continue;
          if (st.isSymbolicLink() || !st.isFile()) {
            report.errors.push(`${full} is a link or not a regular file; JAI leaves it alone.`);
            continue;
          }
          if (!SHA256_RE.test(entry) || (!live.has(entry) && !this.inFlightIngests.has(entry))) {
            unlinkSync(full);
            report.removedBlobs.push(full);
          }
        }
      }
    } catch (error) {
      report.errors.push((error as Error).message);
    }

    return report;
  }

  // ---- queries & blob reads

  getSummary(id: string): AttachmentSummary | null {
    const row = this.db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM attachments WHERE id=?`).get(id);
    return row ? toSummary(row) : null;
  }

  listDrafts(chatId: string): AttachmentSummary[] {
    return this.db
      .prepare(
        `SELECT ${SUMMARY_COLUMNS} FROM attachments WHERE chat_id=? AND is_draft=1 ORDER BY position, created_at, rowid`,
      )
      .all(chatId)
      .map(toSummary);
  }

  listByMessageIds(messageIds: readonly string[]): Map<string, AttachmentSummary[]> {
    const out = new Map<string, AttachmentSummary[]>();
    const ids = [...new Set(messageIds)].filter(Boolean);
    if (!ids.length) return out;
    const rows = this.db
      .prepare(
        `SELECT message_id, ${SUMMARY_COLUMNS} FROM attachments WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY position, created_at, rowid`,
      )
      .all(JSON.stringify(ids));
    for (const row of rows) {
      const key = String(row.message_id);
      let list = out.get(key);
      if (!list) {
        list = [];
        out.set(key, list);
      }
      list.push(toSummary(row));
    }
    return out;
  }

  listByEventIds(eventIds: readonly string[]): Map<string, AttachmentSummary[]> {
    const out = new Map<string, AttachmentSummary[]>();
    const ids = [...new Set(eventIds)].filter(Boolean);
    if (!ids.length) return out;
    const rows = this.db
      .prepare(
        `SELECT event_id, ${SUMMARY_COLUMNS} FROM attachments WHERE event_id IN (SELECT value FROM json_each(?)) ORDER BY position, created_at, rowid`,
      )
      .all(JSON.stringify(ids));
    for (const row of rows) {
      const key = String(row.event_id);
      let list = out.get(key);
      if (!list) {
        list = [];
        out.set(key, list);
      }
      list.push(toSummary(row));
    }
    return out;
  }

  /** Reads a 1-indexed inclusive page range from a persisted PDF blob via PdfExtractor. */
  async readPdfPageRange(
    sha256: string,
    startPage: number,
    endPage: number,
    options?: { timeoutMs?: number },
  ): Promise<PdfExtractResult> {
    if (!this.pdfExtractor) {
      return { pageCount: null, text: null, unavailable: true };
    }
    let tempDir: string | null = null;
    try {
      let pdfPath: string | null = null;
      if (this.root !== null) {
        pdfPath = this.resolveExistingBlobPath(sha256);
      } else {
        const buf = this.memoryBlobs.get(sha256);
        if (!buf) throw new Error(`Attachment blob ${sha256} is missing.`);
        tempDir = mkdtempSync(join(tmpdir(), "jai-pdf-mem-"));
        pdfPath = join(tempDir, `${sha256}.pdf`);
        writeFileSync(pdfPath, buf, { mode: 0o600 });
      }
      if (!pdfPath) return { pageCount: null, text: null, unavailable: true };
      return await this.pdfExtractor.extractPageRange(pdfPath, startPage, endPage, options);
    } finally {
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    }
  }

  loadExtractedText(attachmentIds: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    const ids = [...new Set(attachmentIds)].filter(Boolean);
    if (!ids.length) return out;
    const rows = this.db
      .prepare(
        "SELECT id, extracted_text FROM attachments WHERE extracted_text IS NOT NULL AND id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(ids)) as { id: string; extracted_text: string }[];
    for (const row of rows) {
      out.set(row.id, row.extracted_text);
    }
    return out;
  }

  /** Reads raw blob bytes safely (without following symlinks). */
  readBlob(sha256: string): Buffer {
    if (!SHA256_RE.test(sha256)) {
      throw new Error(`Invalid attachment hash: ${sha256}`);
    }
    if (this.root === null) {
      const buf = this.memoryBlobs.get(sha256);
      if (!buf) throw new Error(`Attachment blob ${sha256} is missing.`);
      return Buffer.from(buf);
    }
    const blobPath = this.resolveExistingBlobPath(sha256)!;
    const fd = openSync(blobPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      return readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  /**
   * A copy of a blob under a file name, for a page it is uploaded to: `uploads/<hash>/<name>`. The blob itself has no name and is never
   * handed out. A copy that is there and whole is used again (a page that holds it would see it change). It goes with the blob, and all of
   * them when the engine next starts (`repair`).
   */
  uploadCopy(sha256: string, filename: string): string {
    const bytes = this.readBlob(sha256);
    const realRoot = this.root === null ? null : this.claimOrVerifyRoot(false);
    if (!realRoot) throw new Error("There is no folder for attachments.");
    const dir = join(this.subDir(realRoot, "uploads", true)!, sha256);
    if (!lstatOrNull(dir)) mkdirSync(dir, { mode: 0o700 });
    const held = lstatSync(dir);
    if (held.isSymbolicLink() || !held.isDirectory())
      throw new Error(`${dir} is a link or not a folder; JAI leaves it alone.`);
    const file = join(dir, fittedName(sanitizeFilename(filename)));
    const there = lstatOrNull(file);
    if (there && (there.isSymbolicLink() || !there.isFile()))
      throw new Error(`${file} is a link or not a regular file; JAI leaves it alone.`);
    if (there && createHash("sha256").update(readFileSync(file)).digest("hex") === sha256)
      return file;
    const temp = join(dir, `.${randomUUID()}.tmp`);
    const fd = openSync(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0),
      0o600,
    );
    try {
      writeFileSync(fd, bytes);
      renameSync(temp, file);
    } finally {
      closeSync(fd);
      rmSync(temp, { force: true });
    }
    return file;
  }

  /** Removes the named copies of a blob (all of them without a hash). Never follows a link. */
  private removeUploads(realRoot: string, sha256?: string): void {
    const dir = this.subDir(realRoot, "uploads", false);
    if (dir)
      rmSync(sha256 === undefined ? dir : join(dir, sha256), { recursive: true, force: true });
  }

  // ---- deletions & post-commit blob cleanup

  /** Deletes attachment rows by ID and returns their candidate SHA-256 hashes for post-commit cleanup. */
  deleteAttachmentRows(ids: readonly string[]): string[] {
    const unique = [...new Set(ids)].filter(Boolean);
    if (!unique.length) return [];
    let hashes: string[] = [];
    this.write(() => {
      const json = JSON.stringify(unique);
      hashes = (
        this.db
          .prepare(
            "SELECT DISTINCT sha256 FROM attachments WHERE id IN (SELECT value FROM json_each(?))",
          )
          .all(json) as { sha256: string }[]
      ).map((r) => r.sha256);
      this.db
        .prepare("DELETE FROM attachments WHERE id IN (SELECT value FROM json_each(?))")
        .run(json);
    });
    return hashes;
  }

  /** Returns unreferenced `attachment_blobs` hashes (excluding active `inFlightIngests`). */
  collectOrphanHashes(candidateSha256s?: readonly string[]): string[] {
    if (candidateSha256s !== undefined) {
      const candidates = [...new Set(candidateSha256s)].filter(
        (h) => SHA256_RE.test(h) && !this.inFlightIngests.has(h),
      );
      if (!candidates.length) return [];
      const referenced = new Set(
        (
          this.db
            .prepare(
              "SELECT DISTINCT sha256 FROM attachments WHERE sha256 IN (SELECT value FROM json_each(?))",
            )
            .all(JSON.stringify(candidates)) as { sha256: string }[]
        ).map((r) => r.sha256),
      );
      return candidates.filter((h) => !referenced.has(h));
    }
    const rows = this.db
      .prepare(
        "SELECT b.sha256 FROM attachment_blobs b WHERE NOT EXISTS (SELECT 1 FROM attachments a WHERE a.sha256 = b.sha256)",
      )
      .all() as { sha256: string }[];
    return rows.map((r) => r.sha256).filter((h) => !this.inFlightIngests.has(h));
  }

  /**
   * Post-commit cleanup: removes `attachment_blobs` rows and unlinks unreferenced blob files,
   * skipping anything still referenced in SQLite or present in `inFlightIngests`.
   */
  cleanupDeleted(sha256s: readonly string[]): string[] {
    const orphans = this.collectOrphanHashes(sha256s);
    if (!orphans.length) return [];

    let blobsDir: string | null = null;
    let realRoot: string | null = null;
    if (this.root !== null && lstatOrNull(this.root)) {
      realRoot = this.claimOrVerifyRoot(false);
      blobsDir = realRoot ? this.subDir(realRoot, "blobs", false) : null;
    }

    const cleaned: string[] = [];
    for (const sha256 of orphans) {
      if (this.inFlightIngests.has(sha256)) continue;
      if (this.db.prepare("SELECT 1 FROM attachments WHERE sha256=? LIMIT 1").get(sha256)) continue;

      if (this.root === null) {
        this.memoryBlobs.delete(sha256);
      } else if (blobsDir) {
        const blobPath = join(blobsDir, sha256);
        const st = lstatOrNull(blobPath);
        if (st) {
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error(`${blobPath} is a link or not a regular file; JAI leaves it alone.`);
          }
          unlinkSync(blobPath);
        }
        // A copy that cannot be removed is no reason to leave the rest undone: the next start removes them all.
        try {
          this.removeUploads(realRoot!, sha256);
        } catch {}
      }
      this.db.prepare("DELETE FROM attachment_blobs WHERE sha256=?").run(sha256);
      cleaned.push(sha256);
    }
    return cleaned;
  }
}
