import * as React from "react";
import type { AttachmentSummary } from "@jai/plugin-api/contracts";
import { createThumbnailQueue } from "./attachmentHelpers";

/**
 * The `blob:` URLs of image thumbnails, by chat. They are read for the chat on screen (and kept for the chats left), so a chat
 * switched back to shows its images at once. At most `MAX_THUMB_URLS` are kept: the oldest go first, and a chat on screen (the open
 * chat) never loses one. A URL is revoked only when it is dropped for that, or when its chat is deleted. Nothing
 * revokes them when a component unmounts, so a mount that is undone and done again (StrictMode's) keeps what it had.
 */
export const MAX_THUMB_URLS = 150;

export interface ThumbStoreApi {
  fetchThumb(
    chatId: string,
    attachmentId: string,
  ): Promise<{ mimeType: string; bytes?: Uint8Array }>;
  /** Made from the bytes of a thumbnail. The default is a `blob:` URL. */
  createUrl?(bytes: Uint8Array, mimeType: string): string;
  revokeUrl?(url: string): void;
}

/** A picture is asked for under the chat's generation (how many times the chat was forgotten), so that a request from before is not this one. */
const keyOf = (chatId: string, generation: number, attachmentId: string) =>
  `${chatId}:${generation}:${attachmentId}`;
const NONE: Readonly<Record<string, string>> = Object.freeze({});

export function createThumbStore(api: ThumbStoreApi, { max = MAX_THUMB_URLS } = {}) {
  const createUrl =
    api.createUrl ??
    ((bytes: Uint8Array, mimeType: string) =>
      URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mimeType })));
  const revokeUrl = api.revokeUrl ?? ((url: string) => URL.revokeObjectURL(url));
  // Least recently used first.
  const entries = new Map<string, { chatId: string; attachmentId: string; url: string }>();
  // What each chat shows, as one object that changes only when that chat's URLs do.
  const snapshots = new Map<string, Readonly<Record<string, string>>>();
  const listeners = new Map<string, Set<() => void>>();
  let pinned = new Set<string>();
  // How many times each chat was forgotten. A picture that was asked for before, and arrives after, is not for the chat as it is now.
  const generations = new Map<string, number>();
  const generationOf = (chatId: string) => generations.get(chatId) ?? 0;

  const refresh = (chatId: string) => {
    const next: Record<string, string> = {};
    for (const entry of entries.values())
      if (entry.chatId === chatId) next[entry.attachmentId] = entry.url;
    if (Object.keys(next).length) snapshots.set(chatId, next);
    else snapshots.delete(chatId);
    for (const callback of listeners.get(chatId) ?? []) callback();
  };
  const drop = (key: string) => {
    const entry = entries.get(key);
    if (!entry) return;
    revokeUrl(entry.url);
    entries.delete(key);
    refresh(entry.chatId);
  };
  const evict = () => {
    if (entries.size <= max) return;
    for (const [key, entry] of entries) {
      if (entries.size <= max) return;
      if (!pinned.has(entry.chatId)) drop(key);
    }
  };

  const queue = createThumbnailQueue({
    maxConcurrency: 3,
    fetchThumb: api.fetchThumb,
    onLoaded: (task, res) => {
      // The chat was deleted after this was asked for: nothing is made for it, so there is no URL to revoke later.
      if (task.key !== keyOf(task.chatId, generationOf(task.chatId), task.attachmentId)) return;
      // Two requests for one image (a chat asked for again) make one URL.
      if (entries.has(task.key)) return;
      entries.set(task.key, {
        chatId: task.chatId,
        attachmentId: task.attachmentId,
        url: createUrl(res.bytes, res.mimeType || task.mimeType),
      });
      refresh(task.chatId);
      evict();
    },
  });

  return {
    /** A chat's thumbnail URLs by attachment id. The same object until one of them changes. */
    getChatUrls: (chatId: string): Readonly<Record<string, string>> =>
      snapshots.get(chatId) ?? NONE,
    subscribe(chatId: string, callback: () => void) {
      let set = listeners.get(chatId);
      if (!set) listeners.set(chatId, (set = new Set()));
      set.add(callback);
      return () => {
        set.delete(callback);
        if (!set.size && listeners.get(chatId) === set) listeners.delete(chatId);
      };
    },
    /** The chats on screen: their URLs are never dropped for the cap. */
    setPinned(chatIds: readonly (string | null | undefined)[]) {
      pinned = new Set(chatIds.filter((id): id is string => Boolean(id)));
      evict();
    },
    /** The images the chat on screen needs, newest first: the ones not read yet are, three at a time, and the ones kept are used again. */
    want(chatId: string, attachments: readonly Pick<AttachmentSummary, "id" | "mimeType">[]) {
      const generation = generationOf(chatId);
      const tasks = attachments.map((att) => ({
        key: keyOf(chatId, generation, att.id),
        chatId,
        attachmentId: att.id,
        mimeType: att.mimeType,
      }));
      for (const { key } of tasks) {
        const entry = entries.get(key);
        if (entry) {
          entries.delete(key);
          entries.set(key, entry);
        }
      }
      queue.sync(tasks, (key) => entries.has(key));
    },
    /** The chat was deleted: its URLs are revoked, and a picture still on its way is dropped when it arrives. */
    forgetChat(chatId: string) {
      generations.set(chatId, generationOf(chatId) + 1);
      for (const [key, entry] of entries)
        if (entry.chatId === chatId) {
          revokeUrl(entry.url);
          entries.delete(key);
        }
      refresh(chatId);
    },
    size: () => entries.size,
    /** Stops reading and revokes every URL: for a test, never for an unmounting component. */
    dispose() {
      queue.dispose();
      for (const entry of entries.values()) revokeUrl(entry.url);
      const chats = new Set([...entries.values()].map((entry) => entry.chatId));
      entries.clear();
      for (const chatId of chats) refresh(chatId);
    },
  };
}

export type ThumbStore = ReturnType<typeof createThumbStore>;

export const thumbStore: ThumbStore = createThumbStore({
  fetchThumb: (chatId, attachmentId) => window.jai.previewAttachment(chatId, attachmentId, "thumb"),
});

/** The thumbnail URLs of one chat, by attachment id. */
export function useChatThumbs(chatId: string | null | undefined): Readonly<Record<string, string>> {
  const subscribe = React.useCallback(
    (callback: () => void) => (chatId ? thumbStore.subscribe(chatId, callback) : () => {}),
    [chatId],
  );
  return React.useSyncExternalStore(subscribe, () =>
    chatId ? thumbStore.getChatUrls(chatId) : NONE,
  );
}
