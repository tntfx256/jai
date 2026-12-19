import type { Deed, Notice, RuleResult } from "./notificationRules";

/** What the main process is given for a macOS notification: shown only while JAI is behind. */
export type SystemNotice = {
  key: string;
  title: string;
  subtitle?: string;
  body: string;
  button?: string;
};
export type NotifyAPI = {
  /**
   * Posts a macOS notification unless JAI's window is the active one; says whether it is. While Ghost mode is on nothing is posted, and the
   * answer says `paused`.
   */
  notify(notice: SystemNotice): Promise<{ focused: boolean; paused?: boolean }>;
  notifyClear(key: string): Promise<void>;
  onNotificationOpen(callback: (event: { key: string; button: boolean }) => void): () => void;
};

/** The button a macOS notification gets: one, and only for what can be done without looking first. */
const button = (notice: Notice) =>
  notice.actions.find((action) =>
    ["resume-queue", "resume-reports", "reveal"].includes(action.deed.do),
  );

/** The notices there are: which are toasts now, and what acting on one does. Kept apart from React so that it can be tested. */
export function createNotificationCenter({
  api,
  active,
  run,
}: {
  api: () => NotifyAPI | undefined;
  /** The chat on show. */
  active: () => string;
  run: (deed: Deed) => void;
}) {
  let toasts: readonly Notice[] = [];
  const known = new Map<string, Notice>();
  const listeners = new Set<() => void>();
  const publish = (next: readonly Notice[]) => {
    toasts = next;
    for (const listener of listeners) listener();
  };
  const drop = (key: string) => {
    if (toasts.some((notice) => notice.key === key))
      publish(toasts.filter((notice) => notice.key !== key));
  };
  const remove = (key: string) => {
    drop(key);
    if (known.delete(key)) void api()?.notifyClear(key);
  };

  async function raise(notice: Notice) {
    known.set(notice.key, notice);
    drop(notice.key);
    const act = button(notice);
    const answer = await api()
      ?.notify({
        key: notice.key,
        title: notice.title,
        subtitle: notice.source,
        body: notice.body ?? "",
        button: act?.label,
      })
      .catch(() => undefined);
    // Settled or replaced while the main process was asked.
    if (known.get(notice.key) !== notice) return;
    const focused = answer?.focused ?? true;
    // Ghost mode pauses the macOS banner: the notice is shown here, in the protected window, whatever its kind.
    const paused = answer?.paused === true;
    // What is on screen needs no toast.
    if (focused && notice.chatId && notice.chatId === active())
      return void known.delete(notice.key);
    // Behind: what needs you also waits here for your return; the rest was said by the system.
    if (focused || paused || notice.needsYou)
      publish([notice, ...toasts.filter((n) => n.key !== notice.key)]);
  }

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    toasts: () => toasts,
    apply({ raise: raised, clear }: RuleResult) {
      for (const key of clear) remove(key);
      for (const notice of raised) void raise(notice);
    },
    /**
     * The main process raised a notice itself (a schedule's run that failed or waits, a permission sheet) while Ghost mode paused the macOS
     * banner: this toast is the only way it is shown. It waits until acted on. A run's notice opens its chat.
     */
    showPaused({
      key,
      title,
      body,
      kind,
    }: {
      key: string;
      title: string;
      body?: string;
      kind?: string;
    }) {
      const chatId = key.startsWith("run:") ? key.slice(4) : undefined;
      const notice: Notice = {
        key,
        kind: kind === "question" || kind === "failed" ? kind : "paused",
        title,
        body,
        actions: chatId
          ? [{ label: "Open Chat", primary: true, deed: { do: "open-run", chatId } }]
          : [],
        needsYou: true,
      };
      known.set(key, notice);
      publish([notice, ...toasts.filter((n) => n.key !== key)]);
    },
    /**
     * A line JAI says about itself, in its own window, with no macOS banner and no chat: it stays until closed (the first-launch line about
     * the menu bar, docs/design/fullscreen-overlay.md: said once, and a missed one cannot be got back). Shown again with the same key it
     * replaces itself.
     */
    showLocal({ key, title, body }: { key: string; title: string; body?: string }) {
      const notice: Notice = {
        key,
        kind: "announcement",
        title,
        body,
        actions: [],
        needsYou: true,
      };
      publish([notice, ...toasts.filter((n) => n.key !== key)]);
    },
    /** The person put it away: the toast only. Its macOS notification stays in the system's list until the thing is settled. */
    dismiss: drop,
    dismissAll: () => publish([]),
    /** A chat was opened: what its toasts say is on screen now. */
    opened(chatId: string) {
      for (const notice of toasts.filter((n) => n.chatId === chatId)) remove(notice.key);
    },
    act(key: string, index: number) {
      const deed = known.get(key)?.actions[index]?.deed;
      if (!deed) return;
      remove(key);
      run(deed);
    },
    /** A macOS notification was clicked: its button's deed, or the place it is about. */
    fromSystem({ key, button: pressed }: { key: string; button: boolean }) {
      const notice = known.get(key);
      if (!notice) return;
      const action = pressed
        ? button(notice)
        : (notice.actions.find((a) =>
            ["open", "work", "reveal", "providers"].includes(a.deed.do),
          ) ?? undefined);
      if (!action) return;
      remove(key);
      run(action.deed);
    },
  };
}
export type NotificationCenter = ReturnType<typeof createNotificationCenter>;
