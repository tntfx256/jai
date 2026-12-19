import { createBatchedStore } from "./batchedStore";
import type { RefStatus } from "./githubRefs";

/**
 * Status of GitHub issues and pull requests, shared by every link in every message.
 * A link subscribes to its own key, so a result re-renders only the links it belongs to.
 * Requests are coalesced into one call per tick-window and never repeated while one is pending or still fresh.
 */
let preview: Record<string, RefStatus | null> | null = null;

const freshFor = 5 * 60_000;

/** Design boards only: fixed statuses, and no call to GitHub. */
export function setPreviewStatuses(statuses: Record<string, RefStatus | null> | null) {
  preview = statuses;
}

const parse = (key: string) => {
  const match = /^(.+)\/(.+)#(\d+)$/.exec(key);
  return match ? { owner: match[1], name: match[2], number: Number(match[3]) } : null;
};

const store = createBatchedStore<RefStatus>({
  batchDelay: 50,
  maxBatch: 100,
  available: () => !preview && Boolean(window.jai?.githubRefStatus),
  freshFor: (value) => (value?.state === "merged" ? Infinity : freshFor),
  changed: (had, value) =>
    had?.value !== value && JSON.stringify(had?.value) !== JSON.stringify(value),
  load(keys, settle) {
    const refs = keys
      .map(parse)
      .filter((ref): ref is NonNullable<ReturnType<typeof parse>> => ref !== null);
    const answer = (result: Record<string, RefStatus | null>) =>
      settle(keys, (key) => result[key] ?? null);
    const call = window.jai?.githubRefStatus;
    if (!call) return answer({});
    call(refs).then(answer, () => answer({}));
  },
});

const read = (key: string) => (preview ? (preview[key] ?? null) : store.get(key));

/** undefined until known; null when GitHub has nothing to show (not found, no access, offline). */
export function useRefStatus(key: string | null, active: boolean): RefStatus | null | undefined {
  return store.useValue(key, active, read);
}
