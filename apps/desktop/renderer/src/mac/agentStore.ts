import * as React from "react";
import type { ListedAgent } from "./agentCards";

/**
 * The agents each chat has started, as the engine lists them. One list per chat, read through `useChatAgents(chatId)`: a list that
 * changes notifies the readers of that chat and no one else, so the agents of a chat in the background cost the open chat nothing.
 */
const NONE: readonly ListedAgent[] = Object.freeze([]);

export function createAgentStore() {
  const lists = new Map<string, readonly ListedAgent[]>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    /** The agents of every chat the engine has listed. An agent that works was listed when it started. */
    all: (): readonly ListedAgent[] => [...lists.values()].flat(),
    get: (chatId: string): readonly ListedAgent[] => lists.get(chatId) ?? NONE,
    set(chatId: string, agents: readonly ListedAgent[]) {
      // The engine lists the agents each time a chat is opened, and most chats have none: no agents again is not a change, and does not
      // draw the chat's readers again. (A list with agents always does: a working agent's card counts its time from the render.)
      if (!agents.length && !(lists.get(chatId) ?? NONE).length) return;
      lists.set(chatId, agents);
      for (const callback of listeners.get(chatId) ?? []) callback();
    },
    /** The chat is gone. */
    forget(chatId: string) {
      if (!lists.delete(chatId)) return;
      for (const callback of listeners.get(chatId) ?? []) callback();
    },
    subscribe(chatId: string, callback: () => void) {
      let set = listeners.get(chatId);
      if (!set) listeners.set(chatId, (set = new Set()));
      set.add(callback);
      return () => {
        set.delete(callback);
        if (!set.size && listeners.get(chatId) === set) listeners.delete(chatId);
      };
    },
  };
}

export type AgentStore = ReturnType<typeof createAgentStore>;

export const agentStore: AgentStore = createAgentStore();

/** The agents of one chat; an empty list (the same one each time) for a chat with none or no chat. */
export function useChatAgents(chatId: string | null | undefined): readonly ListedAgent[] {
  const subscribe = React.useCallback(
    (callback: () => void) => (chatId ? agentStore.subscribe(chatId, callback) : () => {}),
    [chatId],
  );
  return React.useSyncExternalStore(subscribe, () => (chatId ? agentStore.get(chatId) : NONE));
}
