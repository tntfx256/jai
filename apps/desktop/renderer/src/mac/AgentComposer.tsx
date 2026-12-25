import * as React from "react";
import { availableEfforts, resolveEffort } from "@jai/plugin-api/effort";
import {
  isRemovedPickerModel,
  matchesModelSelection,
  modelKey,
  pickerModelRoutes,
} from "@jai/plugin-api/models";
import { modelLabel } from "./ModelSelect";
import { cleanIpcErrorMessage } from "./attachmentHelpers";
import type { AgentCardData } from "./AgentCard";
import { ChatPromptInput } from "./ChatPromptInput";
import type { Chat } from "./chatStore";

import { useSessionShell } from "./SessionShell";

/** What was typed to each agent and not yet sent, kept while the window lives. An agent keeps no draft in the engine. */
const drafts = new Map<string, string>();

/**
 * The composer of an agent's pane (docs/design/agent-chat.md): words only, with the agent's model and effort. While it works, a
 * message waits for its turn to end, and Stop is where it is in a chat.
 */
export function AgentComposer({
  agent,
  chat,
  onStop,
}: {
  agent: AgentCardData;
  /** The agent's conversation, once read: it holds the model and effort the agent was last given. */
  chat?: Chat;
  onStop: (id: string) => void;
}) {
  const { routes } = useSessionShell();
  const [draft, setDraft] = React.useState(() => drafts.get(agent.id) ?? "");
  const [model, setModel] = React.useState<string>();
  const [effort, setEffort] = React.useState<string>();
  const [error, setError] = React.useState("");
  // When the agent ends, Stop turns into a Send that cannot be pressed: focus held there goes to the box, so Escape keeps working.
  const box = React.useRef<HTMLTextAreaElement>(null);
  const held =
    box.current !== null &&
    document.activeElement === box.current.closest(".ws-composer")?.querySelector(".ws-send");
  React.useLayoutEffect(() => {
    if (!agent.canStop && held) box.current?.focus({ preventScroll: true });
  }, [agent.canStop]);
  const change = (text: string) => {
    drafts.set(agent.id, text);
    setDraft(text);
  };
  // What it had not taken when it was stopped or the app restarted is back in the box, ahead of what is typed there. The engine's
  // copy is cleared once the box has it, so words the user deletes stay deleted.
  // The effect runs again when a hidden pane is shown, over the same read copy: each returned text is put in once.
  const taken = React.useRef<string>(undefined);
  React.useEffect(() => {
    const returned = chat?.draft;
    if (!returned || taken.current === returned) {
      if (!returned) taken.current = undefined;
      return;
    }
    taken.current = returned;
    const typed = drafts.get(agent.id) ?? "";
    if (typed !== returned && !typed.startsWith(`${returned}\n\n`))
      change([returned, typed].filter(Boolean).join("\n\n"));
    window.jai.saveDraft(agent.id, "").catch(() => {});
  }, [chat?.draft]);
  // The pick made here gives way when the saved one changes, as when the app asks for a pick again.
  React.useEffect(() => setModel(undefined), [chat?.preferredRoute]);
  React.useEffect(
    () =>
      window.jai.onChange((event) => {
        if (event.chatId === agent.id && event.type === "preferredRoute") setModel(undefined);
      }),
    [agent.id],
  );
  const preferred = model ?? chat?.preferredRoute ?? "automatic";
  const pinned = routes.find((route) => matchesModelSelection(route, preferred));
  const levels = availableEfforts(
    preferred === "automatic"
      ? routes
      : routes.filter((route) => matchesModelSelection(route, preferred)),
  );
  const refused = (cause: unknown) => setError(cleanIpcErrorMessage(cause));
  const send = () => {
    const text = draft.trim();
    if (!text) return;
    setError("");
    change("");
    const known = new Set(chat?.messages.map((m) => m.id));
    window.jai.send(agent.id, text, preferred).catch(async (cause) => {
      // A message that reached the agent is in its work, with how the turn ended: a Stop is the user's own, and a failure is on the
      // reply. One that did not goes back to the box, with why.
      const taken = await window.jai
        .getChat(agent.id)
        .then((now) =>
          now.messages.some((m) => m.role === "user" && m.content === text && !known.has(m.id)),
        )
        .catch(() => false);
      if (taken) return;
      change(text);
      refused(cause);
    });
  };
  return (
    <>
      {error && (
        <p className="ws-agent-failure" role="alert">
          {error}
        </p>
      )}
      <ChatPromptInput
        textareaRef={box}
        draft={draft}
        onDraftChange={change}
        onSend={send}
        canSend={Boolean(draft.trim())}
        placeholder="Message this agent"
        sendLabel={agent.canStop ? "Queue message" : "Send message"}
        routes={pickerModelRoutes(routes)}
        modelValue={pinned ? modelKey(pinned) : preferred}
        // A pin on a model the pickers do not show still runs: it is named, not called unavailable.
        unavailableModel={
          pinned && isRemovedPickerModel(pinned) ? `${modelLabel(pinned)} (not offered)` : undefined
        }
        onModelChange={(value) => {
          setModel(value);
          window.jai.setPreferredRoute(agent.id, value).catch(refused);
        }}
        effortLevels={levels}
        effortValue={resolveEffort(
          levels,
          effort ?? chat?.preferredEffort ?? undefined,
          pinned?.defaultEffort,
        )}
        onEffortChange={(value) => {
          setEffort(value);
          window.jai.setPreferredEffort(agent.id, value).catch(refused);
        }}
        stop={agent.canStop ? { onStop: () => onStop(agent.id), stopping: false } : undefined}
      />
    </>
  );
}
