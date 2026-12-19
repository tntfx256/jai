import { PROTOCOL_VERSION, CoreError, type ChatLayout } from "@tntfx/jai-core-client/protocol";
import type { Chat, ChatSummary } from "@tntfx/jai-core-client/types";

/** A connection-local envelope used by both official host transports. Native bytes remain structured-clone values. */
export type SessionHello = {
  version: typeof PROTOCOL_VERSION;
  instanceId: string;
  sessionId: string;
  sequence: number;
  capabilities: string[];
};
export type SessionEvent<E> = { instanceId: string; sessionId: string; sequence: number; event: E };
export type OfficialChatSnapshot = {
  summaries: ChatSummary[];
  chats: Chat[];
  layout: ChatLayout;
  previews: { id: string; preview: string }[];
  pendingDeleteIds: string[];
};
export type SessionSnapshot<S> = {
  instanceId: string;
  sessionId: string;
  sequence: number;
  state: S;
};
export type SessionAnswer<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code?: string; name?: string; message: string } };

export const SESSION_MAX_EVENTS = 1024;
export const SESSION_MAX_BYTES = 8 * 1024 * 1024;

function outcomeUnknown() {
  return new CoreError("OUTCOME_UNKNOWN", "Connection lost. Check the chat before trying again.");
}
function refreshRequired() {
  return new CoreError("RESYNC_REQUIRED", "Connection interrupted. Refreshing chat.");
}
export function sessionError(error: unknown): SessionAnswer<never> {
  const value = error as { code?: string; name?: string; message?: string };
  return {
    ok: false,
    error: {
      code: value?.code,
      name: value?.name,
      message: typeof value?.message === "string" ? value.message : "The operation failed.",
    },
  };
}
function parseResult<T>(answer: SessionAnswer<T>): T {
  if (answer.ok) return answer.value;
  const error = new Error(answer.error.message);
  error.name = answer.error.name ?? "Error";
  if (answer.error.code) Object.assign(error, { code: answer.error.code });
  throw error;
}

/** The trusted host owns session identity, capabilities, and ordering. One official renderer/page attaches at a time. */
export function createOrderedHost<E>(instanceId: string, post: (event: SessionEvent<E>) => void) {
  let connection = 0;
  let active: SessionHello | undefined;
  return {
    open(version: { major: number; minor: number }, capabilities: readonly string[]): SessionHello {
      if (version?.major !== PROTOCOL_VERSION.major || version?.minor !== PROTOCOL_VERSION.minor)
        throw new CoreError("VERSION_UNSUPPORTED", "Update your Core client.");
      active = {
        version: PROTOCOL_VERSION,
        instanceId,
        sessionId: `${instanceId}:${++connection}`,
        sequence: 0,
        capabilities: [...capabilities],
      };
      return { ...active };
    },
    isCurrent(sessionId: unknown): boolean {
      return active !== undefined && sessionId === active.sessionId;
    },
    close() {
      active = undefined;
    },
    publish(event: E) {
      if (!active) return;
      const { sessionId } = active;
      post({ instanceId, sessionId, sequence: ++active.sequence, event });
    },
    snapshot<S>(sessionId: string, read: () => S): SessionSnapshot<S> {
      if (!active || active.sessionId !== sessionId) throw refreshRequired();
      // `read` is synchronous and flushes prior held deltas. No event can run between the read and cursor capture.
      const state = read();
      return { instanceId, sessionId, sequence: active.sequence, state };
    },
    async dispatch<T>(sessionId: string, call: () => T | Promise<T>): Promise<SessionAnswer<T>> {
      if (!active || active.sessionId !== sessionId) return sessionError(refreshRequired());
      try {
        return { ok: true, value: await call() };
      } catch (error) {
        return sessionError(error);
      }
    },
  };
}

/** Portable client of the official IPC/Worker session. It never retries a mutation. */
export function createOrderedClient<E, S>(wire: {
  open(version: typeof PROTOCOL_VERSION): Promise<SessionAnswer<SessionHello>>;
  invoke(sessionId: string, method: string, args: unknown[]): Promise<SessionAnswer<unknown>>;
  readSnapshot(sessionId: string, chatIds: string[]): Promise<SessionAnswer<SessionSnapshot<S>>>;
  invalidate?(): void;
}) {
  let hello: SessionHello | undefined;
  let opening: Promise<SessionHello> | undefined;
  let generation = 0;
  let recoveryNeeded = false;
  let recovering = false;
  let disconnected = false;
  let buffered: SessionEvent<E>[] = [];
  let bufferedBytes = 0;
  const pending = new Set<(error: Error) => void>();
  const listeners = new Set<(event: E) => void>();
  const recoverListeners = new Set<() => void>();
  const clearBuffer = () => {
    buffered = [];
    bufferedBytes = 0;
  };
  const emit = (event: E) => {
    // A listener can unsubscribe or add another listener during notification.
    const subscribed = Array.from(listeners);
    for (const listener of subscribed) listener(event);
  };
  function invalidate(permanent = false) {
    generation++;
    hello = undefined;
    opening = undefined;
    clearBuffer();
    disconnected = permanent;
    for (const reject of pending) reject(outcomeUnknown());
    pending.clear();
    wire.invalidate?.();
    if (!recoveryNeeded) {
      recoveryNeeded = true;
      const subscribed = Array.from(recoverListeners);
      for (const listener of subscribed) listener();
    }
  }
  function buffer(event: SessionEvent<E>) {
    // This buffer exists only during hello and snapshot. Ordinary native bytes are not sent as change events.
    bufferedBytes += new TextEncoder().encode(JSON.stringify(event)).length;
    if (buffered.length >= SESSION_MAX_EVENTS || bufferedBytes > SESSION_MAX_BYTES) {
      invalidate();
      return;
    }
    buffered.push(event);
  }
  function consume(event: SessionEvent<E>) {
    if (!hello) return;
    if (event.instanceId !== hello.instanceId) {
      invalidate();
      return;
    }
    if (event.sessionId !== hello.sessionId) return;
    if (event.sequence <= hello.sequence) return;
    if (event.sequence !== hello.sequence + 1) {
      invalidate();
      return;
    }
    hello = { ...hello, sequence: event.sequence };
    emit(event.event);
  }
  async function connect() {
    if (disconnected) throw refreshRequired();
    if (hello) return hello;
    if (opening) return opening;
    const epoch = generation;
    const opened = wire
      .open(PROTOCOL_VERSION)
      .then(parseResult)
      .then((value) => {
        if (generation !== epoch) throw refreshRequired();
        if (
          value.version.major !== PROTOCOL_VERSION.major ||
          value.version.minor !== PROTOCOL_VERSION.minor
        )
          throw new CoreError("VERSION_UNSUPPORTED", "Update your Core client.");
        hello = value;
        if (!recovering && !recoveryNeeded) {
          const events = buffered;
          clearBuffer();
          for (const event of events) consume(event);
        }
        return value;
      });
    opening = opened;
    try {
      return await opened;
    } finally {
      if (opening === opened) opening = undefined;
    }
  }
  return {
    async call(method: string, args: unknown[]): Promise<unknown> {
      if (recoveryNeeded || recovering) throw refreshRequired();
      const session = await connect();
      if (recoveryNeeded || recovering || hello?.sessionId !== session.sessionId)
        throw refreshRequired();
      if (!session.capabilities.includes(method))
        throw new CoreError("CAPABILITY_UNAVAILABLE", `This host does not support ${method}.`);
      return new Promise((resolve, reject) => {
        const lost = (error: Error) => reject(error);
        pending.add(lost);
        let invocation: Promise<SessionAnswer<unknown>>;
        try {
          invocation = wire.invoke(session.sessionId, method, args);
        } catch (error) {
          pending.delete(lost);
          reject(error);
          return;
        }
        void invocation.then(
          (answer) => {
            if (!pending.delete(lost)) return;
            try {
              resolve(parseResult(answer));
            } catch (error) {
              reject(error);
            }
          },
          () => {
            if (pending.has(lost)) invalidate(true);
          },
        );
      });
    },
    receive(event: SessionEvent<E>) {
      if (recovering || (opening && !hello)) buffer(event);
      else if (!recoveryNeeded && !disconnected) consume(event);
    },
    lost() {
      invalidate(true);
    },
    onChange(listener: (event: E) => void) {
      listeners.add(listener);
      // The caller attaches this listener before opening or recovering the connection.
      return () => {
        listeners.delete(listener);
      };
    },
    onRecovery(listener: () => void) {
      recoverListeners.add(listener);
      if (recoveryNeeded) listener();
      return () => {
        recoverListeners.delete(listener);
      };
    },
    async recover(chatIds: string[], apply: (state: S) => void): Promise<void> {
      if (recovering) throw refreshRequired();
      if (disconnected) throw refreshRequired();
      recovering = true;
      try {
        // If a second gap or an overflow interrupts the snapshot, take a fresh session and fence.
        for (let attempt = 0; attempt < 3; attempt++) {
          const epoch = generation;
          try {
            const session = await connect();
            const snapshot = parseResult(await wire.readSnapshot(session.sessionId, [...chatIds]));
            if (
              generation !== epoch ||
              snapshot.instanceId !== session.instanceId ||
              snapshot.sessionId !== session.sessionId
            )
              throw refreshRequired();
            apply(snapshot.state);
            hello = { ...session, sequence: snapshot.sequence };
            recoveryNeeded = false;
            const events = buffered;
            clearBuffer();
            for (const event of events) consume(event);
            if (!recoveryNeeded) return;
          } catch (error) {
            if (disconnected) throw error;
            if (generation === epoch) {
              // A failed snapshot has no usable cursor. Require a fresh fence before any call.
              invalidate();
              throw error;
            }
          }
        }
        throw refreshRequired();
      } finally {
        recovering = false;
        clearBuffer();
      }
    },
  };
}
