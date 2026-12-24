import { join, relative } from "node:path";
import { definePlugin } from "../../../packages/plugin-api/src/runtime.ts";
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
} from "../../../packages/plugin-api/src/logger-wire.ts";
import { text, toWire, type WireRecord } from "../../../packages/plugin-api/src/context-wire.ts";
import type { LogCaps, TurnInfo, TurnLog } from "../../../packages/plugin-api/src/logger.ts";
import { loggers } from "../../../packages/plugins/logger/src/logging.ts";
const root = join(process.cwd(), "logs");
const logger = loggers["file@1"];
const sessions = new Map<string, TurnLog>();
const key = (chatId: string, replyId: string) => `${chatId}:${replyId}`;
const paths = (log: TurnLog) => log.paths.map((path) => relative(root, path));
const find = (v: WireRecord) => sessions.get(key(String(v.chatId), String(v.replyId)));
export const activate = definePlugin({
  version: 1,
  hostMethods: [],
  methods: {
    "logger.open": {
      args: logOpen,
      result: (v) => v === true,
      async run(input) {
        const { turn, caps } = input as unknown as { turn: TurnInfo; caps: LogCaps };
        const session = key(turn.chatId, turn.replyId);
        if (sessions.has(session)) throw new Error("Logger turn already exists");
        if (sessions.size >= 128) throw new Error("Logger turn capacity reached");
        const log = await logger.open(turn, { root, caps });
        if (!log) throw new Error("Logger unavailable");
        sessions.set(session, log);
        return true;
      },
    },
    "logger.write": {
      args: logWrite,
      result: logPaths,
      async run(input) {
        const v = input as WireRecord;
        const log = find(v);
        if (!log) throw new Error("Unknown logger turn");
        await log.write(String(v.kind), v.fields as WireRecord);
        return paths(log);
      },
    },
    "logger.close": {
      args: logSession,
      result: logPaths,
      async run(input) {
        const v = input as WireRecord;
        const log = find(v);
        if (!log) return [];
        sessions.delete(key(String(v.chatId), String(v.replyId)));
        await log.close();
        return paths(log);
      },
    },
    "logger.usage": {
      args: (v) => v === null,
      result: logUsage,
      async run() {
        return toWire(await logger.usage!(root));
      },
    },
    "logger.overCaps": {
      args: logSweep,
      result: logPrune,
      async run(input) {
        const v = input as WireRecord;
        return toWire(
          await logger.overCaps!(
            root,
            v.caps as unknown as LogCaps,
            typeof v.now === "number" ? new Date(v.now) : undefined,
          ),
        );
      },
    },
    "logger.prune": {
      args: logSweep,
      result: logPruned,
      async run(input) {
        const v = input as WireRecord;
        return toWire(
          await logger.prune!(
            root,
            v.caps as unknown as LogCaps,
            typeof v.now === "number" ? new Date(v.now) : undefined,
          ),
        );
      },
    },
    "logger.chatFolder": {
      args: logChat,
      result: (v) => v === null || text(v),
      async run(input) {
        const chatId = String((input as WireRecord).chatId);
        const folder = await logger.chatFolder!(root, chatId);
        return folder ? relative(root, folder) : null;
      },
    },
    "logger.removeChat": {
      args: logChat,
      result: (v) => v === null,
      async run(input) {
        const chatId = String((input as WireRecord).chatId);
        for (const [session, log] of sessions)
          if (session.startsWith(chatId + ":")) {
            sessions.delete(session);
            await log.close();
          }
        await logger.removeChat!(root, chatId);
        return null;
      },
    },
    "logger.writeError": {
      args: (v) => v === null,
      result: (v) => v === null || text(v),
      async run() {
        return (await logger.writeError!(root)) ? "Plugin logs unavailable" : null;
      },
    },
  },
});
