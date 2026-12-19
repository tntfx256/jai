import * as React from "react";
import { refKey, type Ref } from "@jai/plugin-api/refs";
import { chatStore } from "./chatStore";

/**
 * The refs waiting in each chat's composer (docs/design/refs.md). Held here like the draft text, so a copy of the chat that was read
 * before the last change cannot take it back, and saved to the engine on every change.
 */
const drafts = new Map<string, Ref[]>();
const listeners = new Set<() => void>();
const nothing: Ref[] = [];

const saved = (chatId: string): Ref[] | undefined =>
  drafts.get(chatId) ?? chatStore.getChat(chatId)?.draftRefs;

export function setDraftRefs(chatId: string, refs: Ref[], { save = true } = {}) {
  drafts.set(chatId, refs);
  for (const listener of listeners) listener();
  if (save) window.jai?.saveDraftRefs?.(chatId, refs)?.catch(() => {});
}

export const getDraftRefs = (chatId: string): Ref[] => saved(chatId) ?? nothing;

export const newRefId = () => globalThis.crypto.randomUUID();

/** Adds a ref to the chat's composer. The same thing twice is one ref. */
export function addRef(chatId: string, ref: Ref) {
  // A chat that has not been read yet may hold saved refs that this would replace.
  const have = saved(chatId) ?? (chatStore.getChat(chatId) ? nothing : undefined);
  if (!have || have.some((other) => refKey(other) === refKey(ref))) return;
  setDraftRefs(chatId, [...have, ref]);
}

export const removeRef = (chatId: string, id: string) =>
  setDraftRefs(
    chatId,
    getDraftRefs(chatId).filter((ref) => ref.id !== id),
  );

export const replaceRef = (chatId: string, next: Ref) =>
  setDraftRefs(
    chatId,
    getDraftRefs(chatId).map((ref) => (ref.id === next.id ? next : ref)),
  );

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The composer's refs: what this window has, else what the chat was saved with. */
export function useDraftRefs(chatId: string | undefined, stored: Ref[] | undefined): Ref[] {
  const local = React.useSyncExternalStore(subscribe, () =>
    chatId ? drafts.get(chatId) : undefined,
  );
  return local ?? stored ?? nothing;
}

let shown: string | undefined;
/** The chat whose composer is on screen: Add to Context from an agent's work goes there, since an agent has no composer. */
export const setOpenChat = (chatId: string | undefined) => {
  shown = chatId;
};
export const openChatId = () => shown;

type Attach = (chatId: string, files: File[]) => void;
let attach: Attach | undefined;
/** The app's own way of attaching files to a chat, for the images and PDFs that Add to Context takes whole. */
export const setAttachHandler = (handler: Attach) => {
  attach = handler;
};

const wholeFile = /\.(png|jpe?g|gif|webp|pdf)$/i;

/** A path as a ref keeps it: no trailing slash, and relative to the chat's folder when it is inside it. */
async function refPath(chatId: string, raw: string): Promise<string> {
  const path = raw.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/")) return path;
  const folder = (await window.jai?.chatWorkspace?.(chatId))?.folder?.replace(/\/+$/, "");
  return folder && path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path;
}

/**
 * Add to Context on a file or folder. A path outside the chat's folder stays absolute. An image or a PDF is attached whole, since a
 * path alone would not show it to the model.
 */
export async function addPathToContext(chatId: string, raw: string, kind: "file" | "folder") {
  const path = await refPath(chatId, raw).catch(() => raw);
  if (kind === "file" && wholeFile.test(path) && attach) {
    // A file outside the chat's folder is read by its own path, as the preview reads it.
    const answer = await (path.startsWith("/")
      ? window.jai?.readFilePath?.(path, chatId, true)
      : window.jai?.readFile?.(chatId, path));
    if (answer?.ok && answer.bytes) {
      // The same file twice is one attachment.
      const have = chatStore.getChat(chatId)?.draftAttachments ?? [];
      if (have.some((a) => a.filename === answer.name && a.byteSize === answer.size)) return;
      attach(chatId, [new File([answer.bytes as BlobPart], answer.name, { type: answer.mime })]);
      return;
    }
  }
  addRef(chatId, { id: newRefId(), kind, path });
}
