import { useCallback, useEffect, useRef, useState } from "react";
import type { PermissionsAPI } from "./Permissions";

/**
 * Dictation into the composer (docs/voice-plan.md, mic mode; docs/design/voice-mic.md, accepted as drawn). The page captures the
 * microphone at 16 kHz through an AudioWorklet and sends 16-bit PCM to main, which runs Apple's on-device recognizer and sends back
 * the text so far. Nothing is ever sent to the chat from here: the words land in the draft and the person corrects and sends them.
 * Pressing Send while listening calls `finish`, which stops the microphone and waits up to `FINISH_WAIT_MS` for the last words.
 * It stops by itself after `SILENCE_MS` without new words, and says so when it hears nothing at all for `NO_SOUND_MS`.
 */
export type DictationState =
  | "idle"
  | "asking"
  | "listening"
  | "finishing"
  | "denied"
  | "asset-needed"
  | "installing"
  | "failed"
  | "unavailable";

/** What the line above the text says (MicButton.tsx's `MIC_WORDS`), or nothing. */
export type DictationNotice =
  | "asking"
  | "denied"
  | "restricted"
  | "needsModel"
  | "installing"
  | "downloadFailed"
  | "failed"
  | "noSound"
  | "silence"
  | "unavailable";

export type DictationEvent =
  | { sessionId: string; type: "ready" }
  | { sessionId: string; type: "text"; final: string; partial: string }
  | { sessionId: string; type: "done" }
  | { sessionId: string; type: "error"; code: "failed" | "timeout" }
  | { sessionId: "install"; type: "progress"; fraction: number };

export type DictationStart =
  | { status: "started"; sessionId: string }
  | { status: "unavailable" | "asset-needed" | "unsupported" | "failed" };

export type DictationAPI = {
  start(): Promise<DictationStart>;
  stop(sessionId: string): Promise<"stopping" | "none">;
  install(): Promise<"installed" | "failed" | "cancelled">;
  cancelInstall(): Promise<void>;
  audio(sessionId: string, chunk: Uint8Array): void;
  onEvent(callback: (event: DictationEvent) => void): () => void;
};

/** What the hook needs of the microphone; the page's own in the app, a fake in tests. */
export type Capture = {
  /** Starts capture; each block is 16 kHz mono 16-bit PCM with its loudness (0 to 1). Rejects with a `NotAllowedError` when refused. */
  start(onBlock: (pcm: Uint8Array, level: number) => void): Promise<void>;
  /** Sends what is left of the last block, then releases the microphone. */
  stop(): Promise<void>;
};

export const FINISH_WAIT_MS = 1000;
/** No new words for this long and dictation stops (Apple's Dictation does the same at 30 s). */
export const SILENCE_MS = 30_000;
/** Nothing above `NO_SOUND_LEVEL` for this long after listening starts: "Cannot hear you". */
export const NO_SOUND_MS = 3_000;
export const NO_SOUND_LEVEL = 0.003;

export type DictationText = { final: string; partial: string };

/** The page's microphone: getUserMedia into an AudioContext at 16 kHz and the capture worklet. */
export function pageCapture(workletUrl = "dictation-worklet.js"): Capture {
  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let node: AudioWorkletNode | null = null;
  return {
    async start(onBlock) {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
        video: false,
      });
      try {
        context = new AudioContext({ sampleRate: 16_000 });
        await context.audioWorklet.addModule(workletUrl);
        node = new AudioWorkletNode(context, "dictation-capture");
        node.port.onmessage = (event: MessageEvent<{ pcm: ArrayBuffer; level: number }>) =>
          onBlock(new Uint8Array(event.data.pcm), event.data.level);
        context.createMediaStreamSource(stream).connect(node);
      } catch (error) {
        await this.stop();
        throw error;
      }
    },
    async stop() {
      if (node) {
        node.port.postMessage("flush");
        // The flushed block is posted back before the port closes.
        await new Promise((resolve) => setTimeout(resolve, 20));
        node.port.onmessage = null;
        node.disconnect();
      }
      for (const track of stream?.getTracks() ?? []) track.stop();
      await context?.close().catch(() => {});
      node = null;
      context = null;
      stream = null;
    },
  };
}

export function useDictation({
  dictation,
  permissions,
  capture: makeCapture = pageCapture,
  onText,
  silenceMs = SILENCE_MS,
  noSoundMs = NO_SOUND_MS,
}: {
  dictation: DictationAPI | undefined;
  permissions: Pick<PermissionsAPI, "status" | "request"> | undefined;
  capture?: () => Capture;
  /** The text heard so far in this dictation; the composer puts it after what the draft held when it started. */
  onText: (text: DictationText) => void;
  silenceMs?: number;
  noSoundMs?: number;
}) {
  const [state, setState] = useState<DictationState>("idle");
  const [level, setLevel] = useState(0);
  const [notice, setNotice] = useState<DictationNotice | null>(null);
  const [restricted, setRestricted] = useState(false);
  const [progress, setProgress] = useState(0);
  const session = useRef<string | null>(null);
  const capture = useRef<Capture | null>(null);
  const done = useRef<(() => void) | null>(null);
  const textRef = useRef(onText);
  textRef.current = onText;
  const generation = useRef(0);
  const starting = useRef(false);
  /** A start is under way (the button may still read idle): Send, an edit or Esc cancel it before the microphone opens. */
  const [startingNow, setStarting] = useState(false);
  /** Words that arrive after an edit in the field are not written over it (`detach`). */
  const detached = useRef(false);
  const loudest = useRef(0);
  const silence = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const noSound = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastText = useRef("");

  const clearTimers = useCallback(() => {
    clearTimeout(silence.current);
    clearTimeout(noSound.current);
    silence.current = undefined;
    noSound.current = undefined;
  }, []);

  const release = useCallback(async () => {
    clearTimers();
    const current = capture.current;
    capture.current = null;
    setLevel(0);
    await current?.stop().catch(() => {});
  }, [clearTimers]);

  /** Ends this page's hold on a session: later events for it are ignored, and whoever waits for the last words stops waiting. */
  const endSession = useCallback(
    (next: DictationState = "idle") => {
      session.current = null;
      clearTimers();
      setState(next);
      done.current?.();
      done.current = null;
    },
    [clearTimers],
  );

  /** Stops listening; the last words still arrive, then the button is idle again. */
  const stop = useCallback(async () => {
    generation.current++;
    const sessionId = session.current;
    if (!sessionId) {
      await release();
      setState((current) => (current === "listening" || current === "asking" ? "idle" : current));
      return;
    }
    setState("finishing");
    await release();
    const answer = await dictation?.stop(sessionId).catch(() => "none" as const);
    // Main no longer has it (ended, or replaced): nothing more will come for it.
    if (answer !== "stopping" && session.current === sessionId) endSession();
  }, [dictation, release, endSession]);

  const stopRef = useRef(stop);
  stopRef.current = stop;
  const armSilence = useCallback(() => {
    clearTimeout(silence.current);
    silence.current = setTimeout(() => {
      setNotice("silence");
      void stopRef.current();
    }, silenceMs);
  }, [silenceMs]);

  useEffect(() => {
    if (!dictation) return;
    return dictation.onEvent((event) => {
      if (event.type === "progress") return setProgress(event.fraction);
      if (event.sessionId !== session.current) return;
      if (event.type === "text") {
        const heard = event.final + event.partial;
        if (heard !== lastText.current) {
          lastText.current = heard;
          if (session.current && capture.current) armSilence();
          setNotice((current) => (current === "noSound" ? null : current));
        }
        if (!detached.current) textRef.current({ final: event.final, partial: event.partial });
      } else if (event.type === "done" || event.type === "error") {
        void release();
        // A helper that failed is said; one that only took too long to finish keeps the words and says nothing.
        const failed = event.type === "error" && event.code === "failed";
        if (failed) setNotice("failed");
        endSession(failed ? "failed" : "idle");
      }
    });
  }, [dictation, release, armSilence, endSession]);

  // The page going away, or hidden while another chat is shown (it is kept mounted), stops the microphone and the helper, and leaves
  // the button idle for when the page is shown again: its state is kept with the page, and nothing would be listening.
  useEffect(
    () => () => {
      generation.current++;
      const sessionId = session.current;
      void release();
      if (sessionId) {
        endSession();
        void dictation?.stop(sessionId).catch(() => {});
      } else
        setState((current) => (current === "listening" || current === "asking" ? "idle" : current));
    },
    [dictation, release, endSession],
  );

  /** Asks for the microphone if needed, starts a dictation in main, and opens the microphone; `mine` is this start's generation. */
  const open = useCallback(
    async (mine: number) => {
      if (!dictation || !permissions) return;
      const stale = () => generation.current !== mine;
      detached.current = false;
      lastText.current = "";
      setNotice(null);
      let status = (await permissions.status().catch(() => null))?.microphone;
      if (status === "not-determined") {
        setState("asking");
        setNotice("asking");
        await permissions.request("microphone").catch(() => "failed");
        status = (await permissions.status().catch(() => null))?.microphone;
        // The question is answered: its notice goes, whatever the answer was.
        setNotice((current) => (current === "asking" ? null : current));
      }
      if (stale()) return;
      if (status === "denied" || status === "restricted") {
        setRestricted(status === "restricted");
        setNotice(status === "restricted" ? "restricted" : "denied");
        return setState("denied");
      }
      setRestricted(false);
      const started = await dictation.start().catch((): DictationStart => ({ status: "failed" }));
      if (stale()) {
        if (started.status === "started") void dictation.stop(started.sessionId);
        return;
      }
      if (started.status !== "started") {
        const next: DictationState =
          started.status === "unsupported" ? "unavailable" : started.status;
        setNotice(
          next === "asset-needed" ? "needsModel" : next === "failed" ? "failed" : "unavailable",
        );
        return setState(next);
      }
      session.current = started.sessionId;
      const sessionId = started.sessionId;
      const mic = makeCapture();
      capture.current = mic;
      loudest.current = 0;
      try {
        await mic.start((pcm, blockLevel) => {
          if (session.current !== sessionId) return;
          dictation.audio(sessionId, pcm);
          loudest.current = Math.max(loudest.current, blockLevel);
          setLevel(blockLevel);
        });
      } catch (error) {
        session.current = null;
        capture.current = null;
        void dictation.stop(sessionId);
        const refused = (error as { name?: string })?.name === "NotAllowedError";
        setNotice(refused ? "denied" : "failed");
        return setState(refused ? "denied" : "failed");
      }
      if (stale() || session.current !== sessionId) {
        // A stop, another chat or the page going came while the microphone was being opened. Only the microphone is this branch's
        // to close: a stop owns the session and ends it on main's `done`, and a chat switch or unmount has already let it go.
        await mic.stop().catch(() => {});
        if (capture.current === mic) capture.current = null;
        return;
      }
      setState("listening");
      armSilence();
      noSound.current = setTimeout(() => {
        if (session.current === sessionId && loudest.current < NO_SOUND_LEVEL) setNotice("noSound");
      }, noSoundMs);
    },
    [dictation, permissions, makeCapture, armSilence, noSoundMs],
  );

  const start = useCallback(async () => {
    if (!dictation || !permissions) {
      setNotice("unavailable");
      return setState("unavailable");
    }
    if (session.current || capture.current || starting.current) return;
    const mine = ++generation.current;
    starting.current = true;
    setStarting(true);
    try {
      await open(mine);
    } finally {
      starting.current = false;
      setStarting(false);
    }
  }, [dictation, permissions, open]);

  /** For Send: stops listening and resolves once the last words are in, or after `FINISH_WAIT_MS`. */
  const finish = useCallback(async () => {
    if (!session.current) {
      // A start under way, or the macOS question: nothing was heard yet, so it is dropped and the send goes on.
      if (capture.current || starting.current || state === "asking") await stop();
      return;
    }
    const waiting = session.current;
    // Already stopped by hand and finishing: only wait, as Send while listening does.
    const stopping = state === "finishing";
    const finished = new Promise<void>((resolve) => {
      done.current = resolve;
      setTimeout(() => {
        // The last words did not come in time: what is there is sent, and words that come later are not written over it.
        if (session.current === waiting) {
          detached.current = true;
          endSession();
        }
        resolve();
      }, FINISH_WAIT_MS);
    });
    if (!stopping) await stop();
    await finished;
  }, [state, stop, endSession]);

  /** An edit in the field while listening: dictation stops and the words stay as the person left them. */
  const detach = useCallback(() => {
    if (!session.current && !starting.current && state !== "asking") return;
    detached.current = true;
    // A dictation already finishing keeps finishing; its last words are simply not written.
    if (state !== "finishing") void stop();
  }, [state, stop]);

  /**
   * Downloads the English model, then calls `onReady` (the composer starts listening with the draft as it is then), unless the
   * composer went away or moved to another chat meanwhile (`cancel`).
   */
  const install = useCallback(
    async (onReady: () => void = () => void start()) => {
      if (!dictation) return;
      const mine = generation.current;
      setState("installing");
      setNotice("installing");
      setProgress(0);
      const result = await dictation.install().catch(() => "failed" as const);
      if (generation.current !== mine) {
        setState("idle");
        setNotice(null);
        return;
      }
      if (result === "installed") {
        setState("idle");
        setNotice(null);
        onReady();
      } else {
        setState("asset-needed");
        setNotice(result === "cancelled" ? "needsModel" : "downloadFailed");
      }
    },
    [dictation, start],
  );

  const cancelInstall = useCallback(() => {
    void dictation?.cancelInstall().catch(() => {});
  }, [dictation]);

  /**
   * The composer moved to another chat: whatever was starting is dropped, a dictation stops and its last words are not written,
   * and a download in progress does not start listening when it ends.
   */
  const cancel = useCallback(() => {
    generation.current++;
    detached.current = true;
    const sessionId = session.current;
    void release();
    if (sessionId) {
      endSession();
      void dictation?.stop(sessionId).catch(() => {});
    } else
      setState((current) => (current === "listening" || current === "asking" ? "idle" : current));
    setNotice((current) => (current === "installing" ? current : null));
  }, [dictation, release, endSession]);

  /** Puts the notice away; the button keeps showing the state. */
  const dismissNotice = useCallback(() => setNotice(null), []);

  const active = state === "listening" || state === "asking";
  return {
    state,
    level,
    active,
    starting: startingNow,
    notice,
    restricted,
    progress,
    start,
    stop,
    finish,
    detach,
    cancel,
    install,
    cancelInstall,
    dismissNotice,
  };
}
