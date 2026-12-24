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
/** One log of the plugin's. The engine can open the same one twice at once: a reply's reflection starts before the reply's log closes. */
interface Session {
  users: number;
  ready: Promise<unknown>;
  /** Set by the last close. */
  ending?: Promise<void>;
  paths: string[];
  tail: Promise<unknown>;
  pending: number;
  unhealthy: boolean;
}
/** The host chooses chat/turn authority before opening a session; file paths never cross as input. */
export function loggerProxy(options: {
  supervisor: PluginSupervisor;
  binding: InstalledBinding;
  hostAuthority: Authority;
  authorityFor(chatId: string, replyId?: string): Authority;
}): Logger {
  const { supervisor, binding, hostAuthority, authorityFor } = options;
  const root = join(binding.cwd, "logs");
  const sessions = new Map<string, Session>();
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
      const session = { chatId: turn.chatId, replyId: turn.replyId };
      const key = JSON.stringify([turn.chatId, turn.replyId]);
      // The plugin sees one open and one close at a time for each log.
      while (sessions.get(key)?.ending) await sessions.get(key)!.ending;
      const lease = supervisor.acquire(binding.id, binding);
      let shared = sessions.get(key)!;
      if (shared) shared.users++;
      else {
        shared = {
          users: 1,
          ready: lease.call(
            "logger.open",
            toWire({ turn: { ...turn, title: redact(turn.title) }, caps: env.caps }),
            authority,
          ),
          paths: [],
          tail: Promise.resolve(),
          pending: 0,
          unhealthy: false,
        };
        sessions.set(key, shared);
      }
      try {
        await shared.ready;
      } catch (error) {
        if (sessions.get(key) === shared) sessions.delete(key);
        lease.release();
        throw error;
      }
      const { paths } = shared;
      let closed = false;
      let closing: Promise<void> | undefined;
      const update = (value: Value) => {
        if (!logPaths(value) || !Array.isArray(value)) return;
        for (const path of value as string[])
          if (path.startsWith(turn.chatId + "/")) {
            const absolute = join(root, path);
            if (!paths.includes(absolute)) paths.push(absolute);
          }
      };
      const serial = (work: () => Promise<unknown>) => {
        const next = shared.tail.catch(() => {}).then(work);
        shared.tail = next;
        return next;
      };
      return {
        paths,
        write(kind, fields = {}) {
          // Logging must not block token delivery, and a failed/slow plugin cannot create an unbounded queue.
          if (closed || shared.unhealthy || shared.pending >= 64) return;
          let payload: Value;
          try {
            payload = toWire({ ...session, kind, fields: redact(fields) });
          } catch {
            return;
          }
          shared.pending++;
          return serial(async () => {
            try {
              if (!shared.unhealthy) update(await lease.call("logger.write", payload, authority));
            } catch {
              shared.unhealthy = true;
            } finally {
              shared.pending--;
            }
          }).then(
            () => {},
            () => {},
          );
        },
        close() {
          if (closing) return closing;
          closed = true;
          const last = --shared.users === 0;
          closing = serial(async () => {
            try {
              if (!last) return;
              const result = await lease.call("logger.close", session, authority);
              update(result);
              if (
                logPaths(result) &&
                Array.isArray(result) &&
                (result as string[]).every((path) => path.startsWith(turn.chatId + "/"))
              )
                supervisor.recordUse(binding, authority, "logger.close", result);
            } finally {
              if (last) sessions.delete(key);
              lease.release();
            }
          }).then(
            () => {},
            () => {},
          );
          if (last) shared.ending = closing;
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
