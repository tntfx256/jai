import { fork, type ChildProcess } from "node:child_process";
import { isAbsolute, delimiter } from "node:path";
import { type PluginOutput, readLines } from "./developer-log.ts";
import type { Identity } from "./wire.ts";
import type { Frame } from "./wire.ts";
import type { Transport } from "./rpc.ts";

const ENVIRONMENT = ["PATH", "HOME", "TMPDIR", "LANG", "USER"] as const;
type Environment = Partial<Record<(typeof ENVIRONMENT)[number], string>>;
export interface LaunchPlugin {
  entry: string;
  cwd: string;
  identity: Identity;
  serviceName?: string;
  /** Values chosen by the host. No inherited environment or plugin-supplied variables. */
  environment: Environment;
  /** Receives what the process prints. Without it, everything the process prints is thrown away. */
  output?: PluginOutput;
}
export interface LaunchedPlugin {
  transport: Transport;
  exited: Promise<void>;
  stop(): Promise<void>;
}
export interface PluginLauncher {
  launch(plugin: LaunchPlugin): LaunchedPlugin;
}
export function pluginEnvironment(input: Environment): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of ENVIRONMENT) {
    const value = input[name];
    if (value === undefined) continue;
    // eslint-disable-next-line no-control-regex -- Reject control characters in host environment values.
    if (!value || value.length > 16384 || /[\u0000-\u001f\u007f]/.test(value))
      throw new Error("Invalid plugin environment");
    if ((name === "HOME" || name === "TMPDIR") && !isAbsolute(value))
      throw new Error("Plugin directories must use absolute paths");
    if (name === "PATH" && !value.split(delimiter).every((part) => isAbsolute(part)))
      throw new Error("Plugin PATH must use absolute directories");
    environment[name] = value;
  }
  return environment;
}

/** Node launcher for independent and test hosts. Desktop has its own utility-process adapter. */
export function nodeLauncher(bootstrap: string, terminateMs = 2000): PluginLauncher {
  if (
    !isAbsolute(bootstrap) ||
    !Number.isSafeInteger(terminateMs) ||
    terminateMs < 1 ||
    terminateMs > 20_000
  )
    throw new Error("Invalid plugin launcher options");
  return {
    launch(plugin) {
      if (!isAbsolute(plugin.entry) || !isAbsolute(plugin.cwd))
        throw new Error("Plugin entry and working directory must be absolute");
      const { output } = plugin;
      const printed = output ? "pipe" : "ignore";
      const child = fork(
        bootstrap,
        [JSON.stringify({ entry: plugin.entry, identity: plugin.identity })],
        {
          cwd: plugin.cwd,
          env: pluginEnvironment(plugin.environment),
          execArgv: [],
          serialization: "json",
          stdio: ["ignore", printed, printed, "ipc"],
          detached: process.platform !== "win32",
        },
      );
      if (output) {
        readLines(child.stdout, output);
        readLines(child.stderr, output);
      }
      return superviseChild(child, terminateMs);
    },
  };
}
function superviseChild(child: ChildProcess, terminateMs: number): LaunchedPlugin {
  let ended = false;
  let cleanupError: unknown;
  let shutdown: Promise<void> | undefined;
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  const closeListeners = new Set<() => void>();
  const signal = (kind: NodeJS.Signals) => {
    try {
      if (child.pid && process.platform !== "win32") process.kill(-child.pid, kind);
      else if (!ended) child.kill(kind);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return;
      // macOS can report EPERM for an exiting group leader before its exit event.
      // Signal the known child, then retry group cleanup once the leader has been reaped.
      if (code === "EPERM" && !ended && !child.connected) {
        child.kill(kind);
        return;
      }
      throw error;
    }
  };
  const finish = () => {
    if (ended) return;
    ended = true;
    // A plugin process exiting does not leave its POSIX child process group alive.
    try {
      if (child.pid && process.platform !== "win32") signal("SIGKILL");
    } catch (error) {
      cleanupError = error;
    }
    resolveExit();
    for (const listener of Array.from(closeListeners)) listener();
  };
  child.once("exit", finish);
  child.once("error", finish);
  const stop = () => {
    shutdown ??= (async () => {
      if (ended) {
        if (cleanupError) throw cleanupError;
        return;
      }
      signal("SIGTERM");
      const force = setTimeout(() => {
        try {
          signal("SIGKILL");
        } catch (error) {
          cleanupError = error;
        }
      }, terminateMs);
      try {
        await exited;
        if (cleanupError) throw cleanupError;
      } finally {
        clearTimeout(force);
      }
    })();
    return shutdown;
  };
  const transport: Transport = {
    send(frame: Frame) {
      return new Promise<void>((resolve, reject) => {
        if (!child.connected) {
          reject(new Error("Plugin process disconnected"));
          return;
        }
        child.send(frame, (error) => (error ? reject(error) : resolve()));
      });
    },
    onMessage(listener) {
      child.on("message", listener);
      return () => child.removeListener("message", listener);
    },
    onClose(listener) {
      if (ended) queueMicrotask(listener);
      else closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close() {
      void stop().catch(() => {});
    },
  };
  child.once("disconnect", () => {
    void stop().catch(() => {});
  });
  return { transport, exited, stop };
}
