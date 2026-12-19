import * as React from "react";
import { baseName, type Ref } from "@jai/plugin-api/refs";
import { chatStore } from "./chatStore";
import { when } from "./useRefPicker";

/**
 * The line under a referenced chat's name: "Chat · yesterday". Read as it is drawn, so a transcript does not follow the chat list.
 */
export function describeRef(ref: Ref): string | undefined {
  if (ref.kind !== "chat") return undefined;
  const chat = chatStore.getSummary(ref.chatId);
  const day = when(chat?.lastUsedAt ? String(chat.lastUsedAt) : undefined);
  // A schedule's run is a chat too, named as one (docs/design/schedule-chat.md).
  const kind = chat?.scheduleId ? "Run" : "Chat";
  return day ? `${kind} · ${day}` : kind;
}

/** Why a waiting ref cannot be sent, by id: its chat was deleted, or its file or folder is gone. */
export function useRefErrors(chatId: string, refs: readonly Ref[]): Record<string, string> {
  // Changes only when a referenced chat comes or goes.
  const deleted = React.useSyncExternalStore(chatStore.subscribeList, () =>
    refs
      .filter((ref) => ref.kind === "chat" && !chatStore.getSummary(ref.chatId))
      .map((ref) => ref.id)
      .join("\n"),
  );
  const [gone, setGone] = React.useState<Record<string, string>>({});
  const paths = refs.filter(
    (ref) => (ref.kind === "file" || ref.kind === "folder") && !ref.path.startsWith("/"),
  ) as Extract<Ref, { kind: "file" | "folder" }>[];
  const key = paths.map((ref) => `${ref.id}\n${ref.path}`).join("\n");
  React.useEffect(() => {
    let stale = false;
    const check = async () => {
      const missing: Record<string, string> = {};
      for (const ref of paths) {
        const parent = ref.path.split("/").slice(0, -1).join("/");
        const listed = await window.jai?.listFiles?.(chatId, parent);
        if (!listed) continue;
        const there =
          listed.ok &&
          (listed.more || listed.entries.some((entry) => entry.name === baseName(ref.path)));
        if (!there && (listed.ok || listed.code === "gone"))
          missing[ref.id] = `${ref.kind === "file" ? "File" : "Folder"} not found. Remove to send.`;
      }
      if (!stale) setGone(missing);
    };
    void check().catch(() => {});
    return () => {
      stale = true;
    };
  }, [chatId, key]);
  const errors: Record<string, string> = {};
  for (const ref of refs) {
    if (gone[ref.id]) errors[ref.id] = gone[ref.id];
    if (deleted.split("\n").includes(ref.id)) errors[ref.id] = "Chat deleted. Remove to send.";
  }
  return errors;
}
