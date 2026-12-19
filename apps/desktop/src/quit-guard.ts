/**
 * Quit JAI asks only while something is working (docs/design/fullscreen-overlay.md, open choice 5). Closing the window hides JAI and
 * it keeps running, so Quit JAI is the only way out and a stray ⌘Q would end a reply, an agent's work or a command. Nothing working: it
 * quits at once. The words follow the Permissions page's reopen question ("Reopening stops the 2 agents at work.").
 * Electron is never imported: main.ts gives it the count and the dialog (quit-guard.test.mjs).
 */
export type Work = { chats: number; agents: number };

/** What quitting stops, in words: empty when nothing is at work. */
export function quitWarning({ chats, agents }: Work): string {
  const parts = [
    ...(chats ? [`${chats} ${chats === 1 ? "chat" : "chats"}`] : []),
    ...(agents ? [`${agents} ${agents === 1 ? "agent" : "agents"}`] : []),
  ];
  return parts.length ? `Quitting stops the ${parts.join(" and ")} at work.` : "";
}

/**
 * Chats and agents with work running: the chats of the list the window shows (a schedule's run is not in it) and the Planner's chat, and
 * the agents of each of those chats (engine.quitCheckChats).
 */
export function countWork(
  chats: readonly { id: string; status?: string }[],
  agentsOf: (chatId: string) => readonly { workState?: string | null }[],
): Work {
  return {
    chats: chats.filter((chat) => chat.status === "running").length,
    agents: chats.reduce(
      (total, chat) =>
        total + agentsOf(chat.id).filter((agent) => agent.workState === "working").length,
      0,
    ),
  };
}

export function createQuitGuard({
  work,
  confirm,
}: {
  work: () => Work;
  /** The question, with what quitting stops: whether the person said to quit. */
  confirm: (detail: string) => Promise<boolean>;
}) {
  let open: Promise<boolean> | null = null;
  return {
    /**
     * `null`: nothing is working, so quit at once. Otherwise the question, answered true to quit. A second ⌘Q while it is on screen is
     * the same question, not another. A count that fails does not hold up a quit.
     */
    check(): Promise<boolean> | null {
      let detail = "";
      try {
        detail = quitWarning(work());
      } catch {
        return null;
      }
      if (!detail) return null;
      open ??= confirm(detail)
        .catch(() => false)
        .finally(() => {
          open = null;
        });
      return open;
    },
  };
}
