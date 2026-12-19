import { randomUUID } from "node:crypto";
import type { SpeechHelper, SpeechListener, SpeechMessage } from "@jai/engine/speech-helper";
import { isTrustedSender } from "./browser-ipc.ts";

/**
 * Dictation for the composer (docs/voice-plan.md, Step 2). The window captures the microphone and sends 16 kHz mono 16-bit PCM here;
 * this module pipes it to one `speech-helper listen` process at a time and sends what it hears back as `jai:dictation-event`. It never
 * opens the microphone itself. A dictation ends when the window stops it, after `MAX_DICTATION_MS`, when the window goes away, or at
 * quit. Only the main window's own page may call it (the same check as the Browser's and Permissions' channels).
 */
export const DICTATION_LOCALE = "en-US";
export const MAX_DICTATION_MS = 15 * 60_000;
/** How long `stop` waits for the helper's last words before it kills the process. */
export const STOP_GRACE_MS = 3_000;
/** The largest audio chunk accepted in one message: 1 s of 16 kHz 16-bit mono. */
export const MAX_AUDIO_CHUNK_BYTES = 32_000;

export type DictationEvent =
  | { sessionId: string; type: "ready" }
  | { sessionId: string; type: "text"; final: string; partial: string }
  | { sessionId: string; type: "done" }
  | { sessionId: string; type: "error"; code: "failed" | "timeout" }
  /** The English model's download, which has no dictation of its own: `sessionId` is "install". */
  | { sessionId: "install"; type: "progress"; fraction: number };

export type DictationStart =
  | { status: "started"; sessionId: string }
  | { status: "unavailable" | "asset-needed" | "unsupported" | "failed" };

type Sender = { sender: unknown; senderFrame?: { url?: string } | null };
type MainContents =
  | {
      mainFrame?: unknown;
      isDestroyed(): boolean;
      send(channel: string, ...args: unknown[]): void;
    }
  | null
  | undefined;

export type DictationDeps = {
  helper: Pick<SpeechHelper, "prepare" | "check" | "install" | "listen">;
  mainContents: () => MainContents;
  /** Overridable for tests. */
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

type Session = {
  id: string;
  listener: SpeechListener;
  limit: unknown;
  grace: unknown;
  finished: boolean;
};

const START_ANSWERS: Record<string, Exclude<DictationStart["status"], "started">> = {
  "asset-needed": "asset-needed",
  unsupported: "unsupported",
  unavailable: "unavailable",
};

export function createDictation(deps: DictationDeps) {
  const setTimer = deps.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer as NodeJS.Timeout));
  let session: Session | null = null;
  let installing: AbortController | null = null;
  let starting: Promise<unknown> = Promise.resolve();
  /** Moves on at every cancel, so a start the gone page asked for, queued or under way, spawns nothing. */
  let pageEpoch = 0;

  const emit = (event: DictationEvent) => {
    const contents = deps.mainContents();
    if (contents && !contents.isDestroyed()) contents.send("jai:dictation-event", event);
  };
  const guard = (event: Sender) => {
    if (!isTrustedSender(event, deps.mainContents())) throw new Error("Not allowed");
  };

  /** Ends the session for good: timers cleared, the process killed if it is still there. */
  const close = (current: Session) => {
    if (current.finished) return;
    current.finished = true;
    clearTimer(current.limit);
    if (current.grace !== undefined) clearTimer(current.grace);
    current.listener.kill();
    if (session === current) session = null;
  };

  /** Closes the audio and lets the helper finish; kills it if it has not within `STOP_GRACE_MS`. */
  const finish = (current: Session) => {
    if (current.finished || current.grace !== undefined) return;
    current.listener.end();
    current.grace = setTimer(() => {
      if (current.finished) return;
      emit({ sessionId: current.id, type: "error", code: "timeout" });
      close(current);
    }, STOP_GRACE_MS);
  };

  const onMessage = (current: Session, message: SpeechMessage) => {
    if (current.finished) return;
    if (message.type === "ready") emit({ sessionId: current.id, type: "ready" });
    else if (message.type === "text")
      emit({ sessionId: current.id, type: "text", final: message.final, partial: message.partial });
    else if (message.type === "done") {
      emit({ sessionId: current.id, type: "done" });
      close(current);
    } else if (message.type === "error" || message.type === "asset-needed") {
      emit({ sessionId: current.id, type: "error", code: "failed" });
      close(current);
    }
  };

  /** A session another start replaces ends with `done`, so the window that held it is not left listening to nothing. */
  const replace = () => {
    const current = session;
    if (!current) return;
    close(current);
    emit({ sessionId: current.id, type: "done" });
  };

  async function start(epoch: number): Promise<DictationStart> {
    // A start asked for by a page that has since gone (cancel: reload, crash, close) spawns nothing.
    if (epoch !== pageEpoch) return { status: "failed" };
    replace();
    if (!(await deps.helper.prepare())) return { status: "unavailable" };
    const checked = await deps.helper.check(DICTATION_LOCALE);
    if (checked.type !== "ok") return { status: START_ANSWERS[checked.type] ?? "failed" };
    if (epoch !== pageEpoch) return { status: "failed" };
    replace();
    let listener: SpeechListener;
    try {
      listener = deps.helper.listen(DICTATION_LOCALE);
    } catch {
      return { status: "failed" };
    }
    const current: Session = {
      id: randomUUID(),
      listener,
      limit: undefined,
      grace: undefined,
      finished: false,
    };
    current.limit = setTimer(() => finish(current), MAX_DICTATION_MS);
    listener.onMessage((message) => onMessage(current, message));
    listener.onExit(() => {
      if (current.finished) return;
      emit({ sessionId: current.id, type: "error", code: "failed" });
      close(current);
    });
    session = current;
    return { status: "started", sessionId: current.id };
  }

  const handle = {
    /** Checks the helper and the English model, and starts listening. */
    "jai:dictation-start": async (event: Sender): Promise<DictationStart> => {
      guard(event);
      // Starts run one after another: two whose checks finished out of order would leave the window holding a session main killed.
      const epoch = pageEpoch;
      const next = starting
        .then(() => start(epoch))
        .catch((): DictationStart => ({ status: "failed" }));
      starting = next;
      return next;
    },
    /** Asks macOS to download the English model; its progress comes as `progress` events. One download at a time. */
    "jai:dictation-install": async (
      event: Sender,
    ): Promise<"installed" | "failed" | "cancelled"> => {
      guard(event);
      if (installing) return "failed";
      const controller = new AbortController();
      installing = controller;
      try {
        const result = await deps.helper.install(DICTATION_LOCALE, {
          signal: controller.signal,
          onProgress: (fraction) => emit({ sessionId: "install", type: "progress", fraction }),
        });
        if (controller.signal.aborted) return "cancelled";
        return result.type === "installed" ? "installed" : "failed";
      } catch {
        return controller.signal.aborted ? "cancelled" : "failed";
      } finally {
        if (installing === controller) installing = null;
      }
    },
    /** Stops a download that runs. */
    "jai:dictation-install-cancel": async (event: Sender): Promise<void> => {
      guard(event);
      installing?.abort();
    },
    /** Closes the audio; the window gets the last `text` and then `done`. */
    "jai:dictation-stop": async (
      event: Sender,
      sessionId: unknown,
    ): Promise<"stopping" | "none"> => {
      guard(event);
      if (!session || session.id !== sessionId) return "none";
      finish(session);
      return "stopping";
    },
  };

  /** Audio arrives as fire-and-forget messages: a chunk for another session, or of the wrong shape, is dropped. */
  const onAudio = (event: Sender, sessionId: unknown, chunk: unknown) => {
    if (!isTrustedSender(event, deps.mainContents())) return;
    if (!session || session.id !== sessionId || session.finished || session.grace !== undefined)
      return;
    if (!(chunk instanceof Uint8Array) || chunk.byteLength === 0) return;
    if (chunk.byteLength > MAX_AUDIO_CHUNK_BYTES || chunk.byteLength % 2 !== 0) return;
    session.listener.write(chunk);
  };

  /** Stops any dictation at once: the window closed or reloaded, or the app quits. */
  const cancel = () => {
    pageEpoch++;
    installing?.abort();
    if (session) close(session);
  };

  return { handle, onAudio, cancel, current: () => session?.id ?? null };
}

type IpcMainLike = {
  handle(channel: string, listener: (event: any, ...args: any[]) => unknown): unknown;
  on(channel: string, listener: (event: any, ...args: any[]) => void): unknown;
};

/** Registers the dictation channels on `ipcMain`: main.ts does it with the app's. */
export function registerDictationIpc(
  ipcMain: IpcMainLike,
  dictation: ReturnType<typeof createDictation>,
) {
  for (const [channel, handler] of Object.entries(dictation.handle))
    ipcMain.handle(channel, (event, ...args) =>
      (handler as (...a: unknown[]) => unknown)(event, ...args),
    );
  ipcMain.on("jai:dictation-audio", (event, sessionId, chunk) =>
    dictation.onAudio(event, sessionId, chunk),
  );
}
