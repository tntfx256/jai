import { visible } from "./visible";
import * as React from "react";
import type { AttachmentSummary } from "@jai/plugin-api/contracts";
import type { ChatScreen } from "./ChatPromptInput";
import { Ask, REOPEN_FAILED, reopenWarning, type Working } from "./Permissions";
import { SCREEN_WORDS, ScreenButton, ScreenNotice, type ScreenState } from "./ScreenCapture";

/**
 * Attach screen in the real composer (docs/design/fullscreen-overlay.md): the button, its notices, and what the menu bar icon's Ask About
 * This Screen leaves in a new chat. The main process takes the picture and puts it in the chat as a draft attachment (screen-ipc.ts); this
 * draws what is going on and what the person can do about it. Nothing is sent until Send.
 *
 * - Pressing: `capturing` (JAI has stepped aside, a quarter of a second or so). Still waiting a moment later it is `waiting`: macOS is
 *   asking, or the picture is slow; Cancel gives the button back and drops whatever arrives.
 * - A problem stays on the button (needs access, needs reopen, failed) until a picture is taken; the notice can be put away with ×.
 * - The menu bar item's problems are put here by `setScreenProblem` for the new chat it made, so the same notice shows.
 */

export type ScreenReply =
  | { kind: "ok"; attachment: AttachmentSummary }
  | { kind: "needs-access" | "needs-reopen" | "failed" | "cancelled" | "busy" };
export type PendingScreen = {
  kind: "ok" | "needs-access" | "needs-reopen" | "failed" | "waiting";
} | null;
export type ScreenAPI = {
  attach(chatId: string): Promise<ScreenReply>;
  cancel(): Promise<void>;
  pending(): Promise<PendingScreen>;
  attachPending(chatId: string): Promise<ScreenReply>;
  onAsk(callback: () => void): () => void;
};
/** What the page asks of System Settings and of JAI's reopening: Settings > Permissions' own calls. */
export type ScreenPermissions = {
  open(row: "screen"): Promise<"opened" | "failed">;
  reopen(): Promise<"ok" | "failed">;
};

/** How long a press may take before the button says it is waiting (for macOS, or for a slow picture), and shows Cancel. */
export const WAITING_AFTER_MS = 1500;

/** `waiting`: the menu bar item's picture has not come and macOS may be asking; the new chat says so, with Cancel. */
export type ScreenProblemKind = "needs-access" | "needs-reopen" | "failed" | "waiting";
type Problem = { kind: ScreenProblemKind; dismissed: boolean };

/* ---------- Problems per chat, so that the menu bar's new chat and the composer's press say it the same way ---------- */

const problems = new Map<string, Problem>();
const listeners = new Set<() => void>();
const publish = () => {
  for (const listener of listeners) listener();
};
export function setScreenProblem(chatId: string, kind: ScreenProblemKind | null) {
  if (kind) problems.set(chatId, { kind, dismissed: false });
  else if (!problems.delete(chatId)) return;
  publish();
}
function dismissScreenProblem(chatId: string) {
  const problem = problems.get(chatId);
  if (!problem || problem.dismissed) return;
  problems.set(chatId, { ...problem, dismissed: true });
  publish();
}
export const screenProblemOf = (chatId: string) => problems.get(chatId)?.kind ?? null;
function useProblem(chatId: string | undefined): Problem | undefined {
  return React.useSyncExternalStore(
    (callback) => {
      listeners.add(callback);
      return () => void listeners.delete(callback);
    },
    () => (chatId ? problems.get(chatId) : undefined),
  );
}

/** The message field: where the cursor goes when a picture is in. */
export function focusMessageField() {
  requestAnimationFrame(() => visible<HTMLTextAreaElement>(".ws-composer textarea")?.focus());
}

type Phase = "idle" | "capturing" | "waiting";

/**
 * The Attach screen button and notice of a chat's composer. `api` absent (the design boards, a page without the bridge): no button.
 */
export function useComposerScreen({
  chatId,
  api,
  permissions,
  working,
  hasPicture,
  waitingAfterMs = WAITING_AFTER_MS,
}: {
  chatId: string | undefined;
  api: ScreenAPI | undefined;
  permissions: ScreenPermissions | undefined;
  /** The chats and agents at work, which a reopen would stop. */
  working: () => Working;
  /** A screen picture is in the composer: the field's hint asks about it. */
  hasPicture: boolean;
  /** Tests make it short. */
  waitingAfterMs?: number;
}): ChatScreen | undefined {
  const [phase, setPhase] = React.useState<Phase>("idle");
  const [attached, setAttached] = React.useState(false);
  const [asking, setAsking] = React.useState(false);
  const [reopenFailed, setReopenFailed] = React.useState(false);
  const problem = useProblem(chatId);
  /** Which press is the live one: a press that was cancelled, or left behind by another chat, is not heard when it ends. */
  const live = React.useRef(0);
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const phaseRef = React.useRef<Phase>("idle");
  phaseRef.current = phase;

  const stop = React.useCallback(() => {
    live.current++;
    clearTimeout(timer.current);
    setPhase("idle");
  }, []);
  // Another chat is on show: a picture that is still being waited for is dropped, not put in the draft the person left.
  React.useEffect(() => {
    setAttached(false);
    setAsking(false);
    setReopenFailed(false);
    if (phaseRef.current !== "idle") {
      stop();
      void api?.cancel().catch(() => {});
    }
    return () => clearTimeout(timer.current);
  }, [chatId, api, stop]);

  const press = React.useCallback(async () => {
    if (!api || !chatId || phaseRef.current !== "idle") return;
    // The menu bar item's picture is still being waited for in this chat: Cancel is the way out, not a second press.
    if (screenProblemOf(chatId) === "waiting") return;
    const mine = ++live.current;
    setAttached(false);
    setAsking(false);
    setReopenFailed(false);
    setScreenProblem(chatId, null);
    setPhase("capturing");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (live.current === mine) setPhase("waiting");
    }, waitingAfterMs);
    const reply: ScreenReply = await api
      .attach(chatId)
      .catch((): ScreenReply => ({ kind: "failed" }));
    if (live.current !== mine) return;
    clearTimeout(timer.current);
    setPhase("idle");
    if (reply.kind === "ok") {
      setAttached(true);
      focusMessageField();
    } else if (reply.kind === "needs-access" || reply.kind === "needs-reopen") {
      setScreenProblem(chatId, reply.kind);
    } else if (reply.kind === "failed") {
      setScreenProblem(chatId, "failed");
    }
  }, [api, chatId, waitingAfterMs]);

  const cancel = React.useCallback(() => {
    stop();
    // The waiting that the menu bar item left in this chat ends with it.
    if (chatId && screenProblemOf(chatId) === "waiting") setScreenProblem(chatId, null);
    void api?.cancel().catch(() => {});
  }, [api, stop, chatId]);

  if (!api || !chatId) return undefined;

  const state: ScreenState =
    phase === "capturing"
      ? "capturing"
      : phase === "waiting" || problem?.kind === "waiting"
        ? "waiting"
        : problem?.kind === "needs-access" || problem?.kind === "needs-reopen"
          ? problem.kind
          : "idle";
  const reopen = async () => {
    const answer = await permissions?.reopen().catch(() => "failed" as const);
    // Answered "ok": JAI is closing and opening again. Anything else says so.
    if (answer !== "ok") {
      setAsking(false);
      setReopenFailed(true);
    }
  };
  let notice: React.ReactNode;
  if (phase === "waiting" || (phase === "idle" && problem?.kind === "waiting")) {
    notice = (
      <ScreenNotice tone="wait" cancel="Cancel" onCancel={cancel}>
        {SCREEN_WORDS.waiting}
      </ScreenNotice>
    );
  } else if (reopenFailed) {
    notice = (
      <ScreenNotice tone="error" onDismiss={() => setReopenFailed(false)}>
        {REOPEN_FAILED}
      </ScreenNotice>
    );
  } else if (asking) {
    notice = (
      <Ask
        label="Reopen JAI"
        text={reopenWarning(working())}
        confirm="Reopen JAI"
        focusCancel
        onCancel={() => setAsking(false)}
        onConfirm={() => void reopen()}
      />
    );
  } else if (problem && !problem.dismissed && phase === "idle") {
    const dismiss = () => dismissScreenProblem(chatId);
    notice =
      problem.kind === "needs-access" ? (
        <ScreenNotice
          tone="warn"
          action="Open System Settings"
          onAction={() => void permissions?.open("screen").catch(() => {})}
          onDismiss={dismiss}
        >
          {SCREEN_WORDS.needsAccess}
        </ScreenNotice>
      ) : problem.kind === "needs-reopen" ? (
        <ScreenNotice
          tone="warn"
          action="Reopen JAI…"
          onAction={() => setAsking(true)}
          onDismiss={dismiss}
        >
          {SCREEN_WORDS.needsReopen}
        </ScreenNotice>
      ) : (
        <ScreenNotice
          tone="error"
          action="Try Again"
          onAction={() => void press()}
          onDismiss={dismiss}
        >
          {SCREEN_WORDS.failed}
        </ScreenNotice>
      );
  }
  return {
    button: (
      <ScreenButton
        state={state}
        status={attached ? "Screen attached" : undefined}
        onClick={() => void press()}
      />
    ),
    notice,
    placeholder: hasPicture ? "Ask about this screen" : undefined,
  };
}
