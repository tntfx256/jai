import type { JobInfo, JobOutput } from "@jai/plugin-api/contracts";

/** The app's side of background jobs (docs/design/jobs.md). Missing from a preload built before them. */
export type JobsAPI = {
  listJobs(chatId: string): Promise<JobInfo[]>;
  jobOutput(chatId: string, jobId: string): Promise<JobOutput | null>;
  stopJob(chatId: string, jobId: string): Promise<boolean>;
  archiveJob(chatId: string, jobId: string): Promise<boolean>;
  onJobs(callback: (chatId: string) => void): () => void;
};

/** How often a running job is read again: its time and its last line change without an event. */
export const JOB_READ_MS = 1000;

export type JobsState = {
  chatId: string;
  jobs: readonly JobInfo[];
  /** False until the chat's jobs have been read once: a job that is not listed is only then known to be gone. */
  loaded: boolean;
  /** When they were read, which is what a running job's time is counted to. */
  now: number;
};

/**
 * The jobs of the chat on show. Held outside the app's state, so that a running job redraws only what shows jobs. It reads when the
 * chat changes and when the engine says the jobs did, and each second while one runs.
 */
export function createJobsStore(api: () => Partial<JobsAPI>) {
  let state: JobsState = { chatId: "", jobs: [], loaded: false, now: Date.now() };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  let reading = 0;
  const listeners = new Set<() => void>();
  // Each chat's last read, so that a job left open is there on the first draw back and its view is not made again.
  const last = new Map<string, JobsState>();
  const none = (chatId: string): JobsState => ({
    chatId,
    jobs: [],
    loaded: false,
    now: Date.now(),
  });
  // What was read before, for a chat not read yet this time: a job missing from it may have started since, so it is not `loaded`.
  const before = (chatId: string): JobsState => {
    const had = last.get(chatId);
    return had ? { ...had, loaded: false } : none(chatId);
  };
  const publish = (next: JobsState) => {
    state = next;
    if (next.loaded) last.set(next.chatId, next);
    for (const listener of listeners) listener();
  };
  const read = async () => {
    clearTimeout(timer);
    const chatId = state.chatId;
    const turn = ++reading;
    const list = api().listJobs;
    if (!chatId || !list) return;
    let jobs: readonly JobInfo[];
    try {
      jobs = (await list(chatId)) ?? [];
    } catch {
      // What was read stays, and a later read may work.
      if (turn === reading) timer = setTimeout(read, JOB_READ_MS);
      return;
    }
    // A newer read, or another chat, has taken over.
    if (turn !== reading) return;
    const running = jobs.some((job) => job.state === "running");
    if (running || !state.loaded || JSON.stringify(jobs) !== JSON.stringify(state.jobs))
      publish({ chatId, jobs, loaded: true, now: Date.now() });
    if (running) timer = setTimeout(read, JOB_READ_MS);
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get: () => state,
    /** This chat's jobs: the ones on show, or what was last read of them. */
    of: (chatId: string) => (state.chatId === chatId ? state : before(chatId)),
    /** Follows the jobs of this chat from now on. */
    watch(chatId: string) {
      unsubscribe ??= api().onJobs?.((changed) => {
        if (changed === state.chatId) void read();
      });
      if (chatId !== state.chatId) publish(before(chatId));
      void read();
    },
    /** Refresh after an explicit command, without switching the chat the store watches. */
    refresh(chatId: string) {
      if (chatId === state.chatId) void read();
    },
    dispose() {
      clearTimeout(timer);
      reading++;
      if (typeof unsubscribe === "function") unsubscribe();
      unsubscribe = undefined;
    },
  };
}
export type JobsStore = ReturnType<typeof createJobsStore>;
