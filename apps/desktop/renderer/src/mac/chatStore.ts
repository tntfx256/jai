// The window's chats: the store and its hooks are @jai/chat-state's (the phone uses them too); this file is the Mac's part, the engine
// behind `window.jai`.
import { createChatStore } from "@jai/chat-state/store";
import { createChatHooks } from "@jai/chat-state/hooks";

export * from "@jai/chat-state/store";

/** The window's chats, reading the engine through `window.jai`. */
export const chatStore = createChatStore({
  listChatSummaries: () => window.jai.listChatSummaries(),
  getChat: (id) => window.jai.getChat(id),
  createChat: () => window.jai.createChat(),
  setPreferredRoute: (id, route) => window.jai.setPreferredRoute(id, route),
  setPreferredEffort: (id, effort) => window.jai.setPreferredEffort(id, effort),
});

export const { useChatSummaries, useChatSummary, useLoadedChat, useLoadFailure, useDraft } =
  createChatHooks(chatStore);
