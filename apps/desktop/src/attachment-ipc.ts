import { createHash } from "node:crypto";
import { stat, readFile } from "node:fs/promises";
import path from "node:path";
import { types } from "node:util";
import { MEDIA_LIMITS } from "@jai/plugin-api/media";
import {
  assertValidId,
  isPlainObject,
  validatePreviewArgs,
  validateSendArgs,
  MAX_IPC_ATTACHMENT_IDS,
} from "@jai/engine/ipc-args";
import type { AttachmentSummary } from "@jai/plugin-api/contracts";

/** Maximum raw byte payload accepted from renderer paste/drop or file-picker pre-ingest for images. */
export const MAX_CLIENT_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export { assertValidId, validatePreviewArgs, validateSendArgs, MAX_IPC_ATTACHMENT_IDS };

export const MAX_THUMB_CACHE_ENTRIES = 128;

export const ATTACHMENT_DIALOG_FILTERS = [
  {
    name: "Supported files",
    extensions: [
      "png",
      "jpg",
      "jpeg",
      "gif",
      "webp",
      "pdf",
      "txt",
      "md",
      "json",
      "ts",
      "tsx",
      "js",
      "jsx",
      "mjs",
      "cjs",
      "css",
      "html",
      "svg",
      "yml",
      "yaml",
      "toml",
      "xml",
      "csv",
      "sh",
      "py",
      "rs",
      "go",
      "swift",
      "sql",
      "log",
    ],
  },
  { name: "All files", extensions: ["*"] },
];

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".mts",
  ".cts",
  ".jsx",
  ".tsx",
  ".py",
  ".rs",
  ".go",
  ".swift",
  ".java",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".csv",
  ".tsv",
  ".log",
  ".env",
  ".ini",
  ".cfg",
  ".conf",
  ".svg",
]);

export interface AttachmentEngineLike {
  requireAttachmentWritableChat?: (chatId: string) => void;
  addDraftAttachment: (
    chatId: string,
    input: { filename: string; bytes: Uint8Array | Buffer; mimeTypeHint?: string },
  ) => Promise<AttachmentSummary>;
  removeDraftAttachment: (chatId: string, attachmentId: string) => unknown;
  readAttachmentPreview: (
    chatId: string,
    attachmentId: string,
  ) => { summary: AttachmentSummary; bytes?: Buffer; text?: string; sha256?: string };
  send: (
    id: string,
    text: string,
    preferred?: string,
    options?: { attachmentIds?: string[]; now?: boolean },
  ) => Promise<unknown>;
}

export interface AttachmentPickResult {
  added: AttachmentSummary[];
  errors: string[];
}

export interface AttachmentPreviewPayload {
  summary: AttachmentSummary;
  mimeType: string;
  bytes?: Uint8Array;
  text?: string;
}

export interface AttachmentIpcDeps {
  engine: AttachmentEngineLike;
  pickFiles: () => Promise<string[] | null | undefined>;
  resizeThumbnail?: (bytes: Buffer, mimeType: string) => { bytes: Uint8Array; mimeType: string };
}

/** Computes the pre-ingest byte cap for a picked file before reading it into memory. */
export function preIngestCapForFile(filePath: string): number {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".pdf") return MEDIA_LIMITS.maxPdfBytes;
  if (TEXT_EXTENSIONS.has(ext)) return MEDIA_LIMITS.maxTextBytes;
  return MAX_CLIENT_ATTACHMENT_BYTES;
}

function formatByteCap(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

/** Validates the payload for `jai:attachment-add-bytes`. */
export function validateAddBytesPayload(payload: unknown): {
  filename: string;
  bytes: Buffer;
  mimeTypeHint?: string;
} {
  if (!isPlainObject(payload)) {
    throw new Error("Invalid attachment payload.");
  }
  const { filename, bytes, mimeTypeHint } = payload;
  if (
    typeof filename !== "string" ||
    filename.length < 1 ||
    filename.length > 512 ||
    filename.trim().length === 0
  ) {
    throw new Error("Invalid attachment filename.");
  }

  let buf: Buffer;
  if (types.isUint8Array(bytes)) {
    buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } else if (types.isArrayBuffer(bytes)) {
    buf = Buffer.from(bytes);
  } else {
    throw new Error("Attachment bytes must be a Uint8Array or ArrayBuffer.");
  }

  if (buf.byteLength <= 0) {
    throw new Error(`Attachment "${filename}" is empty.`);
  }
  if (buf.byteLength > MAX_CLIENT_ATTACHMENT_BYTES) {
    throw new Error(
      `Attachment "${filename}" exceeds the ${formatByteCap(MAX_CLIENT_ATTACHMENT_BYTES)} upload limit.`,
    );
  }

  if (
    mimeTypeHint !== undefined &&
    (typeof mimeTypeHint !== "string" || mimeTypeHint.length > 256)
  ) {
    throw new Error("Invalid attachment mimeTypeHint.");
  }

  return {
    filename,
    bytes: buf,
    ...(mimeTypeHint !== undefined ? { mimeTypeHint } : {}),
  };
}

/** Builds validated IPC handlers for attachment picking, ingest, removal, preview, and sending. */
export function createAttachmentIpcHandlers({
  engine,
  pickFiles,
  resizeThumbnail,
}: AttachmentIpcDeps) {
  const thumbCache = new Map<string, { bytes: Uint8Array; mimeType: string }>();

  return {
    async pickAttachments(chatId: unknown): Promise<AttachmentPickResult> {
      const validChatId = assertValidId(chatId, "chatId");
      engine.requireAttachmentWritableChat?.(validChatId);

      const filePaths = await pickFiles();
      if (!filePaths?.length) {
        return { added: [], errors: [] };
      }

      const added: AttachmentSummary[] = [];
      const errors: string[] = [];

      for (const filePath of filePaths) {
        const name = path.basename(filePath) || "attachment";
        try {
          const st = await stat(filePath);
          if (!st.isFile()) {
            errors.push(`"${name}" is not a regular file.`);
            continue;
          }
          if (st.size <= 0) {
            errors.push(`"${name}" is empty.`);
            continue;
          }
          const cap = preIngestCapForFile(filePath);
          if (st.size > cap) {
            errors.push(`"${name}" exceeds the ${formatByteCap(cap)} size limit.`);
            continue;
          }
          const bytes = await readFile(filePath);
          const summary = await engine.addDraftAttachment(validChatId, { filename: name, bytes });
          added.push(summary);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          errors.push(msg.includes(name) ? msg : `${name}: ${msg}`);
        }
      }

      return { added, errors };
    },

    async addAttachmentBytes(chatId: unknown, payload: unknown): Promise<AttachmentSummary> {
      const validChatId = assertValidId(chatId, "chatId");
      const validPayload = validateAddBytesPayload(payload);
      return engine.addDraftAttachment(validChatId, validPayload);
    },

    removeAttachment(chatId: unknown, attachmentId: unknown): unknown {
      const validChatId = assertValidId(chatId, "chatId");
      const validAttachmentId = assertValidId(attachmentId, "attachmentId");
      return engine.removeDraftAttachment(validChatId, validAttachmentId);
    },

    previewAttachment(
      chatId: unknown,
      attachmentId: unknown,
      mode: unknown,
    ): AttachmentPreviewPayload {
      const valid = validatePreviewArgs(chatId, attachmentId, mode);
      const preview = engine.readAttachmentPreview(valid.chatId, valid.attachmentId);
      if (preview.summary.kind === "image") {
        if (!preview.bytes) {
          return { summary: preview.summary, mimeType: preview.summary.mimeType };
        }
        if (valid.mode === "thumb" && resizeThumbnail) {
          const cacheKey =
            preview.sha256 || createHash("sha256").update(preview.bytes).digest("hex");
          const cached = thumbCache.get(cacheKey);
          if (cached) {
            thumbCache.delete(cacheKey);
            thumbCache.set(cacheKey, cached);
            return {
              summary: preview.summary,
              mimeType: cached.mimeType,
              bytes: new Uint8Array(cached.bytes),
            };
          }
          const thumb = resizeThumbnail(preview.bytes, preview.summary.mimeType);
          const thumbBytes = new Uint8Array(thumb.bytes);
          if (thumbCache.size >= MAX_THUMB_CACHE_ENTRIES) {
            const oldestKey = thumbCache.keys().next().value;
            if (oldestKey !== undefined) thumbCache.delete(oldestKey);
          }
          thumbCache.set(cacheKey, { bytes: thumbBytes, mimeType: thumb.mimeType });
          return {
            summary: preview.summary,
            mimeType: thumb.mimeType,
            bytes: new Uint8Array(thumbBytes),
          };
        }
        return {
          summary: preview.summary,
          mimeType: preview.summary.mimeType,
          bytes: new Uint8Array(preview.bytes),
        };
      }

      return {
        summary: preview.summary,
        mimeType: preview.summary.mimeType,
        ...(preview.text !== undefined ? { text: preview.text } : {}),
      };
    },

    send(id: unknown, text: unknown, preferred?: unknown, options?: unknown): Promise<unknown> {
      const valid = validateSendArgs(id, text, preferred, options);
      return engine.send(valid.id, valid.text, valid.preferred, valid.options);
    },
  };
}
