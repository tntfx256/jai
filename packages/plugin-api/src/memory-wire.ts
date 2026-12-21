import { exact, id, number, optional, record, text, texts, toWire } from "./wire-dto.ts";
import type { RuntimeValue } from "./runtime.ts";
import type { MemoryReflectionRow } from "./memory.ts";

export const memoryTags = ["learned@1", "learned@2", "learned@3", "learned@4"] as const;
export type MemoryWireTag = (typeof memoryTags)[number];
export const memoryChoice = (v: unknown): v is MemoryWireTag =>
  memoryTags.includes(v as MemoryWireTag);
export const mutationId = (v: unknown): v is string =>
  text(v) && /^[A-Za-z0-9_.:-]{1,180}$/.test(v);
const bool = (v: unknown) => typeof v === "boolean";
const nil = (v: unknown) => v === null;
const integer = (v: unknown) => number(v) && Number.isSafeInteger(v) && v >= 0;
const oneOf = (v: unknown, choices: string[]) => text(v) && choices.includes(v);
const arrayOf = (v: unknown, check: (value: unknown) => boolean) =>
  Array.isArray(v) && v.every(check);
const kind = (v: unknown) => oneOf(v, ["memory", "lesson"]);
const shown = (v: unknown) => record(v) && id(v.id) && text(v.name) && integer(v.rev);
const lesson = (v: unknown) => shown(v) && record(v) && text(v.text);
const memoryEntry = (v: unknown) =>
  lesson(v) && record(v) && oneOf(v.reach, ["recall", "off"]) && optional(v.revisedAt, text);
const selected = (v: unknown) =>
  lesson(v) && record(v) && number(v.helpful) && number(v.harmful) && bool(v.explore);
const candidate = (v: unknown) =>
  record(v) && text(v.name) && text(v.text) && text(v.source) && optional(v.revisedAt, text);
const proposal = (v: unknown) => lesson(v) && record(v) && texts(v.proposals);
const message = (v: unknown) =>
  record(v) &&
  oneOf(v.role, ["system", "user"]) &&
  text(v.content) &&
  optional(v.instructions, bool);
const trace = (v: unknown) => record(v) && text(v.name) && text(v.status) && text(v.result);
const reflectionInput = (v: unknown) =>
  record(v) &&
  optional(v.brief, (x) => nil(x) || text(x)) &&
  optional(v.acceptance, (x) => nil(x) || text(x)) &&
  text(v.outcome) &&
  text(v.evidence) &&
  text(v.reply) &&
  arrayOf(v.trace, (x) => trace(x) && record(x) && text(x.label) && text(x.args)) &&
  arrayOf(v.lessons, proposal) &&
  optional(v.existingPlaybook, (x) => arrayOf(x, lesson));
const parsed = (v: unknown) =>
  exact(v, ["verdicts", "ops"]) && Array.isArray(v.verdicts) && Array.isArray(v.ops);
const source = (v: unknown) => oneOf(v, ["verified", "user"]);
export const rowToWire = (row: MemoryReflectionRow) =>
  toWire({
    turn_id: row.turn_id,
    store_id: row.store_id,
    outcome: row.outcome,
    evidence: row.evidence,
    outcome_source: row.outcome_source,
    shown: row.shown,
  });
const reflectionRow = (v: unknown) => {
  if (
    !exact(v, ["turn_id", "store_id", "outcome", "evidence", "outcome_source", "shown"]) ||
    !id(v.turn_id) ||
    !id(v.store_id) ||
    !text(v.outcome) ||
    !text(v.evidence) ||
    !oneOf(v.outcome_source, ["claimed", "verified", "user"]) ||
    !text(v.shown)
  )
    return false;
  try {
    return arrayOf(JSON.parse(v.shown), shown);
  } catch {
    return false;
  }
};
const writeRequest = (v: unknown) =>
  record(v) &&
  oneOf(v.op, ["add", "update", "delete"]) &&
  text(v.reason) &&
  optional(v.name, text) &&
  optional(v.text, text) &&
  optional(v.confirm_distinct_from, texts);
const writeContext = (v: unknown) =>
  exact(v, ["storeId", "turnId", "operationId", "handWritten"]) &&
  id(v.storeId) &&
  (nil(v.turnId) || id(v.turnId)) &&
  mutationId(v.operationId) &&
  arrayOf(v.handWritten, candidate);
const writeResult = (v: unknown) =>
  record(v) &&
  text(v.content) &&
  optional(v.isError, bool) &&
  optional(v.record, text) &&
  optional(v.renderError, text) &&
  Object.keys(v).every((k) => ["content", "isError", "record", "renderError"].includes(k));
const applyResult = (v: unknown) => record(v) && bool(v.changed) && optional(v.dropped, texts);
const verifyResult = (v: unknown) =>
  exact(v, ["storeId", "changed"]) && (nil(v.storeId) || id(v.storeId)) && bool(v.changed);
export const mutationStatus = (v: unknown) =>
  (exact(v, ["state"]) && oneOf(v.state, ["absent", "unknown"])) ||
  (exact(v, ["state", "value"]) && v.state === "committed");
export const embedRequest = (v: unknown) => texts(v) && v.length <= 4096;
export const embedResult = (v: unknown) =>
  arrayOf(
    v,
    (x) => record(x) && text(x.backend) && arrayOf(x.vector, number) && optional(x.failed, bool),
  );

interface MemoryMethod {
  args(value: RuntimeValue): boolean;
  result(value: RuntimeValue): boolean;
  mutates?: boolean;
  timeoutMs?: number;
}
const args = (check: (v: Record<string, RuntimeValue>) => boolean) => (v: RuntimeValue) =>
  exact(v, ["tag", "input"]) && memoryChoice(v.tag) && record(v.input) && check(v.input);
const scoped = (v: Record<string, RuntimeValue>) => id(v.storeId);
const description = (v: unknown) =>
  record(v) &&
  v.id === "learned" &&
  integer(v.version) &&
  record(v.capabilities) &&
  bool(v.capabilities.write) &&
  bool(v.capabilities.reflect) &&
  bool(v.capabilities.handWritten) &&
  v.snapshot === null &&
  optional(v.includeTimestamps, bool) &&
  optional(v.stableMemoryTools, bool) &&
  optional(v.stableMemoryPrefix, bool) &&
  bool(v.searchMemory) &&
  bool(v.shouldReflect) &&
  bool(v.reflectionCandidates) &&
  bool(v.curatePrompt);

/** Both sides validate the same method-specific DTOs. Runtime also bounds the full JSON frame. */
export const memoryWireMethods: ReadonlyMap<string, MemoryMethod> = new Map<string, MemoryMethod>([
  ["memory.describe", { args: args((v) => Object.keys(v).length === 0), result: description }],
  ["memory.repair", { args: args(scoped), result: nil, mutates: true }],
  ["memory.recallInputs", { args: args(scoped), result: (v) => arrayOf(v, memoryEntry) }],
  [
    "memory.recall",
    {
      args: args(
        (v) =>
          arrayOf(v.memories, candidate) &&
          arrayOf(v.all, candidate) &&
          (text(v.focus) || texts(v.focus)) &&
          optional(v.context, (c) => record(c) && optional(c.folder, text)),
      ),
      result: (v) => arrayOf(v, (x) => candidate(x) && record(x) && number(x.score)),
      timeoutMs: 300_000,
    },
  ],
  [
    "memory.searchMemory",
    {
      args: args(
        (v) =>
          text(v.query) &&
          arrayOf(v.corpus, candidate) &&
          optional(v.options, (o) => record(o) && optional(o.limit, integer)),
      ),
      result: (v) => arrayOf(v, (x) => record(x) && integer(x.key) && number(x.score)),
    },
  ],
  [
    "memory.selectLessons",
    { args: args((v) => scoped(v) && text(v.focus)), result: (v) => arrayOf(v, selected) },
  ],
  [
    "memory.lessonBlock",
    {
      args: args((v) => arrayOf(v.lessons, selected)),
      result: (v) => exact(v, ["text", "lessons"]) && text(v.text) && arrayOf(v.lessons, shown),
    },
  ],
  [
    "memory.write",
    {
      args: args((v) => writeRequest(v.request) && writeContext(v.context)),
      result: writeResult,
      mutates: true,
    },
  ],
  [
    "memory.list",
    {
      args: args(
        (v) => scoped(v) && optional(v.options, (o) => record(o) && optional(o.kind, kind)),
      ),
      result: (v) => arrayOf(v, (x) => memoryEntry(x) && record(x) && kind(x.kind)),
    },
  ],
  [
    "memory.remove",
    {
      args: args((v) => scoped(v) && id(v.id) && mutationId(v.operationId)),
      result: bool,
      mutates: true,
    },
  ],
  [
    "memory.shouldReflect",
    {
      args: args(
        (v) =>
          text(v.outcome) &&
          arrayOf(v.shown, shown) &&
          arrayOf(v.trace, trace) &&
          optional(v.hadOutputLimit, bool) &&
          optional(v.hadDoomLoop, bool),
      ),
      result: bool,
    },
  ],
  [
    "memory.reflectionCandidates",
    {
      args: args((v) => scoped(v) && text(v.focus) && texts(v.excludeIds)),
      result: (v) => arrayOf(v, lesson),
    },
  ],
  ["memory.reflectionPrompt", { args: args(reflectionInput), result: (v) => arrayOf(v, message) }],
  [
    "memory.curatePrompt",
    {
      args: args((v) => text(v.diagnosis) && reflectionInput(v.input)),
      result: (v) => arrayOf(v, message),
    },
  ],
  ["memory.parseReflection", { args: args((v) => text(v.raw)), result: parsed }],
  [
    "memory.reflectionLessons",
    {
      args: args((v) => scoped(v) && arrayOf(v.shown, shown)),
      result: (v) => arrayOf(v, (x) => proposal(x) && record(x) && texts(x.proposalIds)),
    },
  ],
  [
    "memory.applyReflection",
    {
      args: args(
        (v) =>
          reflectionRow(v.row) &&
          parsed(v.output) &&
          record(v.options) &&
          texts(v.options.labels) &&
          text(v.options.reply) &&
          optional(v.options.promptedOutcome, text) &&
          texts(v.options.proposalIds) &&
          optional(v.options.editableLessons, (x) => arrayOf(x, shown)),
      ),
      result: applyResult,
      mutates: true,
    },
  ],
  [
    "memory.verify",
    {
      args: args(
        (v) => id(v.turnId) && text(v.outcome) && source(v.source) && mutationId(v.operationId),
      ),
      result: verifyResult,
      mutates: true,
    },
  ],
  ["memory.renderLessons", { args: args(scoped), result: nil, mutates: true }],
  [
    "memory.operationStatus",
    { args: args((v) => mutationId(v.operationId)), result: mutationStatus },
  ],
]);
