import * as React from "react";
import { keyIsTaken } from "./overlays";
import type { ChatDictation } from "./ChatPromptInput";
import { MIC_WORDS, MicButton, MicNotice } from "./MicButton";
import {
  useDictation,
  type Capture,
  type DictationAPI,
  type DictationNotice,
  type DictationText,
} from "./useDictation";
import type { PermissionsAPI } from "./Permissions";

/**
 * The mic of the chat composer, as accepted (docs/design/voice-mic.md): the button, the line above the text, the words in the draft,
 * and the rules around Send. A click toggles; a press held past `HOLD_MS` is push to talk and release stops. Esc stops while no menu or
 * dialog has the key. An edit in the field stops dictation and keeps the words. Send while listening stops the microphone, waits for
 * the last words (at most 1 s, the field locked), then sends what the draft holds.
 */
export const HOLD_MS = 300;

/** Opens Settings > Permissions, for the "Permissions…" of a denied microphone. JaiApp provides it. */
export const OpenPermissionsContext = React.createContext<(() => void) | null>(null);

/** Joins two pieces of text with one space between words, unless one side already has it (as the helper does). */
export function joinWords(base: string, next: string) {
  if (!base) return next;
  if (!next) return base;
  return /\s$/.test(base) || /^\s/.test(next) ? base + next : `${base} ${next}`;
}

/** The draft for what was typed before listening began and what has been heard: the text, and where the not-final words are. */
export function dictatedDraft(base: string, { final, partial }: DictationText) {
  const settled = joinWords(base, final);
  if (!partial) return { text: settled, pending: undefined };
  const text = joinWords(settled, partial);
  return { text, pending: { start: text.length - partial.length, end: text.length } };
}

const placeholderOf = (state: string, held: boolean) =>
  state === "listening"
    ? held
      ? "Listening… release to stop"
      : "Listening… Esc to stop"
    : undefined;

export function useComposerMic({
  chatId,
  draft,
  onDraftChange,
  onSend,
  api = typeof window === "undefined" ? undefined : window.jai,
  capture,
  timing,
}: {
  chatId: string | undefined;
  draft: string;
  onDraftChange: (text: string) => void;
  /** The composer's own send; called once the last words are in. */
  onSend: (options?: { now?: boolean }) => void;
  api?: { dictation?: DictationAPI; permissions?: Pick<PermissionsAPI, "status" | "request"> };
  capture?: () => Capture;
  /** Tests shorten the silence and no-sound waits. */
  timing?: { silenceMs?: number; noSoundMs?: number };
}) {
  const openPermissions = React.useContext(OpenPermissionsContext);
  /** What the draft held when this dictation's first words came; null until then. */
  const base = React.useRef<string | null>(null);
  const [pending, setPending] = React.useState<{ start: number; end: number } | undefined>();
  const [held, setHeld] = React.useState(false);
  const [sending, setSending] = React.useState<{
    now?: boolean;
    chatId: string | undefined;
  } | null>(null);
  const [finishing, setFinishing] = React.useState(false);
  const changeRef = React.useRef(onDraftChange);
  changeRef.current = onDraftChange;
  // Only a bridge that has the dictation channels (an older preload, or a test's stand-in, may have none or a stub).
  const bridge = typeof api?.dictation?.onEvent === "function" ? api.dictation : undefined;
  const mic = useDictation({
    dictation: bridge,
    permissions: api?.permissions,
    capture,
    ...timing,
    onText: (heard) => {
      // Taken when the words begin, not at the press: the draft then is the one in front of the person.
      if (base.current === null) base.current = draftRef.current;
      const next = dictatedDraft(base.current, heard);
      setPending(next.pending);
      changeRef.current(next.text);
    },
  });
  const { state } = mic;
  const listening = state === "listening";

  // The words not final yet are only marked while words can still change.
  React.useEffect(() => {
    if (state !== "listening" && state !== "finishing") setPending(undefined);
    if (state !== "listening") setHeld(false);
  }, [state]);

  const draftRef = React.useRef(draft);
  draftRef.current = draft;
  const begin = React.useCallback(() => {
    base.current = null;
    void mic.start();
  }, [mic]);

  // Send waits for the last words, then sends from the render that has them.
  const sendRef = React.useRef(onSend);
  sendRef.current = onSend;
  React.useEffect(() => {
    if (!sending || finishing) return;
    setSending(null);
    // Sent only in the chat where Send was pressed: another chat's draft is never sent by it.
    if (sending.chatId !== chatId) return;
    sendRef.current(sending.now ? { now: true } : undefined);
  }, [sending, finishing, chatId]);
  // False while the page is hidden (it is kept mounted while another chat is shown): a Send that waited for the last words is not
  // carried out when the chat is shown again, as it was not when the chat had been left for good.
  const shown = React.useRef(true);
  React.useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const send = React.useCallback(
    (options?: { now?: boolean }) => {
      // Listening, finishing a manual stop, asking macOS, or starting: the last words (if any) are waited for, then it sends.
      if (state !== "listening" && state !== "asking" && state !== "finishing" && !mic.starting)
        return onSend(options);
      setFinishing(true);
      const pressedIn = chatId;
      void mic.finish().then(() => {
        setFinishing(false);
        if (shown.current) setSending({ ...options, chatId: pressedIn });
      });
    },
    [mic, onSend, state, chatId],
  );

  // Esc stops and keeps the words, unless a menu or dialog has the key.
  React.useEffect(() => {
    if (!listening && state !== "asking" && !mic.starting) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (keyIsTaken()) return;
      event.preventDefault();
      void mic.stop();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listening, state, mic]);

  // Click toggles, a hold is push to talk. Keyboard presses (Space, Return) arrive as a click with no pointer.
  const press = React.useRef<{
    at: number;
    wasOn: boolean;
    timer?: ReturnType<typeof setTimeout>;
  } | null>(null);
  const toggle = React.useCallback(() => {
    if (state === "listening" || state === "asking") void mic.stop();
    else if (state === "installing" || state === "finishing" || state === "unavailable") return;
    else if (state === "denied" && mic.restricted) return;
    else begin();
  }, [state, mic, begin]);
  // The release is listened for on the window, not the button: a hold that ends with the pointer outside it still stops.
  const releaseRef = React.useRef<() => void>(() => {});
  const cancelRef = React.useRef<() => void>(() => {});
  const onPointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0) return;
    const wasOn = state === "listening" || state === "asking";
    const current: NonNullable<typeof press.current> = { at: Date.now(), wasOn };
    press.current = current;
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // A pointer the page cannot capture still ends on the window's listener.
    }
    const up = () => {
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", cancel, true);
      releaseRef.current();
    };
    const cancel = () => {
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", cancel, true);
      cancelRef.current();
    };
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", cancel, true);
    if (!wasOn) {
      toggle();
      current.timer = setTimeout(() => press.current === current && setHeld(true), HOLD_MS);
    }
  };
  const onPointerUp = () => {
    const current = press.current;
    press.current = null;
    if (!current) return;
    clearTimeout(current.timer);
    if (current.wasOn) void mic.stop();
    else if (Date.now() - current.at >= HOLD_MS) {
      setHeld(false);
      void mic.stop();
    }
  };
  const onPointerCancel = () => {
    const current = press.current;
    press.current = null;
    if (current) clearTimeout(current.timer);
    if (current && !current.wasOn && held) void mic.stop();
  };
  releaseRef.current = onPointerUp;
  cancelRef.current = onPointerCancel;
  const onClick = (event: React.MouseEvent) => {
    // A pointer press is handled by down and up; a key press is a click with no pointer (detail 0).
    if (event.detail === 0) toggle();
  };

  const noticeOf = (kind: DictationNotice | null): React.ReactNode => {
    if (!kind) return undefined;
    const dismiss = mic.dismissNotice;
    switch (kind) {
      case "asking":
        return <MicNotice tone="wait">{MIC_WORDS.asking}</MicNotice>;
      case "denied":
        return (
          <MicNotice
            tone="warn"
            action={openPermissions ? "Permissions…" : undefined}
            onAction={openPermissions ?? undefined}
            onDismiss={dismiss}
          >
            {MIC_WORDS.denied}
          </MicNotice>
        );
      case "restricted":
        return (
          <MicNotice tone="info" onDismiss={dismiss}>
            {MIC_WORDS.restricted}
          </MicNotice>
        );
      case "needsModel":
        return (
          <MicNotice
            tone="warn"
            action="Download"
            onAction={() => void mic.install(begin)}
            onDismiss={dismiss}
          >
            {MIC_WORDS.needsModel}
          </MicNotice>
        );
      case "installing":
        return (
          <MicNotice
            tone="wait"
            progress={mic.progress}
            cancel="Cancel"
            onCancel={mic.cancelInstall}
          >
            {MIC_WORDS.installing}
          </MicNotice>
        );
      case "downloadFailed":
        return (
          <MicNotice
            tone="error"
            action="Try again"
            onAction={() => void mic.install(begin)}
            onDismiss={dismiss}
          >
            {MIC_WORDS.downloadFailed}
          </MicNotice>
        );
      case "failed":
        return (
          <MicNotice tone="error" action="Try again" onAction={begin} onDismiss={dismiss}>
            {MIC_WORDS.failed}
          </MicNotice>
        );
      default:
        return (
          <MicNotice tone="info" onDismiss={dismiss}>
            {MIC_WORDS[kind]}
          </MicNotice>
        );
    }
  };

  const dictation: ChatDictation | undefined = bridge
    ? {
        button: (
          <MicButton
            state={state}
            level={mic.level}
            held={held}
            restricted={mic.restricted}
            onPointerDown={onPointerDown}
            onClick={onClick}
          />
        ),
        notice: noticeOf(mic.notice),
        pending: listening || finishing ? pending : undefined,
        placeholder: placeholderOf(state, held),
        finishing,
      }
    : undefined;

  /** The field's own changes: an edit while listening stops dictation and keeps the words as typed. */
  const changeDraft = React.useCallback(
    (text: string) => {
      if (state === "listening" || state === "asking" || state === "finishing" || mic.starting) {
        mic.detach();
        setPending(undefined);
      }
      onDraftChange(text);
    },
    [state, mic, onDraftChange],
  );

  // Another chat: a dictation, a start under way and a download's own start stop, and nothing more is written into any draft.
  const shownChat = React.useRef(chatId);
  const cancel = mic.cancel;
  React.useEffect(() => {
    if (shownChat.current === chatId) return;
    shownChat.current = chatId;
    cancel();
    setFinishing(false);
    setPending(undefined);
  }, [chatId, cancel]);

  return { dictation, send, changeDraft, state };
}
