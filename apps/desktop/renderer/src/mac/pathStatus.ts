import { createBatchedStore } from "./batchedStore";
import type { PathTarget } from "./filePaths";

/**
 * Which paths in chat exist, shared by every path in every message. A path subscribes to its own key, so an answer re-renders
 * only the paths it belongs to. Asks are batched per chat, and a known answer is reused for a short while: files come and go.
 */
const freshFor = 30_000;
/** A missing path is asked again soon: the file may be made a moment later. */
const missingFor = 3_000;
const separator = "\u0000";

const keyOf = (chatId: string | null, path: string) => `${chatId ?? ""}${separator}${path}`;

const store = createBatchedStore<PathTarget>({
  batchDelay: 30,
  maxBatch: 100,
  available: () => Boolean(window.jai?.pathStatus),
  freshFor: (value) => (value ? freshFor : missingFor),
  // The first answer is news even when it is "missing": a path waiting for it is drawn differently from one known to be gone.
  changed: (had, value) =>
    !had || had.value?.path !== value?.path || had.value?.kind !== value?.kind,
  load(keys, settle) {
    const byChat = new Map<string, string[]>();
    for (const key of keys) {
      const [chatId, path] = key.split(separator);
      byChat.set(chatId, [...(byChat.get(chatId) ?? []), path]);
    }
    for (const [chat, paths] of byChat) {
      const chatId = chat || null;
      const answer = (result: Record<string, PathTarget | null>) =>
        settle(
          paths.map((path) => keyOf(chatId, path)),
          (key) => result[key.split(separator)[1]] ?? null,
        );
      const call = window.jai?.pathStatus;
      if (!call) {
        answer({});
        continue;
      }
      call(chatId, paths).then(answer, () => answer({}));
    }
  },
});

/** Records what is known about paths without asking the main process: design boards and tests. */
export function setKnownPaths(chatId: string | null, found: Record<string, PathTarget | null>) {
  for (const [path, value] of Object.entries(found)) store.put(keyOf(chatId, path), value);
}

/** Asks again about one path if the last answer is old enough. Called when the pointer reaches a path that was not found. */
export function recheckPath(chatId: string | null, path: string) {
  store.request(keyOf(chatId, path));
}

/** undefined until known; null when nothing is there. `active` is false while the message is still arriving. */
export function usePathTarget(
  path: string | null,
  chatId: string | null,
  active: boolean,
): PathTarget | null | undefined {
  return store.useValue(path ? keyOf(chatId, path) : null, active);
}
