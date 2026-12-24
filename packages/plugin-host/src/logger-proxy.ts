import { join } from "node:path";
import {
  redact,
  type Logger,
  type LogCaps,
  type LogUsage,
  type LogsOverCaps,
  type PruneLogsResult,
  type TurnLog,
} from "@jai/plugin-api/logger";
import { toWire, text, id } from "@jai/plugin-api/context-wire";
import {
  logOpen,
  logSession,
  logWrite,
  logPaths,
  logChat,
  logSweep,
  logUsage,
  logPrune,
  logPruned,
} from "@jai/plugin-api/logger-wire";
import type { Method } from "./rpc.ts";
import type { Authority, InstalledBinding, PluginSupervisor } from "./supervisor.ts";
import { PluginRpcError, type Value } from "./wire.ts";
export const loggerMethods = new Map<string, Method>([
  ["logger.open", { args: logOpen, result: (v) => v === true, mutates: true, timeoutMs: 5000 }],
  ["logger.write", { args: logWrite, result: logPaths, mutates: true, timeoutMs: 5000 }],
  ["logger.close", { args: logSession, result: logPaths, mutates: true, timeoutMs: 5000 }],
  ["logger.usage", { args: (v) => v === null, result: logUsage }],
  ["logger.overCaps", { args: logSweep, result: logPrune }],
  ["logger.prune", { args: logSweep, result: logPruned, mutates: true, timeoutMs: 5000 }],
  ["logger.chatFolder", { args: logChat, result: (v) => v === null || id(v) }],
  [
    "logger.removeChat",
    { args: logChat, result: (v) => v === null, mutates: true, timeoutMs: 5000 },
  ],
  ["logger.writeError", { args: (v) => v === null, result: (v) => v === null || text(v) }],
]);
/** The host chooses chat/turn authority before opening a session; file paths never cross as input. */
export function loggerProxy(options: {
  supervisor: PluginSupervisor;
  binding: InstalledBinding;
  hostAuthority: Authority;
  authorityFor(chatId: string, replyId?: string): Authority;
}): Logger {
  const { supervisor, binding, hostAuthority, authorityFor } = options;
  const root = join(binding.cwd, "logs");
  const call = async (method: string, args: Value, authority = hostAuthority) => {
    const lease = supervisor.acquire(binding.id, binding);
    try {
      return await lease.call(method, args, authority);
    } finally {
      lease.release();
    }
  };
  const sweep = (caps: LogCaps, now?: Date) =>
    toWire({ caps, ...(now ? { now: now.getTime() } : {}) });
  return {
    id: "file",
    version: 1,
    async open(turn, env): Promise<TurnLog | null> {
      if (!env.root) return null;
      const authority = authorityFor(turn.chatId, turn.replyId);
      if (authority.chatId !== turn.chatId) throw new PluginRpcError("PERMISSION_DENIED");
      const lease = supervisor.acquire(binding.id, binding);
      const session = { chatId: turn.chatId, replyId: turn.replyId };
      try {
        await lease.call(
          "logger.open",
          toWire({ turn: { ...turn, title: redact(turn.title) }, caps: env.caps }),
          authority,
        );
      } catch (error) {
        lease.release();
        throw error;
      }
      const paths: string[] = [];
      let tail: Promise<unknown> = Promise.resolve();
      let closed = false;
      let closing: Promise<void> | undefined;
      let pending = 0;
      let unhealthy = false;
      const update = (value: Value) => {
        if (!logPaths(value) || !Array.isArray(value)) return;
        for (const path of value as string[])
          if (path.startsWith(turn.chatId + "/")) {
            const absolute = join(root, path);
            if (!paths.includes(absolute)) paths.push(absolute);
          }
      };
      const serial = (work: () => Promise<unknown>) => {
        const next = tail.catch(() => {}).then(work);
        tail = next;
        return next;
      };
      return {
        paths,
        write(kind, fields = {}) {
          // Logging must not block token delivery, and a failed/slow plugin cannot create an unbounded queue.
          if (closed || unhealthy || pending >= 64) return;
          let payload: Value;
          try {
            payload = toWire({ ...session, kind, fields: redact(fields) });
          } catch {
            return;
          }
          pending++;
          return serial(async () => {
            try {
              if (!unhealthy) update(await lease.call("logger.write", payload, authority));
            } catch {
              unhealthy = true;
            } finally {
              pending--;
            }
          }).then(
            () => {},
            () => {},
          );
        },
        close() {
          if (closing) return closing;
          closed = true;
          closing = serial(async () => {
            try {
              const result = await lease.call("logger.close", session, authority);
              update(result);
              if (
                logPaths(result) &&
                Array.isArray(result) &&
                (result as string[]).every((path) => path.startsWith(turn.chatId + "/"))
              )
                supervisor.recordUse(binding, authority, "logger.close", result);
            } finally {
              lease.release();
            }
          }).then(
            () => {},
            () => {},
          );
          return closing;
        },
      };
    },
    async usage() {
      return (await call("logger.usage", null)) as unknown as LogUsage;
    },
    async overCaps(_root, caps, now) {
      return (await call("logger.overCaps", sweep(caps, now))) as unknown as LogsOverCaps;
    },
    async prune(_root, caps, now) {
      return (await call("logger.prune", sweep(caps, now))) as unknown as PruneLogsResult;
    },
    async chatFolder(_root, chatId) {
      const authority = authorityFor(chatId);
      if (authority.chatId !== chatId) throw new PluginRpcError("PERMISSION_DENIED");
      const result = await call("logger.chatFolder", { chatId }, authority);
      return result === chatId ? join(root, chatId) : null;
    },
    async removeChat(_root, chatId) {
      const authority = authorityFor(chatId);
      if (authority.chatId !== chatId) throw new PluginRpcError("PERMISSION_DENIED");
      await call("logger.removeChat", { chatId }, authority);
    },
    async writeError() {
      const result = await call("logger.writeError", null);
      return result === null ? null : "Plugin logs unavailable";
    },
  };
}
