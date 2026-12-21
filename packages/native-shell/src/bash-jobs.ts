import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { captureOutput, createBashTool, spillRootFor, TIMEOUT } from "./bash.ts";
import { prepareBashWorkspace } from "@jai/plugin-api/workspace";
import type { ToolResult } from "@jai/plugin-api/contracts";
import type { ApproveShellCommand, ToolCallContext } from "@jai/plugin-api/tools";
import { keptNote } from "@jai/plugin-api/spill";
import type { JobEnd, JobInfo, JobOutput } from "@jai/plugin-api/contracts";

/** The arguments the managed bash contract's parse() returns: a foreground command, or a job action with what it needs. */
type ManagedBashArgs =
  | { action?: undefined; command: string }
  | { action: "start"; command: string }
  | { action: "list" }
  | { action: "status" | "stop" | "kill"; jobId: string }
  | { action: "tail"; jobId: string; cursor?: number }
  | { action: "wait"; jobId: string };

/** A background job. The fields after started are set as the job starts, runs and ends. */
interface Job {
  id: string;
  ownerChatId: string;
  /** The chat's jobs, from which the job removes itself. */
  owner: Map<string, Job>;
  removeEmptyChat(): void;
  status: string;
  /** The first characters of the command, which is what the model's list shows. */
  command: string;
  /** The whole command, for the app. */
  fullCommand: string;
  startedAt: string;
  endedAt?: string;
  archived?: boolean;
  done: boolean;
  /** The most recent output, and the stream offsets of its first and one-past-last UTF-16 units. */
  output: string;
  base: number;
  end: number;
  /** Settles when the job has started or failed to; resolveStarted settles it. */
  started: Promise<void>;
  resolveStarted: () => void;
  cancelled?: boolean;
  child?: ChildProcess;
  pid?: number;
  exited?: boolean;
  /** Settles when the child has closed. */
  finished?: Promise<void>;
  /** What a stop or kill asked for, and what a kill replaced. */
  requested?: "stopped" | "killed";
  replaced?: "stopped" | "killed";
  /** Settles when the sweep of the group, started by the guardian's exit, has ended. */
  swept?: Promise<void>;
  termination?: Promise<void>;
  timer?: NodeJS.Timeout;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  /**
   * A plain command the call is still waiting for (`keepRunning`): it is in no list and counts against no limit. False once it went on
   * as a job.
   */
  waitedFor?: boolean;
  /** A plain command that went on: its output from the start, for the file written when it ends. */
  capture?: ReturnType<typeof captureOutput>;
  /** That file. */
  outputFile?: string;
  /** Ends what watches over it: for the stop of the turn that ran the command, and for JAI's own end. */
  unwatch?: () => void;
  /** Calls waiting for the end of the job. */
  waiters: number;
  /** Set when a result shown to the job's own owner (the chat or agent that started it) showed that it had ended. */
  endSeen?: boolean;
}

const MAX_ACTIVE = 16,
  MAX_CHAT_ACTIVE = 4,
  // With `keepRunning`, where a command that goes on takes a place too.
  MAX_ACTIVE_KEPT = 32,
  MAX_CHAT_ACTIVE_KEPT = 12,
  MAX_RECORDS = 128,
  MAX_CHAT_RECORDS = 32;
const OUTPUT_LIMIT = 64 * 1024;
/** The longest one `wait` call waits. */
const WAIT_MS = 300_000;
// What the app is sent: enough to read what a job is doing without moving the whole buffer each second.
const VIEW_LIMIT = 16_000;
/** Output as a person reads it: no colour or cursor codes, and a line a carriage return wrote over shows only what is left on it. */
const readable = (text: string) =>
  text
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]+[0-~]|[@-_])/g, "")
    .split("\n")
    .map((line) => {
      // A loop, not /\r+$/, which takes seconds on a long run of carriage returns.
      let end = line.length;
      while (end && line[end - 1] === "\r") end--;
      const shown = line.slice(0, end);
      return shown.slice(shown.lastIndexOf("\r") + 1);
    })
    .join("\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
const jobState = (job: Job): JobInfo["state"] =>
  !job.done
    ? "running"
    : job.status === "stopped" || job.status === "killed"
      ? "stopped"
      : job.status === "exited" && job.exitCode === 0
        ? "done"
        : "failed";
const jobInfo = (job: Job): JobInfo => ({
  id: job.id,
  command: job.fullCommand,
  state: jobState(job),
  startedAt: job.startedAt,
  endedAt: job.endedAt ?? null,
  ...(job.exitCode != null ? { exitCode: job.exitCode } : {}),
  ownerChatId: job.ownerChatId,
  lastLine: (readable(job.output.slice(-4000)).trimEnd().split("\n").at(-1) ?? "").slice(-300),
  ...(job.requested && !job.done ? { stopping: true } : {}),
  ...(job.archived ? { archived: true } : {}),
});
// The guardian holds the process group open and kills it when the parent's pipe closes.
// No command text is interpolated into this script. The order matters: the watchdog is armed (it
// ignores TERM) first, and TERM stays at its default until the command has forked. A stop before
// then ends the guardian and the watchdog kills anything that escaped, and the command never
// inherits a trap that would swallow a stop. The watchdog kills the guardian before the group, so
// a command still being forked is already in the group when the group is killed.
const guardian = `
ready=$( (trap '' TERM; echo r; exec >&-; while IFS= read -r line; do :; done; kill -KILL $$ 2>/dev/null; n=0; while kill -0 $$ 2>/dev/null && [ $n -lt 50 ]; do sleep 0.02; n=$((n+1)); done; kill -KILL -$$) <&0 3>&- & )
[ -n "$ready" ] || { printf '1\n' >&3; kill -KILL -$$; }
"$@" </dev/null 3>&- &
child=$!
trap : TERM
wait "$child"
code=$?
while [ "$code" -gt 128 ] && kill -0 "$child" 2>/dev/null; do
  wait "$child"
  code=$?
done
printf '%s\n' "$code" >&3
kill -KILL -$$
`;
/**
 * Does the guardian's last duty for a plain command that went on, which runs as `/bin/bash -c` itself and has none: it kills the
 * command's process group (its only argument) when JAI is gone, which closes the pipe. JAI kills it when the command has ended.
 */
const watcher = `
trap '' TERM INT HUP
while IFS= read -r line; do :; done
n=0
while kill -KILL -"$1" 2>/dev/null && [ $n -lt 50 ]; do sleep 0.02; n=$((n+1)); done
`;
/** Starts it, or gives nothing when it cannot start (no file descriptor is left): the command then goes on unwatched. */
const watchOver = (pgid: number) => {
  try {
    const child = spawn("/bin/sh", ["-c", watcher, "jai-watcher", String(pgid)], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    return child;
  } catch {
    return undefined;
  }
};
/** How much of a command's output its call shows when the command goes on. */
const KEPT_OUTPUT_CHARS = 8000;
const result = (value: unknown): ToolResult => ({ content: JSON.stringify(value) });
const validateChat: (chatId: unknown) => asserts chatId is string = (chatId) => {
  if (typeof chatId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(chatId))
    throw new Error("Invalid chatId");
};
const metadata = (job: Job) => ({
  jobId: job.id,
  status: job.status,
  ...(job.pid ? { pid: job.pid } : {}),
  ...(job.exitCode != null ? { exitCode: job.exitCode } : {}),
  ...(job.signal ? { signal: job.signal } : {}),
  ...(job.outputFile ? { outputFile: job.outputFile } : {}),
});
/**
 * Kills a process group now and every 2 ms after until it is empty, for at most 2 s, and settles then. A
 * member that is inside a fork when a kill lands leaves its child out of that kill, and the child can
 * fork again before the next, so one kill is not enough. ESRCH means the group is empty; EPERM means its
 * members are still exiting. The timers stay referenced: a host that waits for a stop or kill must not
 * exit before the sweep has finished.
 */
const sweepGroup = (pgid: number) =>
  new Promise<void>((resolve) => {
    let left = 1000;
    const sweep = () => {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EPERM") return resolve();
      }
      if (--left) setTimeout(sweep, 2);
      else resolve();
    };
    sweep();
  });

/**
 * `wakeOnEnd`: report jobs that end by themselves to `onJobEnded`, so the engine can wake the chat that started them, and say so in
 * the Bash definition (the registry adds the sentence). Off by default: evals, benches and tests that start jobs behave as before.
 * `keepRunning`: a plain command that takes longer than `foregroundMs` goes on as a job instead of being killed, and the action `wait`
 * waits for a job. Every command is then started as a job is, so that it can go on as one: a running child cannot be handed over. It is
 * version 2 of the tool. Off by default too.
 */
export function createManagedBashTool({
  workspaceRoot,
  wakeOnEnd = false,
  keepRunning = false,
  foregroundMs = TIMEOUT,
  waitMs = WAIT_MS,
  approveShellCommand,
}: {
  workspaceRoot: string;
  wakeOnEnd?: boolean;
  keepRunning?: boolean;
  foregroundMs?: number;
  waitMs?: number;
  approveShellCommand?: ApproveShellCommand;
}) {
  const foreground = createBashTool({ workspaceRoot, approveShellCommand });
  const chats = new Map<string, Map<string, Job>>();
  const records = new Set<Job>();
  const listeners = new Set<(chatId: string) => void>();
  const endListeners = new Set<(end: JobEnd) => void>();
  /** The last 20 lines of a job's output, at most 2,000 characters, as a person reads it. */
  const lastOutput = (job: Job) => {
    const lines = readable(job.output.slice(-8000)).trimEnd().split("\n").slice(-20).join("\n");
    let from = Math.max(0, lines.length - 2000);
    if (/[\uDC00-\uDFFF]/.test(lines[from] ?? "")) from++;
    return lines.slice(from);
  };
  const reportEnd = (job: Job, chatId: string) => {
    if (!wakeOnEnd || closed || job.requested || !["exited", "failed"].includes(job.status)) return;
    // Whoever waits for it is told by the call that waits.
    if (job.waiters) return;
    const end = {
      chatId,
      ownerChatId: job.ownerChatId,
      job: jobInfo(job),
      output: lastOutput(job),
    };
    for (const listener of endListeners) {
      try {
        listener(end);
      } catch (error) {
        console.error("A job-end listener failed:", error);
      }
    }
  };
  /** A result is about to show these jobs to `ownerChatId`: those of its own that have ended count as seen. */
  const seenBy = (ownerChatId: string, jobs: Iterable<Job>) => {
    for (const job of jobs) if (job.done && job.ownerChatId === ownerChatId) job.endSeen = true;
  };
  /** Says a chat's jobs changed: one started, was asked to stop, ended or left. Not for output. */
  const changed = (chatId: string) => {
    for (const listener of listeners) {
      try {
        listener(chatId);
      } catch (error) {
        console.error("A jobs listener failed:", error);
      }
    }
  };
  const limits = keepRunning
    ? { all: MAX_ACTIVE_KEPT, chat: MAX_CHAT_ACTIVE_KEPT }
    : { all: MAX_ACTIVE, chat: MAX_CHAT_ACTIVE };
  const running = (jobs: Iterable<Job>) => {
    let n = 0;
    for (const job of jobs) if (!job.done && !job.waitedFor) n++;
    return n;
  };
  /** The jobs a chat can name: not a command its call is still waiting for. */
  const shown = (jobs: Map<string, Job> | undefined) =>
    [...(jobs?.values() ?? [])].filter((job) => !job.waitedFor);
  function prune(set: Set<Job>, max: number) {
    for (const job of set) {
      if (set.size <= max) break;
      if (job.done) {
        set.delete(job);
        job.owner.delete(job.id);
        job.removeEmptyChat();
        records.delete(job);
      }
    }
  }

  let closed = false,
    shutdownPromise: Promise<void> | undefined;
  const pending = new Set<Promise<ToolResult>>();
  const foregroundControllers = new Set<AbortController>();
  const foregroundPromises = new Set<Promise<ToolResult>>();
  const foregroundOwners = new Map<
    AbortController,
    { ownerChatId: string; promise: Promise<ToolResult> }
  >();
  const jobsFor = (chatId: string) => {
    let jobs = chats.get(chatId);
    if (!jobs) chats.set(chatId, (jobs = new Map<string, Job>()));
    return jobs;
  };
  const signalGroup = (job: Job, signal: NodeJS.Signals) => {
    if (!job.child || job.done || job.exited || !Number.isInteger(job.child.pid)) return;
    try {
      process.kill(-job.child.pid!, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return error;
    }
  };
  // SIGKILL goes to the guardian alone. A group SIGKILL that lands while the guardian is inside the fork
  // of the command misses the half-forked child but kills the guardian and the watchdog, so nothing is
  // left to kill it. The exit handler sweeps the group once the guardian has exited, whatever ended it:
  // the guardian cannot be mid-fork by then. A group id is not reused while any member is alive, so each
  // sweep that finds a member is safe and the sweep ends at ESRCH. The one unguarded moment is a sweep
  // that finds the group already empty: it would hit a stranger only if the id were reallocated within
  // microseconds.
  const killGuardian = (job: Job) => {
    if (!job.child || job.done || job.exited) return;
    try {
      job.child.kill("SIGKILL");
    } catch (error) {
      return error;
    }
  };
  const terminate = (job: Job, force: boolean): Promise<void> | undefined => {
    if (job.done || job.exited) return job.finished || job.started;
    if (!job.child) {
      job.cancelled = true;
      if (force || !job.requested) job.requested = force ? "killed" : "stopped";
      job.status = job.requested;
      return job.started;
    }
    if (job.requested === "killed" || (job.requested === "stopped" && !force)) {
      return job.termination || job.finished;
    }
    const previous = job.requested;
    job.requested = force ? "killed" : "stopped";
    const error = force ? killGuardian(job) : signalGroup(job, "SIGTERM");
    if (error) {
      job.requested = previous;
      return Promise.reject(error);
    }
    if (force) job.replaced = previous;
    if (force) {
      clearTimeout(job.timer);
      job.termination = job.finished;
    } else {
      const escalation = new Promise<void>((resolve, reject) => {
        job.timer = setTimeout(() => {
          const failure = killGuardian(job);
          if (failure) reject(failure);
          else resolve();
        }, 1000);
        job.timer.unref();
      });
      job.termination = Promise.race([job.finished, escalation.then(() => job.finished)]);
    }
    return job.termination;
  };
  async function start(
    args: { command: string },
    chatId: string,
    ownerChatId: string,
    signal?: AbortSignal,
    workspaceFolder?: string,
    /** A plain command: its output is kept apart from the start, and it is in no list yet. */
    capture?: ReturnType<typeof captureOutput>,
  ) {
    if (typeof args.command !== "string" || args.command.length > 64 * 1024)
      throw new Error("Invalid command");
    if (closed) throw new Error("Tool is shut down");
    if (signal?.aborted) throw new Error("Cancelled");
    const existing = chats.get(chatId);
    // Records hold every job that has not ended. A command that went on by itself may pass the limit; the next start is refused.
    if (
      !capture &&
      (running(records) >= limits.all || (existing && running(existing.values()) >= limits.chat))
    )
      throw new Error("Job limit reached");
    const jobs = existing || jobsFor(chatId);
    const job = {
      id: randomUUID(),
      ownerChatId,
      owner: jobs,
      removeEmptyChat: () => {
        if (!jobs.size && chats.get(chatId) === jobs) chats.delete(chatId);
      },
      status: "starting",
      command: args.command.slice(0, 48),
      fullCommand: args.command,
      startedAt: new Date().toISOString(),
      done: false,
      output: "",
      base: 0,
      end: 0,
      waiters: 0,
      ...(capture ? { capture, waitedFor: true } : {}),
    } as Job;
    job.started = new Promise<void>((resolve) => {
      job.resolveStarted = resolve;
    });
    jobs.set(job.id, job);
    records.add(job);
    prune(new Set(jobs.values()), MAX_CHAT_RECORDS);
    prune(records, MAX_RECORDS);
    const gate = () => {
      if (job.cancelled) throw new Error("Cancelled");
      if (closed) throw new Error("Tool is shut down");
      if (signal?.aborted) throw new Error("Cancelled");
    };
    try {
      const dir = await prepareBashWorkspace(workspaceRoot, chatId, signal, workspaceFolder);
      const approval = await approveShellCommand?.({
        command: args.command,
        cwd: dir,
        chatId,
        signal,
      });
      approval?.throwIfAborted();
      gate();
      // A plain command runs as it always did, with no guardian between: its signals and how it ended are its own. `watcher` takes over
      // the guardian's duty if it goes on.
      const direct = Boolean(capture);
      const child = direct
        ? spawn("/bin/bash", ["-c", args.command], {
            cwd: dir,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
          })
        : spawn("/bin/sh", ["-c", guardian, "jai-guardian", "/bin/bash", "-c", args.command], {
            cwd: dir,
            detached: true,
            stdio: ["pipe", "pipe", "pipe", "pipe"],
          });
      job.child = child;
      job.pid = child.pid;
      const decoders = [new StringDecoder("utf8"), new StringDecoder("utf8")];
      const append = (value: string) => {
        job.output += value;
        job.end += value.length;
        if (job.output.length > OUTPUT_LIMIT) {
          let cut = job.output.length - OUTPUT_LIMIT;
          if (/[\uDC00-\uDFFF]/.test(job.output[cut])) cut++;
          job.output = job.output.slice(cut);
          job.base += cut;
        }
      };
      child.stdout!.on("data", (chunk) => {
        job.capture?.stdout(chunk);
        append(decoders[0].write(chunk));
      });
      child.stderr!.on("data", (chunk) => {
        job.capture?.stderr(chunk);
        append(decoders[1].write(chunk));
      });
      job.finished = new Promise<void>((resolve) => {
        let failure: Error | undefined,
          pipeTimer: NodeJS.Timeout,
          status = "";
        child.stdio[3]?.on("data", (chunk) => {
          if (status.length < 16) status += chunk.toString("ascii").slice(0, 16 - status.length);
        });
        child.on("error", (error) => {
          failure = error;
        });
        child.on("exit", () => {
          job.exited = true;
          job.swept = sweepGroup(child.pid!);
          pipeTimer = setTimeout(() => {
            child.stdout!.destroy();
            child.stderr!.destroy();
          }, 100);
          pipeTimer.unref();
        });
        child.on("close", (code, sig) => {
          append(decoders[0].end());
          append(decoders[1].end());
          clearTimeout(job.timer);
          clearTimeout(pipeTimer);
          job.done = true;
          job.endedAt = new Date().toISOString();
          job.unwatch?.();
          const reported = /^([0-9]{1,3})\n$/.exec(status),
            natural = direct ? code !== null : !!reported && Number(reported[1]) <= 255;
          // A kill that lands after the command has already ended, but before the guardian's exit was handled, killed nothing.
          job.status =
            (natural && job.requested === "killed" ? job.replaced : job.requested) ||
            (failure ? "failed" : "exited");
          if (natural && reported) job.exitCode = Number(reported[1]);
          else {
            job.exitCode = code;
            job.signal = sig;
          }
          if (failure) append(`\n${failure.message}`);
          if (!job.waitedFor) {
            changed(chatId);
            reportEnd(job, chatId);
          }
          // A stop or kill is not over until the sweep of the group has ended.
          child.stdin?.destroy();
          void Promise.resolve(job.swept).then(resolve);
        });
      });
      if (approval) {
        const revoke = () => {
          void Promise.resolve(terminate(job, true)).catch(() =>
            console.error("Shell approval revoked, but a job could not be stopped."),
          );
        };
        approval.addEventListener("abort", revoke, { once: true });
        void job.finished?.finally(() => approval.removeEventListener("abort", revoke));
        if (approval.aborted) revoke();
      }
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      approval?.throwIfAborted();
      gate();
      job.status = "running";
      if (!job.waitedFor) changed(chatId);
      return job;
    } catch (error) {
      if (job.child) {
        await terminate(job, true);
        await job.finished;
      } else job.done = true;
      if (!job.cancelled) {
        jobs.delete(job.id);
        job.removeEmptyChat();
        records.delete(job);
      }
      throw error;
    } finally {
      job.resolveStarted();
    }
  }
  /** Ends a plain command for a stop nobody waits for. One that cannot be signalled is killed, so it is never left running. */
  const end = (job: Job, force: boolean) =>
    void Promise.resolve(terminate(job, force))
      .catch(() => terminate(job, true))
      .catch(() => (job.child?.pid ? sweepGroup(job.child.pid) : undefined))
      .catch(() => {});
  /** Takes a plain command that ended out of the records: nothing can name it. */
  const forget = (job: Job) => {
    job.owner.delete(job.id);
    job.removeEmptyChat();
    records.delete(job);
  };
  /**
   * Runs a plain command and waits for it for `foregroundMs`. One that ends by then gives the result it always gave, and leaves nothing.
   * One that does not is a job from then on: the result says so, with what it printed so far.
   */
  async function runAndKeep(
    command: string,
    chatId: string,
    ownerChatId: string,
    {
      signal,
      turnSignal = signal,
      workspaceFolder,
      spillRoot,
      resultChars,
    }: Partial<ToolCallContext>,
  ): Promise<ToolResult> {
    const capture = captureOutput();
    const spills = spillRootFor(workspaceRoot, spillRoot);
    let job: Job;
    try {
      job = await start({ command }, chatId, ownerChatId, signal, workspaceFolder, capture);
    } catch (error) {
      if (signal?.aborted || closed) return { content: "\n[Cancelled]", isError: true };
      throw error;
    }
    // Both ways a turn is stopped, and JAI's quitting, end the command at once, as they end one that is only waited for.
    const cancel = () => end(job, true);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      job.finished,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, foregroundMs);
      }),
    ]);
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    // `done` is set when the command's output has closed, in the same step that could set the timer off, so it is one or the other.
    if (job.done || job.exited || job.requested) {
      await job.finished;
      forget(job);
      const cancelled = Boolean(job.requested);
      const failed = cancelled || job.exitCode !== 0 || job.status === "failed";
      return capture.result({
        ending: cancelled ? "[Cancelled]" : `[exit ${job.exitCode ?? job.signal}]`,
        failed,
        spillRoot: spills,
        chatId,
        limit: resultChars,
      });
    }
    job.waitedFor = false;
    const onStop = () => end(job, false);
    turnSignal?.addEventListener("abort", onStop, { once: true });
    const watch = watchOver(job.pid!);
    job.unwatch = () => {
      turnSignal?.removeEventListener("abort", onStop);
      watch?.kill("SIGKILL");
    };
    if (turnSignal?.aborted) onStop();
    // Its whole output is in a file once it has ended, which a tail's last 65,536 characters may not be.
    job.finished = job.finished!.then(async () => {
      delete job.capture;
      if (job.end <= OUTPUT_LIMIT / 4) return;
      const whole = await capture.file({ spillRoot: spills, chatId });
      if (whole) job.outputFile = whole.path;
    });
    changed(chatId);
    const said = job.output.slice(-KEPT_OUTPUT_CHARS);
    return {
      content: `${job.output.length > said.length || job.base ? "[earlier output is not shown]\n" : ""}${said}\n${keptNote(job.id, Math.round(foregroundMs / 1000))}`,
    };
  }
  /** Waits for a job to end, for at most `waitMs`, and gives what status and tail give. */
  async function waitFor(job: Job, ownerChatId: string, signal?: AbortSignal) {
    let timer: NodeJS.Timeout | undefined, abort: (() => void) | undefined;
    const mine = job.ownerChatId === ownerChatId;
    if (mine) job.waiters++;
    try {
      await Promise.race([
        job.finished,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
          abort = resolve;
          signal?.addEventListener("abort", resolve as () => void, { once: true });
        }),
      ]);
    } finally {
      if (mine) job.waiters--;
      clearTimeout(timer);
      if (abort) signal?.removeEventListener("abort", abort);
    }
    if (signal?.aborted) throw new Error("Cancelled");
  }
  return {
    id: "mac-managed-bash",
    version: keepRunning ? "2" : "1",
    supportsJobs: true,
    keepsRunning: keepRunning,
    wakeOnEnd,
    async execute(
      args: ManagedBashArgs,
      {
        chatId,
        ownerChatId = chatId,
        signal,
        turnSignal,
        workspaceFolder,
        spillRoot,
        resultChars,
      }: Partial<ToolCallContext> = {},
    ) {
      if (!args || typeof args !== "object") throw new Error("Invalid arguments");
      if (closed) throw new Error("Tool is shut down");
      if (!args.action && keepRunning) {
        validateChat(chatId);
        validateChat(ownerChatId);
        const promise = runAndKeep(args.command, chatId, ownerChatId, {
          ...(signal ? { signal } : {}),
          ...(turnSignal ? { turnSignal } : {}),
          ...(workspaceFolder ? { workspaceFolder } : {}),
          ...(spillRoot ? { spillRoot } : {}),
          ...(resultChars ? { resultChars } : {}),
        });
        pending.add(promise);
        try {
          return await promise;
        } finally {
          pending.delete(promise);
        }
      }
      if (!args.action) {
        const controller = new AbortController();
        const abort = () => controller.abort();
        foregroundControllers.add(controller);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        const promise = foreground.execute(args, {
          chatId,
          signal: controller.signal,
          workspaceFolder,
          spillRoot,
          resultChars,
        });
        foregroundPromises.add(promise);
        if (ownerChatId) foregroundOwners.set(controller, { ownerChatId, promise });
        try {
          return await promise;
        } finally {
          foregroundPromises.delete(promise);
          foregroundControllers.delete(controller);
          foregroundOwners.delete(controller);
          signal?.removeEventListener("abort", abort);
        }
      }
      validateChat(chatId);
      validateChat(ownerChatId);
      if (signal?.aborted) throw new Error("Cancelled");
      if (args.action === "start") {
        const promise = start(args, chatId, ownerChatId, signal, workspaceFolder).then((job) =>
          result(metadata(job)),
        );
        pending.add(promise);
        try {
          return await promise;
        } finally {
          pending.delete(promise);
        }
      }
      const jobs = shown(chats.get(chatId));
      if (args.action === "list") {
        seenBy(ownerChatId, jobs);
        return result({
          jobs: jobs.map((job) => ({ ...metadata(job), command: job.command })),
        });
      }
      const job = jobs.find((j) => j.id === args.jobId);
      if (!job) throw new Error("Unknown job");
      if (args.action === "status") {
        seenBy(ownerChatId, [job]);
        return result(metadata(job));
      }
      if (args.action === "wait") await waitFor(job, ownerChatId, signal);
      if (args.action === "tail" || args.action === "wait") {
        const cursor =
          (args.action === "tail" ? args.cursor : undefined) ?? Math.max(job.base, job.end - 2000);
        if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > job.end)
          throw new Error("Invalid cursor");
        let from = Math.max(cursor, job.base);
        if (from < job.end && /[\uDC00-\uDFFF]/.test(job.output[from - job.base])) from++;
        let to = Math.min(job.end, from + 2000);
        if (to < job.end && /[\uDC00-\uDFFF]/.test(job.output[to - job.base])) to--;
        seenBy(ownerChatId, [job]);
        return result({
          ...metadata(job),
          output: job.output.slice(from - job.base, to - job.base),
          nextCursor: to,
          truncated:
            cursor < job.base ||
            ((args.action === "wait" || args.cursor === undefined) && cursor > 0),
        });
      }
      if (args.action === "stop" || args.action === "kill") {
        await terminate(job, args.action === "kill");
        seenBy(ownerChatId, [job]);
        return result(metadata(job));
      }
      throw new Error("Invalid action");
    },
    // The app's side of jobs. Each call names the chat, and only that chat's jobs can be found under it.
    listJobs(chatId: string): JobInfo[] {
      return shown(chats.get(chatId))
        .filter((job) => job.child)
        .map(jobInfo);
    },
    jobOutput(chatId: string, jobId: string): JobOutput | null {
      const job = chats.get(chatId)?.get(jobId);
      if (!job || job.waitedFor) return null;
      const text = readable(job.output);
      let from = Math.max(0, text.length - VIEW_LIMIT);
      if (/[\uDC00-\uDFFF]/.test(text[from] ?? "")) from++;
      return { output: text.slice(from), truncated: from > 0 || job.base > 0 };
    },
    /** The user's Stop: as the model's `stop`, which kills after a second if the command goes on. */
    async stopJob(chatId: string, jobId: string) {
      const job = chats.get(chatId)?.get(jobId);
      if (!job || job.done) return false;
      const ended = terminate(job, false);
      changed(chatId);
      await ended;
      return true;
    },
    /** Takes an ended job out of the app's list. */
    archiveJob(chatId: string, jobId: string) {
      const job = chats.get(chatId)?.get(jobId);
      if (!job?.done) return false;
      job.archived = true;
      changed(chatId);
      return true;
    },
    onJobs(listener: (chatId: string) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Calls `listener` for each job that ends by itself, when `wakeOnEnd` is on. */
    onJobEnded(listener: (end: JobEnd) => void) {
      endListeners.add(listener);
      return () => void endListeners.delete(listener);
    },
    /** Whether the owner of a chat's job was shown that it ended; false for a job no longer kept. */
    jobEndSeen(chatId: string, jobId: string) {
      return [...records].some(
        (job) => job.id === jobId && job.owner === chats.get(chatId) && job.endSeen === true,
      );
    },
    async stopChats(ids: readonly string[]) {
      const jobs = ids.flatMap((id) => [...(chats.get(id)?.values() ?? [])]);
      await Promise.all(jobs.map((job) => terminate(job, false)));
      for (const job of jobs) records.delete(job);
      for (const id of ids) chats.delete(id);
      for (const id of ids) changed(id);
    },
    async stopOwners(ids: readonly string[]) {
      const owners = new Set(ids);
      const jobs = [...records].filter((job) => owners.has(job.ownerChatId));
      const foreground = [...foregroundOwners].filter(([, work]) => owners.has(work.ownerChatId));
      for (const [controller] of foreground) controller.abort();
      await Promise.all([
        ...jobs.map((job) => terminate(job, false)),
        ...foreground.map(([, work]) => work.promise.catch(() => {})),
      ]);
    },
    shutdown() {
      if (shutdownPromise) return shutdownPromise;
      closed = true;
      for (const controller of foregroundControllers) controller.abort();
      const waits: (Promise<void> | undefined)[] = [];
      for (const jobs of chats.values())
        for (const job of jobs.values())
          if (job.child && !job.done) waits.push(terminate(job, false));
      const activeCalls = Promise.allSettled([...pending, ...foregroundPromises]);
      shutdownPromise = Promise.allSettled([activeCalls, ...waits]).then((results) => {
        listeners.clear();
        endListeners.clear();
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      });
      return shutdownPromise;
    },
  };
}

/** Native installed-plugin host entry; the legacy preview entry remains an alias. */
export function createNativeShellRunner(
  options: Parameters<typeof createManagedBashTool>[0] & {
    approveShellCommand: ApproveShellCommand;
  },
) {
  if (!options.approveShellCommand)
    throw new Error("Installed Bash requires a host approval service");
  return createManagedBashTool(options);
}
