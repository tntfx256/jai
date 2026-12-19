import * as React from "react";
import type { ChatSummary } from "@jai/plugin-api/contracts";
import type { Chat, ChatStore } from "./store.ts";

const subscribeNothing = () => () => {};

/** The hooks that read a chat store: one `useSyncExternalStore` each, so a component re-renders only for what it reads. */
export function createChatHooks(chatStore: ChatStore) {
  /** Every chat's summary, in the list's order. Changes when any summary does, and when a chat comes or goes. */
  function useChatSummaries(): readonly ChatSummary[] {
    return React.useSyncExternalStore(chatStore.subscribeList, chatStore.getSummaries);
  }
  /** One chat's summary, which changes only with that chat's. */
  function useChatSummary(id: string | null | undefined): ChatSummary | undefined {
    const subscribe = React.useCallback(
      (callback: () => void) =>
        id ? chatStore.subscribeSummary(id, callback) : subscribeNothing(),
      [id],
    );
    return React.useSyncExternalStore(subscribe, () => (id ? chatStore.getSummary(id) : undefined));
  }
  /** One chat's full copy, or undefined while it is not loaded. */
  function useLoadedChat(id: string | null | undefined): Chat | undefined {
    const subscribe = React.useCallback(
      (callback: () => void) => (id ? chatStore.subscribeChat(id, callback) : subscribeNothing()),
      [id],
    );
    return React.useSyncExternalStore(subscribe, () => (id ? chatStore.getChat(id) : undefined));
  }
  /** Why the last read of a chat failed, or undefined when it has not (it is read again each time the chat is asked for). */
  function useLoadFailure(id: string | null | undefined): unknown {
    const subscribe = React.useCallback(
      (callback: () => void) =>
        id ? chatStore.subscribeLoadFailure(id, callback) : subscribeNothing(),
      [id],
    );
    return React.useSyncExternalStore(subscribe, () =>
      id ? chatStore.getLoadFailure(id) : undefined,
    );
  }
  /** What is typed in a chat's composer, or undefined when the chat has no draft entry. */
  function useDraft(id: string | null | undefined): string | undefined {
    const subscribe = React.useCallback(
      (callback: () => void) => (id ? chatStore.subscribeDraft(id, callback) : subscribeNothing()),
      [id],
    );
    return React.useSyncExternalStore(subscribe, () => (id ? chatStore.getDraft(id) : undefined));
  }
  return { useChatSummaries, useChatSummary, useLoadedChat, useLoadFailure, useDraft };
}
