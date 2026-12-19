// The Worker binding keeps native structured-clone values, but negotiates the same ordered session as the desktop.
import {
  createOrderedClient,
  createOrderedHost,
  sessionError,
  type OfficialChatSnapshot,
  type SessionAnswer,
  type SessionHello,
  type SessionSnapshot,
} from "@jai/chat-state/ordered-session";
import { PHONE_BRIDGE_METHODS, type PhoneBridge, type PhoneChange } from "./bridge.ts";

export interface Post {
  (message: unknown): void;
}

/** The trusted Worker owns the operation allowlist, instance and connection sequence. */
export function serveBridge(
  bridge: PhoneBridge,
  post: Post,
  snapshot: (ids: unknown) => OfficialChatSnapshot,
) {
  const allowed: ReadonlySet<string> = new Set(PHONE_BRIDGE_METHODS);
  const host = createOrderedHost<PhoneChange>(crypto.randomUUID(), (change) =>
    post({ type: "bridgeChange", change }),
  );
  return {
    receive(message: any): boolean {
      if (!["bridge", "bridgeHello", "bridgeSnapshot"].includes(message?.type)) return false;
      const { id, method, args, sessionId } = message;
      const answer = (reply: SessionAnswer<unknown>) => {
        try {
          post({ type: "bridgeResult", id, reply });
        } catch (error) {
          post({ type: "bridgeResult", id, reply: sessionError(error) });
        }
      };
      if (message.type === "bridgeHello") {
        try {
          answer({ ok: true, value: host.open(message.version, [...allowed]) });
        } catch (error) {
          answer(sessionError(error));
        }
        return true;
      }
      if (message.type === "bridgeSnapshot") {
        try {
          answer({ ok: true, value: host.snapshot(sessionId, () => snapshot(message.chatIds)) });
        } catch (error) {
          answer(sessionError(error));
        }
        return true;
      }
      if (typeof method !== "string" || !allowed.has(method) || !Array.isArray(args)) {
        answer(sessionError(new Error(`No such method: ${String(method)}`)));
        return true;
      }
      const [head, tail] = method.split(".");
      const owner = tail ? (bridge as any)[head] : bridge;
      void host.dispatch(sessionId, () => owner[tail ?? head](...args)).then(answer);
      return true;
    },
    change: (change: PhoneChange) => host.publish(change),
  };
}

/** Bind the phone page to the same negotiated state and event recovery used by the desktop. */
export function createBridgeClient(post: Post) {
  let sequence = 0;
  const pending = new Map<
    number,
    { resolve(value: SessionAnswer<any>): void; reject(error: Error): void }
  >();
  const request = <T>(type: string, fields: Record<string, unknown>) =>
    new Promise<SessionAnswer<T>>((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      try {
        post({ type, id, ...fields });
      } catch (error) {
        pending.delete(id);
        // A noncloneable local argument never arrived at the Worker.
        resolve(sessionError(error));
      }
    });
  const clearPending = () => {
    for (const waiting of pending.values())
      waiting.reject(new Error("The Worker connection was interrupted."));
    pending.clear();
  };
  const ordered = createOrderedClient<PhoneChange, OfficialChatSnapshot>({
    invalidate: clearPending,
    open: (version) => request<SessionHello>("bridgeHello", { version }),
    invoke: (sessionId, method, args) => request("bridge", { sessionId, method, args }),
    readSnapshot: (sessionId, chatIds) =>
      request<SessionSnapshot<OfficialChatSnapshot>>("bridgeSnapshot", { sessionId, chatIds }),
  });
  const path = (names: string[]): any =>
    new Proxy(() => {}, {
      get: (_target, name) =>
        typeof name === "string" && name !== "then" ? path([...names, name]) : undefined,
      apply: (_target, _this, args) => ordered.call(names.join("."), args),
    });
  return {
    bridge: path([]) as PhoneBridge,
    receive(message: any): boolean {
      if (message?.type === "bridgeChange") {
        ordered.receive(message.change);
        return true;
      }
      if (message?.type !== "bridgeResult") return false;
      const waiting = pending.get(message.id);
      pending.delete(message.id);
      if (waiting)
        waiting.resolve(
          message.reply ??
            sessionError(new Error(message.error?.message ?? "The engine has not started.")),
        );
      return true;
    },
    lost: ordered.lost,
    onChange: ordered.onChange,
    onRecovery: ordered.onRecovery,
    recover: ordered.recover,
  };
}
