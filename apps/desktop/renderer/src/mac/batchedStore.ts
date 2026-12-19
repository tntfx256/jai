import { useEffect, useMemo, useSyncExternalStore } from "react";

/**
 * Answers about many keys, shared by every subscriber in every message. A subscriber hears only about its own key. Requests
 * are coalesced into one load per tick-window, and a key is not asked again while one is pending or its answer is still fresh.
 */
export function createBatchedStore<V>({
  batchDelay,
  maxBatch,
  available,
  load,
  freshFor,
  changed,
}: {
  batchDelay: number;
  maxBatch: number;
  /** False when there is nobody to ask: nothing is queued. */
  available: () => boolean;
  /** Asks about `keys`, and gives `settle` every one of them, in one go or in groups. A key without an answer is null. */
  load: (
    keys: string[],
    settle: (keys: string[], answer: (key: string) => V | null) => void,
  ) => void;
  /** How long an answer is reused, in milliseconds. */
  freshFor: (value: V | null) => number;
  /** Whether an answer is news to the key's subscribers; `had` is undefined for the first one. */
  changed: (had: { value: V | null } | undefined, value: V | null) => boolean;
}) {
  const entries = new Map<string, { value: V | null; fresh: number }>();
  const queued = new Set<string>();
  const pending = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const notify = (key: string) => listeners.get(key)?.forEach((listener) => listener());
  const subscribeTo = (key: string) => (listener: () => void) => {
    let set = listeners.get(key);
    if (!set) listeners.set(key, (set = new Set()));
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (!set!.size) listeners.delete(key);
    };
  };
  const noSubscription = () => () => {};

  function settle(keys: string[], answer: (key: string) => V | null) {
    const now = Date.now();
    for (const key of keys) {
      pending.delete(key);
      const value = answer(key);
      const had = entries.get(key);
      entries.set(key, { value, fresh: now + freshFor(value) });
      if (changed(had, value)) notify(key);
    }
  }

  function flush() {
    timer = undefined;
    const keys = [...queued].slice(0, maxBatch);
    keys.forEach((key) => {
      queued.delete(key);
      pending.add(key);
    });
    if (queued.size) timer = setTimeout(flush, batchDelay);
    load(keys, settle);
  }

  function request(key: string) {
    if (!available()) return;
    const entry = entries.get(key);
    if (pending.has(key) || queued.has(key) || (entry && entry.fresh > Date.now())) return;
    queued.add(key);
    if (timer === undefined) timer = setTimeout(flush, batchDelay);
  }

  const get = (key: string) => entries.get(key)?.value;

  return {
    request,
    get,
    /** Records an answer known without asking: it stays. */
    put(key: string, value: V | null) {
      entries.set(key, { value, fresh: Infinity });
      notify(key);
    },
    /** The key's answer, undefined until known, asked for while `active`. `read` replaces where the answer is read from. */
    useValue(
      key: string | null,
      active: boolean,
      read: (key: string) => V | null | undefined = get,
    ): V | null | undefined {
      const snapshot = () => (key ? read(key) : undefined);
      // A new subscribe function would resubscribe on every render, so it is made once per key.
      const subscribe = useMemo(() => (key ? subscribeTo(key) : noSubscription), [key]);
      const value = useSyncExternalStore(subscribe, snapshot, snapshot);
      useEffect(() => {
        if (key && active) request(key);
      }, [key, active]);
      return value;
    },
  };
}
