import {
  createPartitionFile,
  isRecord,
  type PartitionFile,
  type PartitionFileFs,
} from "./browser-partition-file.ts";
import { cleanHistoryUrl, cleanTitle } from "./browser-history-url.ts";
import { prepare, search, type Hit, type Prepared } from "./browser-history-match.ts";

/**
 * The addresses the Browser has visited: one list for the whole app, every chat and every tab, the person's and the agents' alike, kept in
 * memory and in `browser-history.json` in the user-data folder (partition by partition, mode 0600, through a temporary file and a rename:
 * the file code is `browser-partition-file.ts`). Only the main process has it. The window asks it for rows (`search`) and for one to be
 * forgotten (`remove`) over sender-checked channels, and no tool the agents have reaches it.
 *
 * What is kept of a page is in browser-history-url.ts and how it is matched in browser-history-match.ts. A page is one entry, with its title
 * when it is known, how many times it was visited and when last. There are at most 2,000: the one visited longest ago goes. A change is
 * written 2 seconds after the first of a run of them (not moved by the next), and at quit (`flush`).
 *
 * Recording never waits for the file and never throws: a page is added in memory at once, the file is read the first time anything needs it,
 * and what it had is merged under what came in meanwhile. A file that is missing or corrupt is empty. A file that could not be read (another
 * version, no permission, out of file handles) is not: nothing is written over it (the pages stay in memory, and the read is tried again with
 * the next change and when the app quits), and what was forgotten meanwhile is forgotten again when it is read. Forgetting a row is
 * written at once; a change of title is written with the next write, and only a page's first title starts the 2 seconds.
 */

/** An entry as the file holds it: the title, how many visits, and when the last one was (milliseconds since the epoch). */
type Stored = { t: string; v: number; l: number };

export const HISTORY_MAX = 2000;
export const HISTORY_WRITE_MS = 2000;
const MAX_VISITS = 1_000_000;

type Timers = { set(callback: () => void, ms: number): unknown; clear(handle: unknown): void };
const realTimers: Timers = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type BrowserHistoryDeps = {
  fs: PartitionFileFs;
  /** `browser-history.json` in the user-data folder. */
  file: string;
  /** The partition these entries belong to (`browserPartition`): the other partitions' entries stay as they are. */
  partition: string;
  /** A file that could not be read or written: a short code, never a message, an address or a title. */
  onError?: (code: string) => void;
  now?: () => number;
  timers?: Timers;
  newId?: () => string;
};

export type BrowserHistory = {
  /** A page was committed (main frame, http or https, not a failure, not a reload). Returns at once and never throws. */
  visit(url: unknown, title?: unknown): void;
  /** The page's title became known (or changed): added to the entry that is kept for it, if there is one. */
  retitle(url: unknown, title: unknown): void;
  /** The best rows for what was typed. */
  search(query: unknown): Promise<Hit[]>;
  /** Forgets one address. True when it was there. */
  remove(url: unknown): Promise<boolean>;
  /** Writes what waits, now (quitting). Never rejects. */
  flush(): Promise<void>;
};

/** An address without its scheme, `www.` and closing slash, in lower case: the form Chromium gives a page that has no title. */
const bare = (text: string) =>
  text
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/$/, "");

/** The entries of one partition as the file holds them, with what is not an entry left out and the newest 2,000 kept. */
function entriesOf(value: unknown): Map<string, Stored> {
  const found = new Map<string, Stored>();
  if (!isRecord(value)) return found;
  for (const [key, entry] of Object.entries(value)) {
    if (!isRecord(entry)) continue;
    const url = cleanHistoryUrl(key);
    const visits = entry.v;
    const last = entry.l;
    if (!url || typeof visits !== "number" || !Number.isSafeInteger(visits) || visits < 1) continue;
    if (typeof last !== "number" || !Number.isFinite(last) || last < 0) continue;
    const before = found.get(url);
    if (before && before.l >= last) continue;
    // Rebuilt from the three fields: whatever else the file carries is not passed on.
    found.set(url, {
      t: cleanTitle(entry.t),
      v: Math.min(visits, MAX_VISITS),
      l: last,
    });
  }
  return new Map([...found].sort((a, b) => a[1].l - b[1].l).slice(-HISTORY_MAX));
}

export function createBrowserHistory(deps: BrowserHistoryDeps): BrowserHistory {
  const { partition } = deps;
  const now = deps.now ?? Date.now;
  const timers = deps.timers ?? realTimers;
  const file: PartitionFile<Stored> = createPartitionFile({
    fs: deps.fs,
    file: deps.file,
    onError: deps.onError,
    newId: deps.newId,
    entriesOf,
  });
  // Oldest visit first: the first key is the one that goes at the cap.
  const entries = new Map<string, Prepared>();
  let loaded = false;
  let loading: Promise<boolean> | null = null;
  // What was forgotten while the file could not be read: a read that comes later does not bring it back.
  const forgotten: ((url: string) => boolean)[] = [];

  /** Puts what the file had under what came in meanwhile, which is newer. */
  function merge(stored: Map<string, Stored>) {
    const newer = [...entries.values()];
    entries.clear();
    for (const [url, entry] of stored)
      if (!forgotten.some((gone) => gone(url)))
        entries.set(url, prepare({ url, title: entry.t, visits: entry.v, last: entry.l }));
    for (const page of newer) {
      const before = entries.get(page.url);
      entries.delete(page.url);
      entries.set(
        page.url,
        before
          ? prepare({
              ...page,
              title: page.title || before.title,
              visits: Math.min(before.visits + page.visits, MAX_VISITS),
            })
          : page,
      );
    }
    while (entries.size > HISTORY_MAX) entries.delete(entries.keys().next().value as string);
  }

  /** Reads the file, the first time anything needs it, and again each time after a read that failed. True once it has been read. */
  function load(): Promise<boolean> {
    if (loaded) return Promise.resolve(true);
    loading ??= file.read(partition).then(({ entries: stored, failed }) => {
      loading = null;
      if (failed) return false;
      merge(stored);
      forgotten.length = 0;
      loaded = true;
      return true;
    });
    return loading;
  }

  // What is written 2 seconds after the first change of a run, at once for what is forgotten, and at quit.
  let dirty = false;
  let timer: unknown = null;
  let chain: Promise<unknown> = Promise.resolve();
  async function write(): Promise<boolean> {
    if (!dirty) return true;
    // A file that cannot be read is not written over: the read that was under way when this began may have been the one that failed, so it is
    // tried once more, and then the change stays for the next try.
    if (!((await load()) || (await load()))) return false;
    dirty = false;
    const snapshot = [...entries.values()];
    const ok = await file.change(partition, (mine) => {
      mine.clear();
      for (const entry of snapshot)
        mine.set(entry.url, { t: entry.title, v: entry.visits, l: entry.last });
    });
    if (!ok) dirty = true;
    return ok;
  }
  const writeNow = (): Promise<boolean> => {
    if (timer !== null) timers.clear(timer);
    timer = null;
    const next = chain.then(write);
    chain = next.catch(() => {});
    return next.catch(() => false);
  };
  /** Something changed. `soon` starts the 2 seconds (a change of title does not: it goes with the next write). */
  const changed = (soon = true) => {
    dirty = true;
    if (!soon || timer !== null) return;
    timer = timers.set(() => {
      timer = null;
      void writeNow();
    }, HISTORY_WRITE_MS);
  };

  const titleFor = (url: string, title: unknown): string => {
    const clean = cleanTitle(title);
    return bare(clean) === bare(url) ? "" : clean;
  };
  /** Forgets what `gone` says, in memory now and in what the file has when it is read. */
  async function forget(gone: (url: string) => boolean): Promise<boolean> {
    await load();
    if (!loaded) forgotten.push(gone);
    let removed = false;
    for (const url of entries.keys())
      if (gone(url)) {
        entries.delete(url);
        removed = true;
      }
    // Not read yet: what the file has is forgotten when it is read, and that is a change to write though nothing of it is in memory.
    if (removed || !loaded) {
      changed(false);
      await writeNow();
    }
    return removed;
  }

  return {
    visit(url, title) {
      try {
        const key = cleanHistoryUrl(url);
        if (!key) return;
        const before = entries.get(key);
        entries.delete(key);
        entries.set(
          key,
          prepare({
            url: key,
            title: titleFor(key, title) || before?.title || "",
            visits: Math.min((before?.visits ?? 0) + 1, MAX_VISITS),
            last: now(),
          }),
        );
        while (entries.size > HISTORY_MAX) entries.delete(entries.keys().next().value as string);
        changed();
        void load();
      } catch {
        // A page is never held up by the list of pages.
      }
    },

    retitle(url, title) {
      try {
        const key = cleanHistoryUrl(url);
        const before = key ? entries.get(key) : undefined;
        if (!key || !before) return;
        const named = titleFor(key, title);
        if (!named || named === before.title) return;
        entries.set(key, prepare({ ...before, title: named }));
        changed(before.title === "");
      } catch {
        // As above.
      }
    },

    async search(query) {
      if (typeof query !== "string") return [];
      await load();
      return search(entries.values(), query, now());
    },

    remove(url) {
      return typeof url === "string"
        ? forget((candidate) => candidate === url)
        : Promise.resolve(false);
    },

    async flush() {
      await writeNow();
    },
  };
}
