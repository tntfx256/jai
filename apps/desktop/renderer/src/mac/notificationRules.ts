import type { NotificationKind } from "./NotificationToast";

/**
 * What raises a notification and what takes it back (docs/design/notifications.md). Pure: it is told what changed and answers with notices to
 * raise and keys to clear. Only changes notify: what was already so when JAI opened is seeded and never raised.
 */

/** What an action of a notice does; the app carries it out. */
export type Deed =
  | { do: "open"; chatId: string }
  /** A schedule's run: its chat is not in the list, so it is read first (JaiApp `openChatFromSchedules`). */
  | { do: "open-run"; chatId: string }
  | { do: "answer"; chatId: string; decisionId: string; option: number }
  | { do: "resume-queue"; chatId: string }
  | { do: "resume-reports"; chatId: string }
  | { do: "providers" }
  | { do: "work"; chatId: string; agentId: string }
  | { do: "reveal"; path: string };

export type Notice = {
  /** One per event: raising the same key again replaces it. */
  key: string;
  kind: NotificationKind;
  title: string;
  /** The chat or agent it is from. */
  source?: string;
  body?: string;
  actions: { label: string; primary?: boolean; deed: Deed }[];
  /** Stays until acted on, dismissed or settled; the others leave by themselves. */
  needsYou: boolean;
  /** Not raised while this chat is in front. */
  chatId?: string;
};

type ChatView = {
  id: string;
  role?: string;
  title?: string;
  decision?: {
    id: string;
    question: string;
    options: string[];
    recommended: number;
    card?: "schedule" | "skill" | "planner";
  } | null;
  inbox?: {
    waiting?: string | null;
    items?: readonly { kind: string; sourceId?: string }[];
  } | null;
  queuedMessages?: { state?: string }[];
  queuePaused?: string | null;
  messages?: {
    id: string;
    role: string;
    content: string;
    error?: string | null;
    sender?: string | null;
  }[];
};
/** The last thing the person themselves said in a chat; an agent's report is not it. */
const theirLast = (chat: ChatView | undefined) =>
  [...(chat?.messages ?? [])]
    .reverse()
    .find((message) => message.role !== "assistant" && (message.sender ?? "user") === "user")?.id ??
  "";
type AgentView = {
  id: string;
  title: string;
  workState: string | null;
  outcome?: string | null;
};
/** How an agent that stopped working can need you: its outcome says it, whatever its work state. */
const agentTrouble: Record<string, string> = {
  failed: "Agent failed",
  blocked: "Agent blocked",
  timed_out: "Agent timed out",
};

export type RuleResult = { raise: Notice[]; clear: string[] };

const none = (): RuleResult => ({ raise: [], clear: [] });
/** One line of plain words: shown as written, only cut. A question and its answers must read as they were asked. */
const line = (text: string | null | undefined, max = 160) => {
  const plain = (text ?? "").replace(/\s+/g, " ").trim();
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain;
};
/** A reply's first words without its Markdown marks: only whole marks, so that `a > b`, C# or __name__ stay as they are. */
const prose = (markdown: string | null | undefined) =>
  line(
    (markdown ?? "")
      .replace(/```[a-z]*\n?/gi, "")
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/(?<!\w)\*\*(?=\S)([^*\n]*?\S)\*\*(?!\w)/g, "$1")
      .replace(/`([^`\n]+)`/g, "$1")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1"),
  );

export function createNotificationRules() {
  /** The open question of each chat, by its id; "" for none. */
  const asked = new Map<string, string>();
  /** The chats whose automatic replies are paused. */
  const budget = new Set<string>();
  const agents = new Map<string, { chatId: string; state: string }>();
  /** The questions raised already: one that is closed and opens again (an answer taken back) is not news. */
  const raised = new Set<string>();
  /** For a chat whose reply failed: what the person had last said then. Their saying something more settles it. */
  const failedAt = new Map<string, string>();
  /** The last full copy of a chat heard of, for the words of its next notice. */
  const copies = new Map<string, ChatView>();

  const keys = {
    question: (chatId: string) => `question:${chatId}`,
    reports: (chatId: string) => `reports:${chatId}`,
    turn: (chatId: string) => `turn:${chatId}`,
    // Apart from a finished reply: an agent's report that is answered next must not take the failure's place.
    failed: (chatId: string) => `failed:${chatId}`,
    agent: (agentId: string) => `agent:${agentId}`,
  };

  return {
    keys,
    /** The chats as they were when JAI opened: nothing here is news. */
    seed(chats: readonly ChatView[]) {
      for (const chat of chats) {
        if (!asked.has(chat.id)) asked.set(chat.id, chat.decision?.id ?? "");
        if (chat.decision) raised.add(chat.decision.id);
        if (chat.inbox?.waiting === "loop") budget.add(chat.id);
      }
    },

    /** A new copy of a chat. */
    chat(chat: ChatView, running = false): RuleResult {
      if (chat.role === "agent") return none();
      copies.set(chat.id, chat);
      const result = none();
      const source = chat.title;
      const open = chat.decision?.id ?? "";
      if (open !== (asked.get(chat.id) ?? "")) {
        asked.set(chat.id, open);
        if (!chat.decision) result.clear.push(keys.question(chat.id));
        else if (!raised.has(chat.decision.id)) {
          raised.add(chat.decision.id);
          const { id, question, options, recommended } = chat.decision;
          // The recommended answer first, then the next one: a toast has room for two.
          const order = [recommended, ...options.keys()].filter(
            (value, index, all) => all.indexOf(value) === index && options[value] !== undefined,
          );
          result.raise.push({
            key: keys.question(chat.id),
            kind: "question",
            title: "Question",
            source,
            body: line(question),
            needsYou: true,
            chatId: chat.id,
            // A schedule or skill card is answered on the card, where what it saves is shown in full: the toast only opens the chat.
            actions: [
              ...(chat.decision.card ? [] : order).slice(0, 2).map((option, index) => ({
                label: line(options[option], 40),
                primary: index === 0,
                deed: { do: "answer" as const, chatId: chat.id, decisionId: id, option },
              })),
              { label: "Open Chat", deed: { do: "open", chatId: chat.id } },
            ],
          });
        }
      }
      const paused = chat.inbox?.waiting === "loop";
      if (paused !== budget.has(chat.id)) {
        if (paused) {
          budget.add(chat.id);
          result.raise.push({
            key: keys.reports(chat.id),
            kind: "paused",
            title: waitingTitle(chat.inbox?.items),
            source,
            body:
              waitingTitle(chat.inbox?.items) === "Job results waiting"
                ? "Paused: the chat is going in circles."
                : "Paused: the chat and its agents are going in circles.",
            needsYou: true,
            chatId: chat.id,
            actions: [
              { label: "Resume", primary: true, deed: { do: "resume-reports", chatId: chat.id } },
              { label: "Open Chat", deed: { do: "open", chatId: chat.id } },
            ],
          });
        } else {
          budget.delete(chat.id);
          result.clear.push(keys.reports(chat.id));
        }
      }
      // Working again: a finished reply's word is old.
      if (running) {
        result.clear.push(keys.turn(chat.id));
        // A failure only once the person says something more (typed, or a waiting message resumed): a report's turn does not retry it.
        const then = failedAt.get(chat.id);
        if (then !== undefined && theirLast(chat) !== then) {
          failedAt.delete(chat.id);
          result.clear.push(keys.failed(chat.id));
        }
      }
      return result;
    },

    /** A chat's turn is over (`turn` from the engine). `more`: it goes on by itself, so it is not done yet. */
    turn(event: {
      chatId: string;
      messageId?: string;
      outcome?: "complete" | "failed" | "stopped";
      why?: "limit" | "signin";
      more?: boolean;
    }): RuleResult {
      const chat = copies.get(event.chatId);
      const result = none();
      const { chatId, outcome } = event;
      if (!chat || event.more || outcome === "stopped" || !outcome) return result;
      const reply = chat.messages?.find((message) => message.id === event.messageId);
      const open = { label: "Open Chat", deed: { do: "open" as const, chatId } };
      const base = { key: keys.turn(chatId), source: chat.title, chatId };
      if (outcome === "complete") {
        // A question says so itself.
        if (!chat.decision)
          result.raise.push({
            ...base,
            kind: "done",
            title: "Reply ready",
            body: prose(reply?.content),
            needsYou: false,
            actions: [open],
          });
        return result;
      }
      failedAt.set(chatId, theirLast(chat));
      const waiting = chat.queuedMessages?.length ?? 0;
      const resume = {
        label: "Resume",
        primary: true,
        deed: { do: "resume-queue" as const, chatId },
      };
      const providers = {
        label: "Open Providers",
        primary: true,
        deed: { do: "providers" as const },
      };
      const queued = waiting
        ? ` ${waiting === 1 ? "A message is" : `${waiting} messages are`} waiting.`
        : "";
      result.raise.push({
        ...base,
        key: keys.failed(chatId),
        kind: event.why === "limit" ? "limit" : "failed",
        title:
          event.why === "limit"
            ? "Usage limit reached"
            : event.why === "signin"
              ? "Sign-in or key rejected"
              : "Reply failed",
        body: line(reply?.error) + queued,
        needsYou: true,
        actions: [...(event.why ? [providers] : waiting ? [resume] : []), open],
      });
      return result;
    },

    /** A chat's agents. Only one seen working that then failed or got blocked is news. */
    agents(chatId: string, list: readonly AgentView[]): RuleResult {
      const result = none();
      for (const agent of list) {
        const state = agent.workState ?? "";
        const before = agents.get(agent.id)?.state;
        agents.set(agent.id, { chatId, state });
        if (before === state) continue;
        if (state === "working") result.clear.push(keys.agent(agent.id));
        const title = agentTrouble[agent.outcome ?? ""];
        if (before === "working" && state !== "working" && title)
          result.raise.push({
            key: keys.agent(agent.id),
            kind: "failed",
            title,
            source: agent.title,
            needsYou: true,
            chatId,
            actions: [
              {
                label: "View Work",
                primary: true,
                deed: { do: "work", chatId, agentId: agent.id },
              },
            ],
          });
      }
      return result;
    },

    /**
     * The assistant's own announcement (`notify_user`). Its words are not in the transcript, so it is shown also with its chat on screen: it
     * names no `chatId`.
     */
    announcement(event: {
      chatId: string;
      id: string;
      title: string;
      message: string;
    }): RuleResult {
      const chat = copies.get(event.chatId);
      return {
        clear: [],
        raise: [
          {
            key: `announcement:${event.id}`,
            kind: "announcement",
            title: line(event.title, 60),
            source: chat?.title,
            body: line(event.message, 200),
            needsYou: false,
            actions: [{ label: "Open Chat", deed: { do: "open", chatId: event.chatId } }],
          },
        ],
      };
    },

    /** A finished download, from the Browser. */
    download(event: { chatId: string; text: string; file: string }): RuleResult {
      const name = event.file.slice(event.file.lastIndexOf("/") + 1);
      return {
        clear: [],
        raise: [
          {
            key: `download:${event.file}`,
            kind: "download",
            title: "Download finished",
            source: "Browser",
            body: name,
            needsYou: false,
            actions: [{ label: "Show in Finder", deed: { do: "reveal", path: event.file } }],
          },
        ],
      };
    },

    forget(chatId: string): RuleResult {
      copies.delete(chatId);
      asked.delete(chatId);
      budget.delete(chatId);
      failedAt.delete(chatId);
      const own = [...agents].filter(([, agent]) => agent.chatId === chatId).map(([id]) => id);
      for (const id of own) agents.delete(id);
      return {
        raise: [],
        clear: [
          keys.question(chatId),
          keys.reports(chatId),
          keys.turn(chatId),
          keys.failed(chatId),
          ...own.map(keys.agent),
        ],
      };
    },
  };
}

/**
 * What a chat's inbox line, and its notification, say waits: agents' reports, a background job's end held by the loop check, or both.
 * An inbox without items (an older engine) reads as reports.
 */
export function waitingTitle(items: readonly { kind: string; sourceId?: string }[] | undefined) {
  const jobs = items?.some((item) => item.kind === "job") ?? false;
  // An unverified item waits only when it came as a report (it then names its agent); one listed from the agent's row does not.
  const reports =
    !jobs ||
    (items ?? []).some(
      (item) => item.kind === "report" || (item.kind === "unverified" && item.sourceId),
    );
  return jobs && reports
    ? "Reports and job results waiting"
    : jobs
      ? "Job results waiting"
      : "Reports waiting";
}
