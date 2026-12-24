import { utilityProcess } from "electron";
import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { readLines } from "@jai/plugin-host/developer-log";
import {
  pluginEnvironment,
  type LaunchedPlugin,
  type PluginLauncher,
} from "@jai/plugin-host/node-launcher";
import type { Transport } from "@jai/plugin-host/rpc";

/** Runs each active plugin in the ordinary signed Electron Helper. No library-validation exception. */
export function utilityPluginLauncher(bootstrap: string, terminateMs = 2000): PluginLauncher {
  if (
    !isAbsolute(bootstrap) ||
    !Number.isSafeInteger(terminateMs) ||
    terminateMs < 1 ||
    terminateMs > 20_000
  )
    throw new Error("Invalid plugin utility launcher");
  return {
    launch(plugin): LaunchedPlugin {
      if (!isAbsolute(plugin.entry) || !isAbsolute(plugin.cwd))
        throw new Error("Plugin paths must be absolute");
      const { output } = plugin;
      const child = utilityProcess.fork(
        bootstrap,
        [JSON.stringify({ entry: plugin.entry, identity: plugin.identity })],
        {
          cwd: plugin.cwd,
          env: pluginEnvironment(plugin.environment),
          execArgv: [],
          stdio: output ? ["ignore", "pipe", "pipe"] : "ignore",
          serviceName: `JAI Plugin ${plugin.serviceName ?? plugin.identity.generation}`,
          allowLoadingUnsignedLibraries: false,
        },
      );
      if (output) {
        readLines(child.stdout as Readable | null, output);
        readLines(child.stderr as Readable | null, output);
      }
      let ended = false;
      let resolveExit!: () => void;
      const exited = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      let stopping: Promise<void> | undefined;
      const listeners = new Set<() => void>();
      child.once("exit", () => {
        ended = true;
        resolveExit();
        // Notify the listeners registered at exit, even if a callback unsubscribes.
        for (const listener of Array.from(listeners)) listener();
      });
      const stop = () => {
        stopping ??= (async () => {
          if (ended) return;
          child.kill();
          const timer = setTimeout(() => {
            // Never signal the utility process's entire inherited group: it may contain the app.
            const pid = child.pid;
            if (!ended && pid) {
              try {
                process.kill(pid, "SIGKILL");
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
              }
            }
          }, terminateMs);
          try {
            await exited;
          } finally {
            clearTimeout(timer);
          }
        })();
        return stopping;
      };
      const transport: Transport = {
        send(frame) {
          if (ended) throw new Error("Plugin process exited");
          child.postMessage(frame);
        },
        onMessage(listener) {
          child.on("message", listener);
          return () => child.removeListener("message", listener);
        },
        onClose(listener) {
          if (ended) queueMicrotask(listener);
          else listeners.add(listener);
          return () => listeners.delete(listener);
        },
        close() {
          void stop().catch(() => {});
        },
      };
      return { transport, stop, exited };
    },
  };
}
