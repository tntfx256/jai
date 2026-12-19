import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { inspectorWidth } from "./inspectorRules";
import type { MacFrameHandle } from "./MacFrame";

/**
 * The docked inspector's width, kept for each chat. One map in localStorage, chat id to pixels, the chats resized last kept, at most `limit`.
 * A chat with no width of its own opens at the pane's default.
 */
export const inspectorWidthsKey = "jai-inspector-widths";
export const inspectorWidthsLimit = 200;

type Store = Pick<Storage, "getItem" | "setItem">;

/** The widths kept, in the order they were last set (oldest first). Anything unreadable is an empty map. */
export function readInspectorWidths(
  store: Store | undefined = globalStorage(),
): Map<string, number> {
  try {
    const parsed: unknown = JSON.parse(store?.getItem(inspectorWidthsKey) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    return new Map(
      Object.entries(parsed).filter(
        (entry): entry is [string, number] =>
          typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] > 0,
      ),
    );
  } catch {
    return new Map();
  }
}

/** Keeps a chat's width (whole pixels), as the one set last; the oldest go past the limit. The map is changed in place and written. */
export function saveInspectorWidth(
  widths: Map<string, number>,
  chatId: string,
  pixels: number,
  store: Store | undefined = globalStorage(),
  limit = inspectorWidthsLimit,
): void {
  const width = Math.round(pixels);
  if (!chatId || !(width > 0) || widths.get(chatId) === width) return;
  widths.delete(chatId);
  widths.set(chatId, width);
  while (widths.size > limit) widths.delete(widths.keys().next().value as string);
  try {
    store?.setItem(inspectorWidthsKey, JSON.stringify(Object.fromEntries(widths)));
  } catch {
    /* kept for this run only */
  }
}

function globalStorage(): Store | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/**
 * The open chat's inspector width: `width` is what the docked inspector opens at (the chat's own, else the pane's), and `onResize` keeps a
 * width the person dragged to for the chat. Switching chats with the inspector open brings the next chat's width back (its own, else the
 * pane's, else the shared default). `width` is taken when the chat, the pane or the open state changes and after a width is kept, never
 * during a drag: a panel whose default size changes under a drag ends the drag. MacFrame reports only the person's resizes, so a restore, a window or
 * sidebar that squeezes the inspector, or a pane widened by the app is never kept.
 */
export function useChatInspectorWidth({
  chatId,
  open,
  paneWidth,
  frame,
}: {
  chatId: string | undefined;
  open: boolean;
  paneWidth: number | undefined;
  frame: RefObject<MacFrameHandle | null>;
}): { width: number | undefined; onResize: (pixels: number) => void } {
  const [widths] = useState(() => readInspectorWidths());
  // Counts the widths kept: the width the panel opens at is taken again after each (it is mounted again when the sheet becomes a panel).
  const [kept, setKept] = useState(0);
  const shown = useRef(chatId);
  useEffect(() => {
    // A closed panel keeps the width it last had, maybe another chat's: opening it restores this chat's.
    if (!open) {
      shown.current = undefined;
      return;
    }
    if (shown.current === chatId) return;
    const wanted = (chatId && widths.get(chatId)) || paneWidth || inspectorWidth;
    // Marked as shown only once restored: an effect run again before the frame (the pane changed with the chat) restores again.
    const handle = requestAnimationFrame(() => {
      shown.current = chatId;
      const pixels = frame.current?.inspectorPixels() ?? 0;
      if (pixels <= 0 || pixels === wanted) return;
      // A pixel off first: a panel that was closed can already hold `wanted` as its own size while it is drawn at another, and would
      // then take a resize to `wanted` as no change.
      frame.current?.resizeInspector(wanted + 1);
      frame.current?.resizeInspector(wanted);
    });
    return () => cancelAnimationFrame(handle);
  }, [chatId, open, paneWidth, widths, frame]);
  const onResize = useCallback(
    (pixels: number) => {
      if (!chatId) return;
      saveInspectorWidth(widths, chatId, pixels);
      setKept((count) => count + 1);
    },
    [chatId, widths],
  );
  // Taken again only when the chat, the pane or the open state changes: the map changes under every drag.
  const width = useMemo(
    () => (chatId && widths.get(chatId)) || paneWidth,
    [chatId, open, paneWidth, widths, kept],
  );
  return { width, onResize };
}
