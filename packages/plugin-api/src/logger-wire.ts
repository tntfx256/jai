import { isLogPreset } from "./logger.ts";
import { exact, id, number, optional, record, text, texts } from "./context-wire.ts";
export const logCaps = (v: unknown) =>
  exact(v, ["keepDays", "fileMB", "totalMB"]) &&
  isLogPreset("keepDays", v.keepDays) &&
  isLogPreset("fileMB", v.fileMB) &&
  isLogPreset("totalMB", v.totalMB);
export const logOpen = (v: unknown) =>
  exact(v, ["turn", "caps"]) &&
  exact(v.turn, ["chatId", "title", "replyId"]) &&
  id(v.turn.chatId) &&
  text(v.turn.title) &&
  id(v.turn.replyId) &&
  logCaps(v.caps);
export const logSession = (v: unknown) =>
  exact(v, ["chatId", "replyId"]) && id(v.chatId) && id(v.replyId);
export const logWrite = (v: unknown) =>
  exact(v, ["chatId", "replyId", "kind", "fields"]) &&
  id(v.chatId) &&
  id(v.replyId) &&
  text(v.kind) &&
  v.kind.length <= 80 &&
  record(v.fields);
export const logPaths = (v: unknown) =>
  texts(v) &&
  v.every((path) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/\d{4}-\d{2}-\d{2}\.jsonl$/.test(path));
export const logChat = (v: unknown) => exact(v, ["chatId"]) && id(v.chatId);
export const logSweep = (v: unknown) =>
  record(v) &&
  logCaps(v.caps) &&
  optional(v.now, (val) => number(val) && Math.abs(val) < 8.64e15) &&
  Object.keys(v).every((k) => k === "caps" || k === "now");
export const logUsage = (v: unknown) =>
  exact(v, ["bytes", "days"]) && number(v.bytes) && v.bytes >= 0 && number(v.days) && v.days >= 0;
const count = (v: unknown) => number(v) && v >= 0;
/** What `logger.overCaps` finds. */
export const logPrune = (v: unknown) =>
  exact(v, ["files", "bytes", "days"]) && count(v.files) && count(v.bytes) && count(v.days);
/** What `logger.prune` removed. The days are not asked for. */
export const logPruned = (v: unknown) =>
  record(v) &&
  count(v.files) &&
  count(v.bytes) &&
  optional(v.days, count) &&
  Object.keys(v).every((k) => ["files", "bytes", "days"].includes(k));
