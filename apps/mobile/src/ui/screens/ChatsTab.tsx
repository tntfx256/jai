import {
  ChatsScreen,
  CouldntStartScreen,
  StartingScreen,
  type ChatListSection,
} from "@jai/phone-ui/screens";
import type { Platform } from "@jai/phone-ui/parts";
import { formatWhen } from "../format.ts";
import { navigation } from "../nav.ts";
import { usePhone, useView, type PhoneData } from "../state.ts";

type Ready = Extract<PhoneData, { phase: "ready" }>;

/** A last message as a line of plain words: the Markdown's marks (a list's dash, emphasis, code, a link's address) are left out. */
export function plainPreview(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/```+/g, " ")
    .replace(/(\*\*|__|\*|`)/g, "")
    .replace(/^\s*(#{1,6}|[-*+]|\d+\.|>)\s+/gm, "")
    .replace(/\s(#{1,6}|[-*+])\s+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The chats in the layout's order: those outside any folder, then each folder's. */
export function chatSections(
  summaries: readonly { id: string; title: string; status: string; lastUsedAt: string }[],
  data: Ready,
  search: string,
  now?: Date,
): ChatListSection[] {
  const byId = new Map(summaries.map((s) => [s.id, s]));
  const needle = search.trim().toLowerCase();
  const section = (ids: readonly string[], folder?: string): ChatListSection => ({
    ...(folder !== undefined ? { folder } : {}),
    chats: ids.flatMap((id) => {
      const chat = byId.get(id);
      if (!chat) return [];
      const title = chat.title.trim() || "New chat";
      if (needle && !title.toLowerCase().includes(needle)) return [];
      return [
        {
          id,
          title,
          preview: plainPreview(data.previews.get(id) ?? ""),
          when: formatWhen(chat.lastUsedAt, now),
          ...(chat.status === "running" ? { state: "working" as const } : {}),
        },
      ];
    }),
  });
  // A chat the layout does not place yet (made a moment ago) is shown with the ones outside any folder, newest first.
  const placed = new Set(Object.values(data.layout.items).flat());
  const loose = summaries.filter((s) => !placed.has(s.id)).map((s) => s.id);
  return [
    section([...loose, ...(data.layout.items[""] ?? [])]),
    ...data.layout.folders.map((folder) =>
      section(data.layout.items[folder.id] ?? [], folder.name),
    ),
  ];
}

export function ChatsTab({ platform }: { platform: Platform }) {
  const { data, model, search, setSearch } = useView();
  const summaries = usePhone().useChatSummaries();
  if (data.phase === "loading") return <StartingScreen platform={platform} />;
  if (data.phase === "failed") return <CouldntStartScreen onRetry={() => location.reload()} />;
  // Only "none" is claimed: while the models are being read, or could not be, the list shows as it would with one.
  const mode = summaries.length > 0 ? "list" : model === "none" ? "first" : "empty";
  return (
    <ChatsScreen
      platform={platform}
      mode={mode}
      sections={chatSections(summaries, data, search)}
      search={search}
      onSearch={setSearch}
      onOpen={navigation.openChat}
      onNew={() => navigation.openPage("new-chat")}
      onAddModel={() => navigation.openSettingsPage("providers")}
      onTab={navigation.openTab}
    />
  );
}
