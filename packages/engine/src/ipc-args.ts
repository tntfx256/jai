// The checks the window's calls get before they reach the engine: ids, the preview mode, `send`'s arguments. Pure, so the Mac's main
// process and the phone's host run the same ones (apps/desktop/src/attachment-ipc.ts re-exports them).
import { parseRefs, type Ref } from "@jai/plugin-api/refs";

export const MAX_IPC_ATTACHMENT_IDS = 20;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates a non-empty string identifier within length bounds. */
export function assertValidId(value: unknown, label: string, maxLength = 128): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > maxLength ||
    /[\r\n\0]/.test(value)
  ) {
    throw new Error(`Invalid ${label}.`);
  }
  return value;
}

/** Validates arguments for `jai:attachment-preview`. */
export function validatePreviewArgs(
  chatId: unknown,
  attachmentId: unknown,
  mode: unknown,
): { chatId: string; attachmentId: string; mode: "thumb" | "full" } {
  const validChatId = assertValidId(chatId, "chatId");
  const validAttachmentId = assertValidId(attachmentId, "attachmentId");
  if (mode !== "thumb" && mode !== "full") {
    throw new Error("Invalid attachment preview mode.");
  }
  return { chatId: validChatId, attachmentId: validAttachmentId, mode };
}

/** Validates arguments for `jai:send` with backward compatibility when `options` is omitted. */
export function validateSendArgs(
  id: unknown,
  text: unknown,
  preferred?: unknown,
  options?: unknown,
): {
  id: string;
  text: string;
  preferred: string | undefined;
  options: { attachmentIds?: string[]; now?: boolean; refs?: Ref[] } | undefined;
} {
  const validId = assertValidId(id, "chatId");
  if (typeof text !== "string") {
    throw new Error("Invalid message text.");
  }
  let validPreferred: string | undefined;
  if (preferred !== undefined) {
    if (
      typeof preferred !== "string" ||
      preferred.trim().length === 0 ||
      // A source name is up to 129 characters and a model ID up to 256, and a long address also holds an account hash.
      preferred.length > 512 ||
      /[\r\n\0]/.test(preferred)
    ) {
      throw new Error("Invalid preferred route.");
    }
    validPreferred = preferred;
  }

  let validOptions: { attachmentIds?: string[]; now?: boolean; refs?: Ref[] } | undefined;
  if (options !== undefined) {
    if (!isPlainObject(options)) {
      throw new Error("Invalid send options.");
    }
    if (options.attachmentIds !== undefined) {
      if (!Array.isArray(options.attachmentIds)) {
        throw new Error("Invalid attachmentIds option.");
      }
      if (options.attachmentIds.length > MAX_IPC_ATTACHMENT_IDS) {
        throw new Error(`Too many attachment IDs (maximum ${MAX_IPC_ATTACHMENT_IDS}).`);
      }
      const attachmentIds = options.attachmentIds.map((entry) =>
        assertValidId(entry, "attachmentId"),
      );
      validOptions = { attachmentIds };
    }
    // Sent now: into the running turn at its next step (docs/design/message-queue.md).
    if (options.now !== undefined) {
      if (typeof options.now !== "boolean") throw new Error("Invalid now option.");
      if (options.now) validOptions = { ...validOptions, now: true };
    }
    if (options.refs !== undefined) {
      const refs = parseRefs(options.refs);
      if (refs.length) validOptions = { ...validOptions, refs };
    }
  }

  return { id: validId, text, preferred: validPreferred, options: validOptions };
}
