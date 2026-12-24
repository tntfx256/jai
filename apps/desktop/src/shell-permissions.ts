import type { ApproveShellCommand } from "@jai/plugin-api/tools";

export type ShellPrompt = {
  kind: "enable" | "command";
  command?: string;
  cwd?: string;
  signal: AbortSignal;
};

/** Session-only consent. Each dispatch gets its own confirmation and the current revocation signal. */
export function createShellPermissions(
  prompt: (request: ShellPrompt) => Promise<boolean>,
  /** Bash access was given or taken back. */
  changed?: () => void,
) {
  let enabled = false;
  let generation = new AbortController();
  let queue: Promise<unknown> = Promise.resolve();
  const approve: ApproveShellCommand = ({ command, cwd, signal }) => {
    const current = generation;
    const active = signal ? AbortSignal.any([current.signal, signal]) : current.signal;
    // Never ask the user to approve a truncated command or an ambiguous display.
    const task = queue.then(async () => {
      active.throwIfAborted();
      if (
        !command ||
        command.length > 4096 ||
        // eslint-disable-next-line no-control-regex -- Reject ambiguous command displays.
        /[\u0000\u001b\u202a-\u202e\u2066-\u2069]/u.test(command)
      )
        throw new Error("This command cannot be displayed safely for approval.");
      if (!enabled) {
        if (!(await prompt({ kind: "enable", signal: active })))
          throw new Error("Bash tool access is disabled.");
        active.throwIfAborted();
        enabled = true;
        changed?.();
      }
      if (!(await prompt({ kind: "command", command, cwd, signal: active })))
        throw new Error("Command denied.");
      active.throwIfAborted();
      return current.signal;
    });
    queue = task.catch(() => {});
    return task;
  };
  return {
    approve,
    /** Whether there is access to take back. */
    get enabled() {
      return enabled;
    },
    revoke() {
      enabled = false;
      generation.abort();
      generation = new AbortController();
      changed?.();
    },
  };
}
