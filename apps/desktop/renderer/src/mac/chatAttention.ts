import { useMemo, useRef } from "react";
import { needsYou } from "@jai/engine/composer";

/**
 * What a chat's row says about it, as a dot (docs/design/chat-status.md): working (an outlined dot), done, needs you, error,
 * interrupted. The chat in front says nothing. Done, error and interrupted are things to look at: opening the chat clears them, until
 * the status changes again. Working and needs-you are true while they last, so they show whenever the chat is not in front.
 */
export type Attention = "working" | "done" | "question" | "error" | "interrupted";

/** The dot's spoken name and the row's tooltip. */
export const attentionWord: Record<Attention, string> = {
  working: "Working",
  done: "Done",
  question: "Needs you",
  error: "Error",
  interrupted: "Interrupted",
};

type Seen = {
  status: string;
  /** A reply ended while the chat was not in front, and nobody has opened it since. */
  done: boolean;
  errorSeen: boolean;
  interruptedSeen: boolean;
};

/** The part of a chat summary the dot reads. */
export type AttentionChat = {
  id: string;
  role?: string;
  status?: string;
  decision?: unknown;
  inbox?: { waiting?: string | null } | null;
};

/**
 * Remembers what the user has seen, for as long as JAI runs: nothing is saved. A chat is first seen with the status it has then, so
 * an error or an interrupted chat from before shows its dot until it is opened, and a reply that ended before is not "done".
 */
export function createAttention() {
  const seen = new Map<string, Seen>();
  return {
    /** Takes in the chats as they are now and the chat in front, and answers each chat's dot. */
    observe(chats: readonly AttentionChat[], active: string | null): Map<string, Attention | null> {
      const result = new Map<string, Attention | null>();
      const present = new Set<string>();
      for (const chat of chats) {
        if (chat.role === "agent") continue;
        present.add(chat.id);
        const front = chat.id === active;
        const status = chat.status ?? "idle";
        let mark = seen.get(chat.id);
        if (!mark) {
          mark = { status, done: false, errorSeen: front, interruptedSeen: front };
          seen.set(chat.id, mark);
        } else if (mark.status !== status) {
          if (mark.status === "running" && status === "idle") mark.done = !front;
          if (status === "running") mark.done = false;
          if (status === "error") mark.errorSeen = front;
          if (status === "interrupted") mark.interruptedSeen = front;
          mark.status = status;
        }
        if (front) {
          mark.done = false;
          mark.errorSeen = true;
          mark.interruptedSeen = true;
        }
        result.set(
          chat.id,
          front
            ? null
            : needsYou(chat)
              ? "question"
              : status === "error" && !mark.errorSeen
                ? "error"
                : status === "interrupted" && !mark.interruptedSeen
                  ? "interrupted"
                  : status === "running"
                    ? "working"
                    : mark.done
                      ? "done"
                      : null,
        );
      }
      for (const id of seen.keys()) if (!present.has(id)) seen.delete(id);
      return result;
    },
  };
}

/** The dot of each chat in the list, given the chat in front. */
export function useChatAttention(
  chats: readonly AttentionChat[],
  active: string | null,
): (id: string) => Attention | null {
  const attention = useRef<ReturnType<typeof createAttention>>(null);
  attention.current ??= createAttention();
  const dots = useMemo(() => attention.current!.observe(chats, active), [chats, active]);
  return (id) => dots.get(id) ?? null;
}
