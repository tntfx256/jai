import { exact, optional, record, text, texts } from "./wire-dto.ts";
import type { RuntimeValue } from "./runtime.ts";
import type { PlannerOp, PlannerChange } from "./contracts.ts";
export type PlannerProvider = "google" | "microsoft";
export type PlannerBlock = "calendar" | "tasks" | "mail";
export interface PlannerAccountView {
  id: string;
  provider: PlannerProvider;
  address: string;
  state: "connected" | "reconnect";
  blocks: Record<PlannerBlock, boolean>;
  missing: string[];
}
export interface PlannerAccountRead {
  provider: PlannerProvider;
  account: string;
  url: string;
  zone?: string;
  prefer?: string[];
}
export type PlannerApprovedRequest =
  | { kind: "write"; op: PlannerOp; expect?: PlannerChange }
  | { kind: "undo"; change: PlannerChange };
const bool = (v: unknown) => typeof v === "boolean";
const oneOf = (v: unknown, choices: string[]) => text(v) && choices.includes(v);
const provider = (v: unknown) => oneOf(v, ["google", "microsoft"]);
const positive = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const bounded = (v: unknown, max: number) => text(v) && v.length <= max && !v.includes("\0");
const fields = (v: unknown, checks: Record<string, (x: unknown) => boolean>) =>
  record(v) && Object.keys(v).every((key) => Object.hasOwn(checks, key) && checks[key](v[key]));
const short = (v: unknown) => bounded(v, 700);
const date = (v: unknown) => text(v) && /^\d{4}-\d{2}-\d{2}$/.test(v);
const dateRange = { from: date, to: date, account: short };
export const calendarInput = (v: unknown) =>
  fields(v, { ...dateRange, event: short, timeZone: short }) &&
  record(v) &&
  date(v.from) &&
  date(v.to);
export const todoInput = (v: unknown) => fields(v, { ...dateRange, done: bool, todo: short });
export const emailSearchInput = (v: unknown) =>
  fields(v, {
    words: (x) => bounded(x, 2000),
    folder: (x) => oneOf(x, ["inbox", "archive", "sent", "drafts", "junk", "trash"]),
    unread: bool,
    account: short,
    limit: (x) => positive(x) && Number.isInteger(x) && Number(x) <= 20,
  });
export const emailReadInput = (v: unknown) => exact(v, ["email"]) && short(v.email);
const eventFields = {
  title: short,
  place: short,
  notes: (x: unknown) => bounded(x, 8000),
  allDay: bool,
  date: date,
  lastDate: date,
  start: short,
  end: short,
};
const todoFields = {
  title: short,
  due: (v: unknown) => v === "" || date(v),
  notes: (x: unknown) => bounded(x, 8000),
  done: bool,
};
const draftFields = {
  to: (v: unknown) => bounded(v, 20000),
  cc: (v: unknown) => bounded(v, 20000),
  bcc: (v: unknown) => bounded(v, 20000),
  subject: short,
  body: (v: unknown) => bounded(v, 20000),
};
const answer = (v: unknown) => oneOf(v, ["accept", "tentative", "decline"]);
export function plannerOperation(v: unknown): v is PlannerOp {
  if (!record(v) || !text(v.op)) return false;
  const op = () => true;
  const create = { op, account: short, provider };
  const existing = { op, key: short };
  switch (v.op) {
    case "event.create":
      return (
        fields(v, { ...create, calendar: short, fields: (f) => fields(f, eventFields) }) &&
        record(v.fields)
      );
    case "event.change":
      return (
        fields(v, { ...existing, fields: (f) => fields(f, eventFields) }) &&
        text(v.key) &&
        record(v.fields)
      );
    case "event.delete":
      return fields(v, existing) && text(v.key);
    case "event.answer":
      return fields(v, { ...existing, answer }) && text(v.key) && answer(v.answer);
    case "todo.create":
      return (
        fields(v, { ...create, list: short, fields: (f) => fields(f, todoFields) }) &&
        record(v.fields)
      );
    case "todo.change":
      return (
        fields(v, { ...existing, all: bool, fields: (f) => fields(f, todoFields) }) &&
        text(v.key) &&
        record(v.fields)
      );
    case "todo.delete":
      return fields(v, { ...existing, all: bool }) && text(v.key);
    case "email.draft":
      return fields(v, { ...create, fields: (f) => fields(f, draftFields) }) && record(v.fields);
    case "email.mark":
      return (
        fields(v, { ...existing, fields: (f) => fields(f, { read: bool, flagged: bool }) }) &&
        record(v.fields) &&
        text(v.key)
      );
    case "email.move":
      return fields(v, { ...existing, folder: short }) && text(v.key) && text(v.folder);
    case "email.trash":
      return fields(v, existing) && text(v.key);
    default:
      return false;
  }
}
export function plannerChange(v: unknown): v is PlannerChange {
  return (
    record(v) &&
    v.v === 1 &&
    oneOf(v.action, ["create", "change", "complete", "delete", "answer"]) &&
    oneOf(v.kind, ["event", "todo", "email"]) &&
    provider(v.provider) &&
    ["account", "container", "containerName", "id", "key", "title", "day", "zone"].every((k) =>
      text(v[k]),
    ) &&
    oneOf(v.state, [
      "asking",
      "sending",
      "done",
      "refused",
      "failed",
      "declined",
      "undone",
      "undo-failed",
    ]) &&
    bool(v.undoable) &&
    optional(v.before, record) &&
    optional(v.after, record)
  );
}
export type PlannerChangeOutcome =
  | { ok: true; change: PlannerChange }
  | { ok: false; message: string; change?: PlannerChange; unsure?: boolean };
export const changeOutcome = (v: unknown) =>
  record(v) &&
  ((v.ok === true && exact(v, ["ok", "change"]) && plannerChange(v.change)) ||
    (v.ok === false &&
      fields(v, { ok: bool, message: text, change: plannerChange, unsure: bool }) &&
      text(v.message)));
/** Preserve the Planner's deliberate refusal and partial-write receipt across IPC. */
export async function plannerChangeOutcome(
  run: () => Promise<PlannerChange>,
): Promise<PlannerChangeOutcome> {
  try {
    return { ok: true, change: await run() };
  } catch (error) {
    const value = error as { message?: unknown; change?: unknown; unsure?: unknown };
    const message =
      typeof value?.message === "string"
        ? value.message.slice(0, 2000)
        : "Planner operation failed.";
    return {
      ok: false,
      message,
      ...(plannerChange(value?.change) ? { change: value.change } : {}),
      ...(value?.unsure === true ? { unsure: true } : {}),
    };
  }
}
export const approvedRequest = (v: unknown): v is PlannerApprovedRequest =>
  record(v) &&
  ((v.kind === "write" &&
    fields(v, { kind: text, op: plannerOperation, expect: plannerChange }) &&
    plannerOperation(v.op)) ||
    (v.kind === "undo" &&
      fields(v, { kind: text, change: plannerChange }) &&
      plannerChange(v.change)));
export const accountView = (v: unknown): v is PlannerAccountView =>
  exact(v, ["id", "provider", "address", "state", "blocks", "missing"]) &&
  short(v.id) &&
  provider(v.provider) &&
  short(v.address) &&
  oneOf(v.state, ["connected", "reconnect"]) &&
  exact(v.blocks, ["calendar", "tasks", "mail"]) &&
  Object.values(v.blocks).every(bool) &&
  texts(v.missing);
export const accountList = (v: unknown) =>
  Array.isArray(v) && v.length <= 100 && v.every(accountView);
export const accountRead = (v: unknown): v is PlannerAccountRead =>
  fields(v, {
    provider,
    account: short,
    url: (x) => bounded(x, 20000),
    zone: short,
    prefer: (x) =>
      texts(x) &&
      x.every((p) => ['IdType="ImmutableId"', 'outlook.body-content-type="text"'].includes(p)),
  }) &&
  record(v) &&
  provider(v.provider) &&
  short(v.account) &&
  text(v.url);
export const accountReadResult = (v: unknown) =>
  exact(v, ["status", "body"]) &&
  positive(v.status) &&
  Number(v.status) >= 100 &&
  Number(v.status) <= 599;
export const defaultsResult = (v: unknown) =>
  record(v) &&
  texts(v.order) &&
  optional(v.google, short) &&
  optional(v.microsoft, short) &&
  optional(v.provider, provider);
export const remindersInput = (v: unknown) => fields(v, { done: bool, fresh: bool });
export const remindersResult = (v: unknown) =>
  record(v) &&
  Array.isArray(v.rows) &&
  bool(v.counted) &&
  text(v.line) &&
  (v.problem === null || text(v.problem)) &&
  bool(v.fetched) &&
  positive(v.asOf);
const outcome = (v: unknown) =>
  record(v) &&
  text(v.text) &&
  text(v.record) &&
  optional(v.isError, bool) &&
  Object.keys(v).every((k) => ["text", "record", "isError"].includes(k));
const progress = (v: unknown) =>
  record(v) && oneOf(v.phase, ["reading", "ready", "proposing", "approved"]);
interface MethodSchema {
  args(value: RuntimeValue): boolean;
  result(value: RuntimeValue): boolean;
  event?(value: RuntimeValue): boolean;
  mutates?: boolean;
  timeoutMs?: number;
}
const object = (v: unknown) => record(v);
const cardRequest = (v: unknown) =>
  exact(v, ["tool", "args", "freshTodos"]) &&
  ((v.tool === "calendar_read" &&
    fields(v.args, { ...dateRange, event: short, timeZone: short })) ||
    (v.tool === "todo_read" &&
      fields(v.args, {
        ...dateRange,
        done: bool,
        todo: short,
        timeZone: short,
        upcoming: (x) => x === "next",
      }))) &&
  (v.freshTodos === null || texts(v.freshTodos));
const cardResult = (v: unknown) =>
  record(v) &&
  oneOf(v.kind, ["day", "span", "event", "todos"]) &&
  Array.isArray(v.events) &&
  Array.isArray(v.todos) &&
  Array.isArray(v.issues) &&
  Array.isArray(v.calendars) &&
  bool(v.offline) &&
  positive(v.asOf);
export const plannerWireMethods: ReadonlyMap<string, MethodSchema> = new Map<string, MethodSchema>([
  [
    "planner.calendar",
    { args: calendarInput, result: outcome, event: progress, timeoutMs: 300000 },
  ],
  ["planner.todos", { args: todoInput, result: outcome, event: progress, timeoutMs: 300000 }],
  [
    "planner.mailSearch",
    { args: emailSearchInput, result: outcome, event: progress, timeoutMs: 300000 },
  ],
  [
    "planner.mailRead",
    { args: emailReadInput, result: outcome, event: progress, timeoutMs: 300000 },
  ],
  [
    "planner.propose",
    { args: plannerOperation, result: changeOutcome, event: progress, timeoutMs: 300000 },
  ],
  [
    "planner.commit",
    {
      args: approvedRequest,
      result: changeOutcome,
      event: progress,
      mutates: true,
      timeoutMs: 300000,
    },
  ],
  ["planner.card", { args: cardRequest, result: cardResult, event: progress, timeoutMs: 300000 }],
  ["planner.item", { args: short, result: object, timeoutMs: 300000 }],
  ["planner.choices", { args: (v) => v === null, result: object, timeoutMs: 300000 }],
  [
    "planner.accountsChanged",
    { args: (v) => v === null, result: (v) => v === null, mutates: true },
  ],
]);
