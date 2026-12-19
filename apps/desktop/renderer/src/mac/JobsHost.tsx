import * as React from "react";
import type { JobInfo, JobOutput, ToolActivityEntry } from "@jai/plugin-api/contracts";
import { JobPane, JobRef, type JobData } from "./Jobs";
import { AgentsPane } from "./AgentPane";
import { JOB_READ_MS, type JobsState, type JobsStore } from "./jobsStore";

/** Jobs wired to the app: the rows in the Agents pane, one job opened, and the card in a message (docs/design/jobs.md). */

/** Where focus goes when a step the user just took opens the list or a job: set by that step and taken once. */
export type JobFocus = { current: string | "back" | null };

/** One value read from the store: the caller is drawn again only when that value changes. */
export const useJobsValue = <T,>(store: JobsStore, read: (state: JobsState) => T) =>
  React.useSyncExternalStore(store.subscribe, () => read(store.get()));

/** The jobs of this chat, as the store has them now. */
export function useJobs(store: JobsStore, chatId: string) {
  React.useSyncExternalStore(store.subscribe, store.get);
  return store.of(chatId);
}

/** The list: what runs first, then the rest, the latest first. Archived jobs are not in it. */
export const listedJobs = (jobs: readonly JobInfo[]) =>
  jobs
    .filter((job) => !job.archived)
    .sort(
      (a, b) =>
        Number(b.state === "running") - Number(a.state === "running") ||
        b.startedAt.localeCompare(a.startedAt),
    );

export function jobData(
  job: JobInfo,
  now: number,
  chatId: string,
  agentName: (id: string) => string | undefined = () => undefined,
): JobData {
  const end = job.endedAt ? Date.parse(job.endedAt) : now;
  return {
    id: job.id,
    command: job.command,
    state: job.state,
    seconds: Math.max(0, Math.round((end - Date.parse(job.startedAt)) / 1000)),
    exitCode: job.exitCode,
    by: job.ownerChatId === chatId ? undefined : (agentName(job.ownerChatId) ?? "an agent"),
    output: job.lastLine,
    stopping: job.stopping,
    archived: job.archived,
  };
}

/** Subscribe the list, not JaiApp: a running job's elapsed time must not redraw the chat. */
export function AgentsListHost({
  store,
  chatId,
  agentName,
  ...list
}: Omit<React.ComponentProps<typeof AgentsPane>, "jobs"> & {
  store: JobsStore;
  chatId: string;
  agentName: (id: string) => string | undefined;
}) {
  const { jobs, now } = useJobs(store, chatId);
  return (
    <AgentsPane
      {...list}
      jobs={listedJobs(jobs).map((job) => jobData(job, now, chatId, agentName))}
    />
  );
}

/** The output of the job on show: read at once, each second while it runs, and once more when it has ended. */
function useJobOutput(chatId: string, jobId: string, running: boolean) {
  const [state, setState] = React.useState<{ id: string; read?: JobOutput }>({ id: jobId });
  React.useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      let again = running;
      try {
        const next = await window.jai.jobOutput(chatId, jobId);
        if (live && next)
          setState((had) =>
            had.id === jobId &&
            had.read?.output === next.output &&
            had.read.truncated === next.truncated
              ? had
              : { id: jobId, read: next },
          );
      } catch {
        again = true;
      }
      if (live && again) timer = setTimeout(read, JOB_READ_MS);
    };
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [chatId, jobId, running]);
  return state.id === jobId ? state.read : undefined;
}

export function JobHost({
  store,
  chatId,
  jobId,
  agentName,
  error,
  focus,
  onBack,
  onStop,
  onArchive,
}: {
  store: JobsStore;
  chatId: string;
  jobId: string;
  agentName: (id: string) => string | undefined;
  error?: string;
  focus: JobFocus;
  onBack: () => void;
  onStop: (id: string) => void;
  onArchive: (id: string) => void;
}) {
  const { jobs, now } = useJobs(store, chatId);
  const job = jobs.find((item) => item.id === jobId);
  const read = useJobOutput(chatId, jobId, job?.state === "running");
  if (!job) return null;
  return (
    <JobPane
      job={{
        ...jobData(job, now, chatId, agentName),
        output: read?.output,
        truncated: read?.truncated,
      }}
      loading={!read}
      error={error}
      focus={focus}
      onBack={onBack}
      onStop={onStop}
      onArchive={onArchive}
    />
  );
}

export type JobRefs = { store: JobsStore; chatId: string; open(id: string): void };
export const JobRefsContext = React.createContext<JobRefs | null>(null);

/** The cards of the jobs a message's calls started, in the order they were started. */
export function JobRefStrip({ entries }: { entries: readonly ToolActivityEntry[] }) {
  const refs = React.useContext(JobRefsContext);
  const started = entries.filter((entry) => entry.jobId);
  if (!refs || !started.length) return null;
  return <JobCards refs={refs} entries={started} />;
}

function JobCards({ refs, entries }: { refs: JobRefs; entries: readonly ToolActivityEntry[] }) {
  const { jobs, loaded, now } = useJobs(refs.store, refs.chatId);
  // Until the jobs are read, one that is missing is not yet known to be gone.
  if (!loaded) return null;
  return (
    <div className="ws-agent-refs">
      {entries.map((entry) => {
        const job = jobs.find((item) => item.id === entry.jobId);
        return job ? (
          <JobRef key={entry.id} job={jobData(job, now, refs.chatId)} onOpen={refs.open} />
        ) : (
          <JobRef
            key={entry.id}
            gone
            job={{
              id: entry.jobId!,
              command: entry.jobCommand ?? "",
              state: "stopped",
              seconds: 0,
            }}
          />
        );
      })}
    </div>
  );
}
