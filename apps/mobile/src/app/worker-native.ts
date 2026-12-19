// The Worker's side of the native plugin: a Worker cannot reach Capacitor, so each call is posted to the page, which makes it and posts
// the answer back; events from the plugin come the same way.
import type { PhoneNative } from "../node/native.ts";

export interface Post {
  (message: unknown): void;
}

export function createWorkerNative(post: Post): PhoneNative & { receive(data: any): void } {
  let sequence = 0;
  const calls = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  const handlers = new Map<string, ((event: any) => void)[]>();
  return {
    call: (method, args = {}) =>
      new Promise((resolve, reject) => {
        const call = ++sequence;
        calls.set(call, { resolve, reject });
        post({ type: "native", call, method, args });
      }),
    on: (name, handler) => void handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    receive(data) {
      if (data.type === "nativeEvent")
        return void handlers.get(data.name)?.forEach((handler) => handler(data.ev));
      if (data.type !== "nativeResult") return;
      const call = calls.get(data.call);
      calls.delete(data.call);
      if (data.error !== undefined) call?.reject(new Error(data.error));
      else call?.resolve(data.result ?? {});
    },
  };
}
