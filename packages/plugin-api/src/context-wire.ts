import type { ContextRoute } from "./context.ts";
import type { ChatMessage } from "./contracts.ts";

import { record, text, number, id, texts, exact, optional } from "./wire-dto.ts";
import type { WireRecord } from "./wire-dto.ts";
export { record, text, number, id, texts, ids, exact, optional, toWire } from "./wire-dto.ts";
export type { WireRecord } from "./wire-dto.ts";

export const contextTags = ["jai@1", "claude-code@1", "codex@1"] as const;
export type ContextWireTag = (typeof contextTags)[number];
export const contextTagValid = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= 128 &&
  /^[a-z0-9][a-z0-9.-]*@[1-9][0-9]*$/.test(value);
export const contextChoice = (value: unknown) =>
  exact(value, ["tag"]) && contextTagValid(value.tag);
export const contextRoute = (value: unknown): value is ContextRoute =>
  record(value) &&
  Object.keys(value).every((key) => key === "provider" || key === "contextWindow") &&
  optional(value.provider, text) &&
  optional(value.contextWindow, (v) => number(v) && v > 0);
export const contextBudgetRequest = (value: unknown) =>
  exact(value, ["tag", "route"]) && contextTagValid(value.tag) && contextRoute(value.route);
export const contextBudgetResponse = (value: unknown) =>
  value === null ||
  (record(value) &&
    number(value.soft) &&
    value.soft > 0 &&
    (value.hard === null || (number(value.hard) && value.hard >= value.soft)) &&
    typeof value.maskInTurn === "boolean" &&
    optional(value.resultChars, (v) => number(v) && v > 0) &&
    Object.keys(value).every((key) => ["soft", "hard", "maskInTurn", "resultChars"].includes(key)));
export const contextShapeRequest = (value: unknown) =>
  exact(value, ["tag", "items"]) &&
  contextTagValid(value.tag) &&
  Array.isArray(value.items) &&
  value.items.length <= 128 &&
  value.items.every(
    (item) =>
      record(item) &&
      text(item.text) &&
      optional(item.spillPath, (path) => path === null || text(path)) &&
      Object.keys(item).every((key) => key === "text" || key === "spillPath"),
  );
export const contextDescription = (value: unknown) =>
  record(value) &&
  text(value.id) &&
  value.version === 1 &&
  text(value.label) &&
  text(value.hint) &&
  typeof value.retriesRefused === "boolean" &&
  optional(value.resultChars, (v) => number(v) && v > 0) &&
  record(value.records) &&
  (value.records.share === null ||
    (number(value.records.share) && value.records.share >= 0 && value.records.share <= 1)) &&
  typeof value.records.keepLabels === "boolean";
export const historyMessage = (value: unknown): value is WireRecord =>
  record(value) &&
  text(value.role) &&
  text(value.content) &&
  optional(value.id, id) &&
  optional(value.parts, Array.isArray) &&
  optional(value.attachments, Array.isArray);
export const chatMessage = (value: unknown): value is ChatMessage =>
  record(value) &&
  ["system", "user", "assistant"].includes(String(value.role)) &&
  text(value.content) &&
  optional(value.parts, Array.isArray) &&
  optional(value.exchange, Array.isArray);
export const contextPrepareRequest = (value: unknown) =>
  exact(value, ["tag", "request", "services"]) &&
  contextTagValid(value.tag) &&
  record(value.request) &&
  id(value.request.chatId) &&
  Array.isArray(value.request.messages) &&
  value.request.messages.every(historyMessage) &&
  record(value.request.route) &&
  text(value.request.route.model) &&
  text(value.request.route.provider) &&
  (value.request.compactedThrough == null || id(value.request.compactedThrough)) &&
  exact(value.services, ["modelCall", "retrieve", "loadToolCalls"]) &&
  Object.values(value.services).every((v) => typeof v === "boolean");
export const contextPrepareResult = (value: unknown) =>
  record(value) &&
  Array.isArray(value.messages) &&
  value.messages.every(chatMessage) &&
  number(value.estimatedTokens) &&
  value.estimatedTokens >= 0 &&
  number(value.contextWindow) &&
  value.contextWindow > 0 &&
  optional(value.summary, (v) => v === null || text(v)) &&
  optional(value.compactedThrough, (v) => v === null || id(v)) &&
  optional(value.recordsFrom, (v) => v === null || id(v)) &&
  optional(value.dropped, texts);
export const compactionRequest = (value: unknown) =>
  exact(value, ["purpose", "messages"]) &&
  value.purpose === "compaction" &&
  Array.isArray(value.messages) &&
  value.messages.every(
    (m) =>
      chatMessage(m) &&
      record(m) &&
      Object.keys(m).every((k) => ["role", "content", "instructions"].includes(k)) &&
      optional(m.instructions, (v) => typeof v === "boolean"),
  );
export const compactionFailureCodes = [
  "QUOTA_EXHAUSTED",
  "RATE_LIMITED",
  "ACCOUNT_REAUTH_REQUIRED",
  "CANCELLED",
] as const;
export const compactionResponse = (value: unknown) =>
  (exact(value, ["status", "text"]) && value.status === "ok" && text(value.text)) ||
  (exact(value, ["status", "code"]) &&
    value.status === "failed" &&
    compactionFailureCodes.includes(value.code as (typeof compactionFailureCodes)[number]));
export const retrievalRequest = (value: unknown) =>
  exact(value, ["chatId", "messages", "focus", "excludeIds"]) &&
  id(value.chatId) &&
  Array.isArray(value.messages) &&
  value.messages.every((m) => historyMessage(m) && id(m.id)) &&
  text(value.focus) &&
  texts(value.excludeIds);
export const retrievalResponse = (value: unknown) =>
  record(value) &&
  (value.backend === null || text(value.backend)) &&
  Array.isArray(value.messages) &&
  value.messages.every(historyMessage);
export const attachmentResponse = (value: unknown) =>
  record(value) && Object.entries(value).every(([key, val]) => id(key) && text(val));
export const toolMetadataResponse = (value: unknown) =>
  Array.isArray(value) &&
  value.every((item) => record(item) && id(item.messageId) && text(item.name));
export const contextDrop = (value: unknown) =>
  exact(value, ["tag", "chatId"]) && contextTagValid(value.tag) && id(value.chatId);
