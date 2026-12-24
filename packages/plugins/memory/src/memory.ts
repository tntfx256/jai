import type { DatabaseSync } from "node:sqlite";
import { LearnedStore, normalizeLearned } from "./learned-store.ts";
import type { LearnedStoreFaults } from "./learned-store.ts";
import {
  applyReflection,
  curatePromptV3,
  lessonBlock,
  namesAFile,
  parseReflection,
  reflectionPrompt,
  selectLessons,
  selectLessonsV3,
  selectReflectionCandidates,
  shouldReflectV3,
  verifyReflection,
} from "./lessons.ts";
import type {
  ReflectionInput,
  ReflectionRow,
  ReflectionSignalContext,
  SelectedLesson,
  Shown,
} from "./lessons.ts";
import {
  bm25Recall,
  bm25SearchMemory,
  createHybridRecall,
  memoryCandidates,
  NEAR_MATCH,
  wordOverlapRecall,
} from "@jai/plugin-api/recall";
import type {
  LearnedMemoryInput,
  MemorySearchScorer,
  RecallCandidate,
  RecallScorer,
} from "@jai/plugin-api/recall";
import type { Embedder, MemorySlot, MemoryWriteRequest } from "@jai/plugin-api/memory";
export type { MemoryHostServices, MemorySlot, MemoryStoredEntry } from "@jai/plugin-api/memory";

/**
 * The memory system behind JAI's engine: what a turn is given from memory, what memory_write does, how a finished turn
 * is reflected into lessons and how a checked outcome revises them. The engine keeps the generic parts (the reflection
 * job queue and attempts, transactions, tool receipts, scheduling and the model call) and asks the memory for the rest,
 * so another implementation, or a new version of this one, can be swapped in and measured against it
 * (ChatEngineOptions.memory, and the eval runner's `memory` option).
 *
 * Every method that changes rows runs inside the caller's transaction unless it says otherwise, and work a memory leaves
 * behind (pending reflections, stored rows) belongs to it: the engine never hands it to another implementation.
 */
export interface MemorySystem extends MemorySlot {
  /** Name and version, recorded with each reply's route details and each eval trial, so results say which memory ran. */
  readonly id: string;
  readonly version: number;
  /**
   * What it does at all. A memory that does not write is not offered memory_write; one that does not reflect is never
   * sent a reflection; one without hand-written memories keeps workspace memory files out of the turn (catalogue,
   * recall, memory_read and memory_search).
   */
  readonly capabilities: { write: boolean; reflect: boolean; handWritten: boolean };
  /** How its rows are carried between eval trials: the learned tables (evals/harbor/learning-store.mjs), or none. */
  readonly snapshot: "learned-tables" | null;
  /** Brings derived state (rendered files) in line with the rows, for one store or all. */
  repair(storeId?: string): void;
  /** The store's memories that workspace knowledge offers to recall, the catalogue, memory_read and memory_search. */
  recallInputs(storeId: string): LearnedMemoryInput[];
  /** Which memories, hand-written and learned, a turn recalls, best first: its scoring and its cutoff. The engine only applies the text budget. */
  recall: RecallScorer;
  /** Optional pluggable scorer for explicit `memory_search` calls. When absent, workspace knowledge uses its default FTS5 search. */
  searchMemory?: MemorySearchScorer;
  /** When true, learned memory attribution includes `updated YYYY-MM-DD` timestamps for freshness disambiguation. */
  readonly includeTimestamps?: boolean;
  /** When true, keep memory_read/memory_search stably advertised from Turn 1 whenever write is enabled to avoid mid-chat tool-schema cache busts. */
  readonly stableMemoryTools?: boolean;
  /** When true, freeze the stable memory prefix per compaction epoch and emit mid-epoch memory_write deltas in the volatile tail. */
  readonly stableMemoryPrefix?: boolean;
  /** The lessons for one request, and the block that carries them with exactly the lessons it carries. */
  selectLessons(storeId: string, focus: string): SelectedLesson[];
  lessonBlock(lessons: SelectedLesson[]): { text: string; lessons: Shown[] };
  /**
   * memory_write, run inside the engine's transaction with the tool call's receipt, so a failure leaves nothing behind.
   * `after` runs once the transaction commits.
   */
  write(request: MemoryWriteRequest, ctx: MemoryWriteContext): MemoryWriteResult;
  /** Optional high-signal reflection gate: return false to skip reflecting on a low-signal turn (e.g. clean one-shot pass). */
  shouldReflect?(ctx: ReflectionSignalContext): boolean;
  /** Optional candidate existing playbook lessons (not already shown) surfaced to reflection so it can edit instead of duplicating. */
  reflectionCandidates?(
    storeId: string,
    focus: string,
    excludeIds: readonly string[],
  ): (Shown & { text: string })[];
  /** The reflection request for a finished turn, and how its reply is read. */
  reflectionPrompt(
    input: ReflectionInput,
  ): { role: "system" | "user"; content: string; instructions?: boolean }[];
  /** Optional 2-stage ACE Curator prompt: when present, reflection runs diagnosis first and curates JSON delta ops second. */
  curatePrompt?(
    diagnosis: string,
    input: ReflectionInput,
  ): { role: "system" | "user"; content: string; instructions?: boolean }[];
  parseReflection(raw: string): { verdicts: unknown[]; ops: unknown[] };
  /** The lessons a reflection judges: each as the turn saw it, with pending edits and their IDs. */
  reflectionLessons(
    shown: Shown[],
  ): (Shown & { text: string; proposals: string[]; proposalIds: string[] })[];
  /** Applies a parsed reflection (caller's transaction); returns whether the playbook changed. */
  applyReflection(
    row: ReflectionRow,
    output: { verdicts: unknown[]; ops: unknown[] },
    opts: {
      labels: string[];
      reply: string;
      promptedOutcome?: string;
      proposalIds: string[];
      editableLessons?: readonly Shown[];
      onDrop?: (text: string) => void;
    },
  ): boolean;
  /** Replaces a turn's claimed outcome with a checked one (caller's transaction). */
  verify(
    turnId: string,
    outcome: string,
    source: "verified" | "user",
  ): { storeId: string | null; changed: boolean };
  /** Renders the playbook after a commit that changed it. */
  renderLessons(storeId: string): void;
}
export interface MemoryWriteContext {
  storeId: string;
  turnId: string | null;
  /** Hand-written memories in scope: they own their names, and count in the near-match check. */
  handWritten: { name: string; source: string; text: string }[];
  /** Records the tool call's short history record and returns it. */
  receipt(record: string): string;
}
export type MemoryWriteResult = {
  content: string;
  isError?: boolean;
  record?: string;
  after?: () => { renderError?: string };
};
/** What a memory implementation is built from: the engine's database and where rendered files go. */
export type MemoryEnv = {
  db: DatabaseSync;
  root: string | null;
  faults?: LearnedStoreFaults;
  embedder?: Embedder;
};
export type MemoryFactory = (env: MemoryEnv) => MemorySystem;

/**
 * The default memory (version 1): the learned store with revisions and read-only rendered files, memory_write with
 * retrieve-then-decide, and the reflected playbook (docs/learning-memory-plan.md, sections 1 to 4).
 */
export function createLearnedMemory(
  { db, root, faults, embedder }: MemoryEnv,
  {
    version = 1,
    family = false,
    v3 = false,
    twoStageCuration = false,
    namedShared = false,
  }: {
    version?: number;
    family?: boolean;
    v3?: boolean;
    twoStageCuration?: boolean;
    namedShared?: boolean;
  } = {},
): MemorySystem & { store: LearnedStore } {
  const store = new LearnedStore(db, { root, faults });
  const key = (name: string) => name.normalize("NFC").toLowerCase();
  const fail = (content: string, record = content): MemoryWriteResult => ({
    content,
    isError: true,
    record,
  });
  const handWrittenRefusal = (name: string, file: string) =>
    `${name} is a hand-written memory (${file}). memory_write changes only memories JAI saved; the user edits that file. Nothing changed.`;
  const baseScorer: RecallScorer = v3
    ? embedder
      ? createHybridRecall(embedder)
      : bm25Recall
    : wordOverlapRecall;
  const recallScorer: RecallScorer = namedShared ? onlyNamedShared(baseScorer) : baseScorer;
  return {
    id: "learned",
    version,
    store,
    capabilities: { write: true, reflect: true, handWritten: true },
    snapshot: "learned-tables",
    ...(v3 ? { includeTimestamps: true, stableMemoryTools: true, stableMemoryPrefix: true } : {}),
    repair: (storeId) => {
      store.repair(storeId);
    },
    list: (storeId, opts) =>
      store.list(storeId, opts).map(({ id, rev, kind, name, text, reach, revisedAt }) => ({
        id,
        rev,
        kind,
        name,
        text,
        reach,
        ...(revisedAt ? { revisedAt } : {}),
      })),
    remove: (storeId, id) => {
      const existing = store.get(id);
      if (!existing || existing.retiredAt || existing.storeId !== storeId) return false;
      store.retire(id, "Removed via memory slot");
      return true;
    },
    recallInputs: (storeId) =>
      store.list(storeId, { kind: "memory" }).map(({ id, rev, name, text, reach, revisedAt }) => ({
        id,
        rev,
        name,
        text,
        reach,
        ...(v3 ? { revisedAt } : {}),
      })),
    recall: recallScorer,
    ...(v3 ? { searchMemory: bm25SearchMemory } : {}),
    selectLessons: (storeId, focus) =>
      v3 ? selectLessonsV3(store, storeId, focus) : selectLessons(store, storeId, focus),
    lessonBlock: (lessons) => ({
      text: lessonBlock(lessons),
      lessons: lessons.map(({ id, name, rev }) => ({ id, name, rev })),
    }),
    ...(v3
      ? {
          shouldReflect: shouldReflectV3,
          reflectionCandidates: (storeId: string, focus: string, excludeIds: readonly string[]) =>
            selectReflectionCandidates(store, storeId, focus, excludeIds),
          ...(twoStageCuration
            ? {
                curatePrompt: (diagnosis: string, input: ReflectionInput) =>
                  curatePromptV3(diagnosis, input),
              }
            : {}),
        }
      : {}),
    reflectionPrompt: (input) => reflectionPrompt(input, { family: family || v3, triggerForm: v3 }),
    parseReflection,
    write(
      { op, name, text, reason, confirm_distinct_from: confirm = [] },
      { storeId, turnId, handWritten, receipt },
    ) {
      const reserved = handWritten.map((m) => m.name);
      const fileOf = (name: string) =>
        handWritten.find((m) => key(m.name) === key(name) || m.source === name);
      const active = () => store.list(storeId, { kind: "memory" });
      if (op === "add") {
        const body = normalizeLearned(text);
        // One name rule everywhere: a hand-written memory owns its name.
        const file = name ? fileOf(name) : null;
        if (file)
          return fail(
            `A hand-written memory is named ${file.name} (${file.source}). Pick another name. Nothing was saved.`,
          );
        let refusal: { content: string; record: string } | null = null,
          saved: string | null = null,
          result = "";
        (() => {
          const memories = active();
          const same = memories.find((m) => m.text === body);
          // The same text again: nothing new, and the user's choice of what chats receive stands.
          if (same) {
            result = receipt(
              `Already saved as memory ${same.name} (id ${same.id}), ${same.reach === "off" ? "off" : "recalled when relevant"}. Nothing changed.`,
            );
            return;
          }
          if (name && memories.some((m) => key(m.name) === key(name))) {
            refusal = {
              content: `A memory named ${name} already exists. Update it, or add with another name. Nothing was saved.`,
              record: `Refused: a memory named ${name} exists.`,
            };
            return;
          }
          // Every near match counts, not only those shown: each must be confirmed distinct.
          const near = memoryCandidates(
            body,
            [
              ...memories.map((m) => ({
                key: m.id,
                name: m.name,
                text: m.text,
                itemId: m.id,
                rev: m.rev,
              })),
              ...handWritten.map((m) => ({
                key: m.source,
                name: m.name,
                text: m.text,
                source: m.source,
              })),
            ],
            { limit: 1000 },
          ).filter((c) => c.score >= NEAR_MATCH);
          const open = near.filter((c) => !confirm.includes(c.key));
          if (open.length) {
            const ids = open.map((c) => c.key);
            if (near.length > 20) {
              refusal = {
                content:
                  `Nothing was saved: ${near.length} memories say nearly the same thing, more than 20, the most confirm_distinct_from can list. Update or delete one of them instead, or save a more specific fact. The closest:\n` +
                  JSON.stringify(
                    open.slice(0, 8).map((c) => ({
                      id: c.key,
                      name: c.name,
                      ...(c.itemId ? { rev: c.rev } : { file: c.source }),
                      similarity: c.score,
                      text: c.text.slice(0, 300),
                    })),
                    null,
                    1,
                  ),
                record: `Refused: ${near.length} near matches, more than 20.`,
              };
              return;
            }
            const shown = open.slice(0, 8);
            refusal = {
              content:
                `Nothing was saved: ${open.length === 1 ? "this memory says" : "these memories say"} nearly the same thing${open.length > shown.length ? ` (${open.length} in all; the first ${shown.length} are below)` : ""}. If one of them is what you meant, update or delete it instead (by its id or name; hand-written ones cannot be changed). ` +
                `If the new fact is different from all of them, repeat the add with confirm_distinct_from set to every id it lists, with the ones you already confirmed.\n` +
                JSON.stringify(
                  shown.map((c) => ({
                    id: c.key,
                    name: c.name,
                    ...(c.itemId ? { rev: c.rev } : { file: c.source }),
                    similarity: c.score,
                    text: c.text.slice(0, 300),
                  })),
                  null,
                  1,
                ),
              record: `Refused: ${open.length} unconfirmed near match${open.length === 1 ? "" : "es"}: ${ids.join(", ")}`,
            };
            return;
          }
          const item = store.insert({
            storeId,
            kind: "memory",
            ...(name ? { name } : {}),
            text: body,
            author: "model",
            sourceTurnId: turnId,
            reserved,
          });
          saved = item.name;
          result = receipt(
            `Saved memory ${item.name} (id ${item.id}): chats recall it when it is relevant.`,
          );
        })();
        const refused = refusal as { content: string; record: string } | null;
        if (refused) return fail(refused.content, refused.record);
        if (!saved) return { content: result };
        const savedName: string = saved;
        return {
          content: result,
          after: () => store.renderAfterCommit(storeId, "memory", savedName),
        };
      }
      // update and delete: an explicit learned ID reaches a learned memory even when a hand-written one shares its name;
      // a name resolves as reading does, hand-written first.
      const byId = active().find((m) => m.id === name);
      const file = byId ? null : fileOf(name!);
      if (file) return fail(handWrittenRefusal(name!, file.source));
      const target = byId ?? active().find((m) => key(m.name) === key(name!));
      if (!target)
        return fail(
          `No saved memory named ${name}. Use memory_search to find its name or ID. Nothing changed.`,
        );
      if (op === "delete") {
        let record = "";
        (() => {
          store.retireRows(target.id, `memory_write: ${reason}`);
          record = receipt(
            `Deleted memory ${target.name} (id ${target.id}). Its earlier text stays in its history.`,
          );
        })();
        return {
          content: record,
          after: () => store.renderAfterCommit(storeId, "memory", target.name),
        };
      }
      const body = normalizeLearned(text);
      let revised: ReturnType<LearnedStore["reviseRows"]> | null = null,
        record = "";
      (() => {
        revised = store.reviseRows(target.id, {
          text: body,
          author: "model",
          sourceTurnId: turnId,
          reserved,
        });
        const r = revised!;
        record = receipt(
          !r.changed
            ? `Memory ${r.name} already says that. Nothing changed.`
            : `Updated memory ${r.name} (id ${target.id}) to revision ${r.rev}${r.name !== r.previousName ? `, renamed from ${r.previousName} to follow its text` : ""}.`,
        );
      })();
      return { content: record, after: () => store.renderRevised(revised!) };
    },
    reflectionLessons: (shown) =>
      shown.flatMap((s) => {
        const text = (
          db
            .prepare("SELECT text FROM learned_revisions WHERE item_id=? AND rev=?")
            .get(s.id, s.rev) as { text: string } | undefined
        )?.text;
        const proposals = db
          .prepare("SELECT id, text FROM learned_proposals WHERE item_id=? ORDER BY created_at")
          .all(s.id) as { id: string; text: string }[];
        return text
          ? [
              {
                ...s,
                text,
                proposals: proposals.map((p) => p.text),
                proposalIds: proposals.map((p) => p.id),
              },
            ]
          : [];
      }),
    applyReflection(
      row,
      output,
      { labels, reply, promptedOutcome, proposalIds, editableLessons, onDrop },
    ) {
      const changed = applyReflection(store, row, output as Parameters<typeof applyReflection>[2], {
        labels,
        reply,
        promptedOutcome,
        ...(family || v3 ? { rejectText: namesAFile, onReject: onDrop } : {}),
        ...(v3 && editableLessons?.length ? { editableLessons } : {}),
      });
      // The pending edits it was shown have been weighed.
      for (const id of proposalIds) db.prepare("DELETE FROM learned_proposals WHERE id=?").run(id);
      return changed;
    },
    verify: (turnId, outcome, source) => verifyReflection(store, turnId, outcome, source),
    renderLessons: (storeId) => {
      store.renderAfterCommit(storeId, "lesson", "");
    },
  };
}

/** No memory at all: nothing pinned, recalled, written, learned or served. The no-memory arm of a comparison. */
export function createNoMemory(): MemorySystem {
  return {
    id: "none",
    version: 1,
    capabilities: { write: false, reflect: false, handWritten: false },
    snapshot: null,
    repair() {},
    recallInputs: () => [],
    recall: () => [],
    selectLessons: () => [],
    lessonBlock: () => ({ text: "", lessons: [] }),
    reflectionPrompt: () => [],
    parseReflection: () => ({ verdicts: [], ops: [] }),
    write: () => ({
      content: "Memory is off in this configuration. Nothing was saved.",
      isError: true,
      record: "Refused: memory is off.",
    }),
    reflectionLessons: () => [],
    applyReflection: () => false,
    verify: () => ({ storeId: null, changed: false }),
    renderLessons() {},
  };
}

/**
 * Which hand-written memories from outside the chat's own folder a turn recalls: one whose subject the turn names. A shared
 * memory (`~/.agents/memories`, or a folder above the project) is about one part of the user's life, so two common words
 * with the chat say little about whether it applies. Its subject is a word of its name that no other shared memory's name
 * has (`quillfern` in job-quillfern, `movies` in movies-taste-profile, not `job` or `project`). The turn names it when that
 * word, or its singular, is in the turn's focus, or is the chat folder's whole name; or when it names the memory itself.
 * Memories of the chat's own project and folders, and learned ones, keep the scorer's choice. The order of the three slots:
 * a shared memory the turn names exactly, then one the folder names (the folder is about it, as much as about its own
 * memories), then the chat's own, then a shared one whose subject the turn names. Every memory stays in the catalogue.
 * "Named exactly" is the scorer's score of 1000, which `wordOverlapRecall` gives an exact name.
 */
const OWN_SCOPES = new Set(["project", "folder", "subfolder", "learned"]);
const RECALLED = 3;
/** Lowercased, with marks folded, so `İSTANBUL`, `İstanbul` and `istanbul` are one word, and `café` is `cafe`. */
const fold = (text: string) =>
  text
    .normalize("NFC")
    .toLocaleLowerCase("en-US")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .normalize("NFC");
const tokens = (text: string) =>
  (fold(text).match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length >= 3);
const singular = (w: string) =>
  w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w;
export function onlyNamedShared(scorer: RecallScorer): RecallScorer {
  return async (memories, focus, all, context) => {
    const own = (m: RecallCandidate) => typeof m.scope !== "string" || OWN_SCOPES.has(m.scope);
    const ownHits = (await scorer(memories.filter(own), focus, all, context)).slice(0, RECALLED);
    const shared = memories.filter((m) => !own(m));
    const nameCount = new Map<string, number>();
    for (const m of all.filter((m) => !own(m)))
      for (const w of new Set(tokens(m.name).map(singular)))
        nameCount.set(w, (nameCount.get(w) || 0) + 1);
    const subjectsOf = (m: RecallCandidate) =>
      tokens(m.name)
        .map(singular)
        .filter((w) => nameCount.get(w) === 1);
    // The folder's own name, whole: `Quillfern` names job-quillfern; `agent-reports-memory` names no memory by its parts.
    const base = (context?.folder ?? "").split(/[\\/]/).filter(Boolean).at(-1) ?? "";
    const folderName = singular(fold(base));
    const said = new Set(tokens(Array.isArray(focus) ? focus.join(" ") : focus).map(singular));
    const exact = (await scorer(shared, focus, all, context)).filter((m) => m.score >= 1000);
    const byFolder = shared.filter((m) => folderName && subjectsOf(m).includes(folderName));
    const byTurn = shared.filter((m) => subjectsOf(m).some((w) => said.has(w)));
    const picked: (RecallCandidate & { score: number })[] = [];
    const add = (list: RecallCandidate[], score?: number) => {
      for (const m of list)
        if (picked.length < RECALLED && !picked.some((p) => p.source === m.source))
          picked.push({ ...m, score: score ?? (m as RecallCandidate & { score: number }).score });
    };
    add(exact, 1000);
    add(byFolder, 1000);
    add(ownHits);
    add(byTurn, 1000);
    return picked;
  };
}

/**
 * learned@4 is learned@1 with shared hand-written memories recalled only when the chat names their subject (`onlyNamedShared`). The
 * Nubex chat of 7 December 2026 was sent an unrelated job's and project's memories on almost every turn, matched by two
 * common words.
 */
export const createLearnedMemoryV4: MemoryFactory = (env) =>
  createLearnedMemory(env, { version: 4, namedShared: true });

/** Memory implementations by name, for configurations that choose one (the eval runner's `memory` option). */
/**
 * learned@2 is learned@1 with lessons written for the family of tasks: the reflection asks for procedures that still
 * apply when files and names differ, and a lesson that names a file or path is not kept.
 */
export const createLearnedMemoryV2: MemoryFactory = (env) =>
  createLearnedMemory(env, { version: 2, family: true });
/**
 * learned@3 builds on learned@2 with precision-gated IDF/trigger lesson selection (0 lessons on unrelated prompts,
 * unused-rate suppression, top-3 cap), calibrated BM25 (+ optional embedder) recall & memory_search, updated dates in
 * memory attribution, stable memory tool advertisement, high-signal reflection gating, and existing-playbook visibility.
 */
export const createLearnedMemoryV3 = (
  env: MemoryEnv,
  options: { twoStageCuration?: boolean } = {},
) => createLearnedMemory(env, { version: 3, family: true, v3: true, ...options });
export const memorySystems: Record<string, MemoryFactory> = {
  learned: (env) => createLearnedMemory(env),
  "learned-v2": createLearnedMemoryV2,
  "learned-v3": (env) => createLearnedMemoryV3(env),
  "learned-v4": createLearnedMemoryV4,
  none: () => createNoMemory(),
};
/** The same implementations by the `<id>@<version>` each records, for data that names the memory that wrote it. */
export const memoryByTag: Record<string, MemoryFactory> = {
  "learned@1": memorySystems.learned,
  "learned@2": memorySystems["learned-v2"],
  "learned@3": memorySystems["learned-v3"],
  "learned@4": memorySystems["learned-v4"],
  "none@1": memorySystems.none,
};
