import * as React from "react";
import { ChatSessionView } from "./ChatSessionView";
import { ChatIdContext } from "./LinkMenu";
import { PLANNER_REFRESH } from "./PlannerCards";
import { PlannerChatPage } from "./Planner";
import { ensureChat } from "./ScheduleChatHost";
import { setOpenChat } from "./refStore";

/**
 * The Planner's page (docs/design/planner.md, "the chat is the Planner"): its own chat, laid out as any chat, with today as the first card
 * of a new day and the day, week, event and todo cards in the transcript. The page opens the chat and the main process writes today's card
 * first; the cards draw themselves from the Planner's store (PlannerCards.tsx). The Calendar and Todos panes are beside it, in the
 * inspector (PlannerPanesHost.tsx).
 */

type PlannerApi = { open(): Promise<string> };
const planner = () => (window as unknown as { jai: { planner?: PlannerApi } }).jai.planner;

/** How often the cards read again while the page is open, varied by a quarter (as Google asks); none while it is closed. */
export const REFRESH_MS = 5 * 60_000;

let shown: string | null = null;
/** The Planner's chat while its page is up: it counts as seen for notifications, and its errors are shown. */
export const shownPlannerChat = () => shown;

/**
 * While the Planner is open: its cards and its panes read again on coming back to the window and every few minutes, and on a new day
 * that day's card is written. `onChat` is given the chat's id (after it is read into the store), `onError` why it can't be.
 */
export function usePlannerRefresh(
  onChat?: (id: string) => void,
  onError?: (message: string) => void,
) {
  const handlers = React.useRef({ onChat, onError });
  handlers.current = { onChat, onError };
  React.useEffect(() => {
    let live = true;
    const open = () => {
      const api = planner();
      if (!api) {
        handlers.current.onError?.("The Planner isn’t available in this build.");
        return;
      }
      api
        .open()
        .then(async (id) => {
          await ensureChat(id);
          if (live) handlers.current.onChat?.(id);
        })
        .catch(
          (e: unknown) => live && handlers.current.onError?.(String((e as Error)?.message ?? e)),
        );
    };
    open();
    const refresh = () => window.dispatchEvent(new window.CustomEvent(PLANNER_REFRESH));
    // Coming back to the window reads again, and on a new day writes that day's card.
    const again = () => {
      if (document.visibilityState === "hidden") return;
      open();
      refresh();
    };
    window.addEventListener("focus", again);
    let timer: ReturnType<typeof setTimeout>;
    const later = () => {
      timer = setTimeout(
        () => {
          again();
          later();
        },
        REFRESH_MS * (0.75 + Math.random() / 2),
      );
    };
    later();
    return () => {
      live = false;
      clearTimeout(timer);
      window.removeEventListener("focus", again);
    };
  }, []);
}

/**
 * The Planner's chat view. Mounted is on screen. Its links and file paths open as any chat's do, in the Browser and Files panes of the
 * inspector, which are the Planner chat's own while its page is up (JaiApp.tsx).
 */
function PlannerChat({ chatId, error }: { chatId: string | null; error: string }) {
  React.useEffect(() => {
    if (!chatId) return;
    shown = chatId;
    // Add to Context from its transcript goes to its own box. Leaving the page, JaiApp gives the open chat back to the chat on show.
    setOpenChat(chatId);
    return () => {
      if (shown === chatId) shown = null;
    };
  }, [chatId]);
  if (error)
    return (
      <p className="sc-hint" data-error role="alert">
        {error}
      </p>
    );
  return chatId ? (
    <ChatIdContext.Provider value={chatId}>
      <ChatSessionView key={chatId} chatId={chatId} />
    </ChatIdContext.Provider>
  ) : null;
}

export function PlannerHost() {
  const [chatId, setChatId] = React.useState<string | null>(null);
  const [error, setError] = React.useState("");
  usePlannerRefresh(setChatId, setError);
  return (
    <PlannerChatPage>
      <PlannerChat chatId={chatId} error={error} />
    </PlannerChatPage>
  );
}
