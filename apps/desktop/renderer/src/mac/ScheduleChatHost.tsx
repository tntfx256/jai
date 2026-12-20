import { visible } from "./visible";
import * as React from "react";
import { MessageSquareText } from "lucide-react";
import type { Chat } from "./chatStore";
import { ChatSessionView } from "./ChatSessionView";
import { chatStore } from "./chatStore";
import type { PaneTab } from "./InspectorPanes";
import { ChatIdContext, LinkRouteContext, PathRouteContext, type LinkRoute } from "./LinkMenu";
import { addRef, getDraftRefs, newRefId, setOpenChat } from "./refStore";
import { ScheduleChatEmpty, ScheduleChatPane, type RunData } from "./Schedules";
import { scheduleChatOf, scheduleOf, useSchedulesOverview } from "./SchedulesHost";

/**
 * A schedule's own chat in the inspector, beside its page (docs/design/schedule-chat.md): the app's chat view on a chat the chat list
 * leaves out, whose model reads the schedule's runs and changes it through cards.
 */

export const scheduleChatTab: PaneTab = { id: "chat", label: "Chat", Icon: MessageSquareText };

type ChatApi = {
  getChat(id: string): Promise<Chat>;
  saveDraft(id: string, text: string): Promise<unknown>;
};
const jai = () => (window as unknown as { jai: ChatApi }).jai;

let shown: string | null = null;
/** The schedule's chat on screen in the inspector, if any: it counts as seen for notifications, and its errors are shown. */
export const shownScheduleChat = () => shown;

// Its links leave the app: the inspector shows this chat, not the Browser or Files pane they would open in.
const systemLinks: LinkRoute = {
  open: (href) => {
    void (window as unknown as { jai: { openLink(href: string): Promise<unknown> } }).jai.openLink(
      href,
    );
  },
};
const ownAppPaths = (chatId: string | null, path: string) => {
  void (
    window as unknown as {
      jai: { openPath?(chatId: string | null, path: string): Promise<unknown> };
    }
  ).jai.openPath?.(chatId, path);
};

/** A chat the chat list leaves out (a schedule's, a run's) is read into the store, so its view, refs and draft work. */
export async function ensureChat(chatId: string) {
  if (chatStore.getSummary(chatId)) return;
  chatStore.addChat(await jai().getChat(chatId));
}

function putDraft(chatId: string, text: string) {
  chatStore.editDraft(chatId, text);
  void jai()
    .saveDraft(chatId, text)
    .then(() => chatStore.draftSaved(chatId, text))
    .catch(() => {});
}

const focusComposer = () =>
  // After the pane has drawn the composer.
  setTimeout(() => visible<HTMLTextAreaElement>(".sc-chat .ws-composer textarea")?.focus(), 60);

/**
 * Ask on a run: the run's chat goes into the schedule's chat as a ref, with a question when it failed. A missed run has no chat, so the
 * question names it.
 */
export async function askAboutRun(scheduleId: string, scheduleName: string, run: RunData) {
  const chatId = await scheduleChatOf(scheduleId);
  await ensureChat(chatId);
  const draft = chatStore.getDraft(chatId) ?? "";
  if (run.chatId) {
    await ensureChat(run.chatId);
    if (!getDraftRefs(chatId).some((ref) => ref.kind === "chat" && ref.chatId === run.chatId))
      addRef(chatId, {
        id: newRefId(),
        kind: "chat",
        chatId: run.chatId,
        title: `${scheduleName} · ${run.when}`,
      });
    if (!draft.trim() && run.state === "failed") putDraft(chatId, "Why did this fail?");
  } else if (!draft.trim()) putDraft(chatId, `Why was the ${run.when} run missed?`);
  focusComposer();
}

/** Mounted only while the inspector shows it, docked or as the narrow window's sheet: mounted is on screen. */
export function ScheduleChatHost({ scheduleId }: { scheduleId: string }) {
  // The schedule's name and trigger for the pane's title and box, read again when schedules change.
  const { revision } = useSchedulesOverview(false);
  const [schedule, setSchedule] = React.useState<
    Awaited<ReturnType<typeof scheduleOf>>["schedule"] | null
  >(null);
  React.useEffect(() => {
    let live = true;
    scheduleOf(scheduleId)
      .then((found) => live && setSchedule(found.schedule))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [scheduleId, revision]);
  const [chatId, setChatId] = React.useState<string | null>(null);
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    let live = true;
    // The last answer stays until this one is in: the pane is one schedule's, and this runs again when it is shown.
    setError("");
    scheduleChatOf(scheduleId)
      .then(async (id) => {
        await ensureChat(id);
        if (live) setChatId(id);
      })
      .catch((e: unknown) => live && setError(String((e as Error)?.message ?? e)));
    return () => {
      live = false;
    };
  }, [scheduleId]);
  React.useEffect(() => {
    if (!chatId) return;
    shown = chatId;
    // Add to Context from its transcript goes to its own box. Leaving the page, JaiApp gives the open chat back to the chat on show.
    setOpenChat(chatId);
    return () => {
      if (shown === chatId) shown = null;
    };
  }, [chatId]);
  const name = schedule?.name ?? "";
  return (
    <ScheduleChatPane
      schedule={{
        name,
        trigger:
          schedule?.trigger.kind === "email"
            ? { kind: "email", account: "", words: schedule.words }
            : { kind: "time", words: schedule?.words ?? "", cron: "" },
      }}
    >
      {error ? (
        <p className="sc-hint" data-error role="alert">
          {error}
        </p>
      ) : chatId ? (
        <ChatIdContext.Provider value={chatId}>
          <LinkRouteContext.Provider value={systemLinks}>
            <PathRouteContext.Provider value={ownAppPaths}>
              <ChatSessionView
                key={chatId}
                chatId={chatId}
                scheduleDiscussion
                placeholder={name ? `Ask about ${name}` : undefined}
                empty={<ScheduleChatEmpty />}
              />
            </PathRouteContext.Provider>
          </LinkRouteContext.Provider>
        </ChatIdContext.Provider>
      ) : null}
    </ScheduleChatPane>
  );
}
