import { DatabaseSync } from "node:sqlite";
import { closeSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import {
  definePlugin,
  type RuntimeContext,
  type RuntimeMethod,
  type RuntimeValue,
} from "../../../packages/plugin-api/src/runtime.ts";
import {
  memoryWireMethods,
  type MemoryWireTag,
} from "../../../packages/plugin-api/src/memory-wire.ts";
import { toWire } from "../../../packages/plugin-api/src/wire-dto.ts";
import { learnedSchema } from "../../../packages/plugin-api/src/learned-schema.ts";
import {
  memoryReflectionOperationId,
  type Embedder,
  type MemoryShown,
  type MemorySlot,
} from "../../../packages/plugin-api/src/memory.ts";
import { memoryByTag } from "../../../packages/plugins/memory/src/memory.ts";
import { LearnedStore } from "../../../packages/plugins/memory/src/learned-store.ts";
import { PluginMutationJournal } from "../../../packages/plugin-host/src/mutation-journal.ts";
import { PluginRpcError } from "../../../packages/plugin-host/src/wire.ts";

const root = join(process.cwd(), "knowledge");
const database = join(process.cwd(), "memory.sqlite");
for (const path of [database, `${database}-wal`, `${database}-shm`, `${database}-journal`]) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1))
    throw new Error("Unsafe memory database path");
}
if (!lstatSync(database, { throwIfNoEntry: false })) closeSync(openSync(database, "wx", 0o600));
if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink())
  throw new Error("Unsafe knowledge root");
const db = new DatabaseSync(database);
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
const schemaVersion = db.prepare("PRAGMA user_version").get()?.user_version;
if (schemaVersion === 0) {
  db.exec(`BEGIN IMMEDIATE; ${learnedSchema}
    CREATE TABLE reflections(turn_id TEXT PRIMARY KEY, store_id TEXT, outcome TEXT, evidence TEXT, outcome_source TEXT, shown TEXT);
    PRAGMA user_version=1; COMMIT;`);
} else if (schemaVersion !== 1) throw new Error("Unsupported memory database schema");
const journal = new PluginMutationJournal(db);
const store = new LearnedStore(db, { root });
store.repair(); // Restore derived files after process loss; SQLite remains authoritative.
const choices = new Map<MemoryWireTag, ReturnType<(typeof memoryByTag)[string]>>();
const existingMemory = (tag: MemoryWireTag, embedder?: Embedder) => {
  if (embedder) return memoryByTag[tag]({ db, root, embedder });
  const cached = choices.get(tag);
  if (cached) return cached;
  const memory = memoryByTag[tag]({ db, root });
  choices.set(tag, memory);
  return memory;
};
const invalid = () => new PluginRpcError("INVALID_ARGUMENT");
const scopedLesson = (storeId: string, ref: MemoryShown) => {
  const item = store.get(ref.id);
  return Boolean(
    item?.kind === "lesson" &&
    item.storeId === storeId &&
    store.revisions(ref.id).some((r) => r.rev === ref.rev),
  );
};
const requireLessons = (storeId: string, list: readonly MemoryShown[]) => {
  if (!list.every((ref) => scopedLesson(storeId, ref))) throw invalid();
};
const embedding = (runtime: RuntimeContext): Embedder => {
  const embedMany = async (texts: string[]) => {
    runtime.signal.throwIfAborted();
    return (await runtime.host.call("memory.embed", texts)) as unknown as Awaited<
      ReturnType<NonNullable<Embedder["embedMany"]>>
    >;
  };
  return { embedMany, embed: async (text) => (await embedMany([text]))[0] };
};

type WriteArgs = {
  request: Parameters<MemorySlot["write"]>[0];
  context: Parameters<MemorySlot["write"]>[1] & { operationId: string };
};
type ReflectionArgs = {
  row: Parameters<MemorySlot["applyReflection"]>[0];
  output: Parameters<MemorySlot["applyReflection"]>[1];
  options: Parameters<MemorySlot["applyReflection"]>[2];
};
// Every request is validated by the method-specific schema before it reaches the implementation.
const methods: Record<string, RuntimeMethod> = {};
function method<T>(
  name: string,
  run: (
    memory: ReturnType<typeof existingMemory>,
    input: T,
    runtime: RuntimeContext,
    request: RuntimeValue,
  ) => unknown | Promise<unknown>,
) {
  const schema = memoryWireMethods.get(`memory.${name}`)!;
  methods[`memory.${name}`] = {
    args: schema.args,
    result: schema.result,
    async run(raw, runtime) {
      const { tag, input } = raw as { tag: MemoryWireTag; input: T };
      runtime.signal.throwIfAborted();
      return toWire(
        await run(
          existingMemory(
            tag,
            name === "recall" && tag === "learned@3" ? embedding(runtime) : undefined,
          ),
          input,
          runtime,
          raw,
        ),
      );
    },
  };
}
method("describe", (memory) => ({
  id: memory.id,
  version: memory.version,
  capabilities: memory.capabilities,
  snapshot: null,
  includeTimestamps: memory.includeTimestamps,
  stableMemoryTools: memory.stableMemoryTools,
  stableMemoryPrefix: memory.stableMemoryPrefix,
  searchMemory: Boolean(memory.searchMemory),
  shouldReflect: Boolean(memory.shouldReflect),
  reflectionCandidates: Boolean(memory.reflectionCandidates),
  curatePrompt: Boolean(memory.curatePrompt),
}));
method<{ storeId: string }>("repair", (memory, input) => {
  memory.repair(input.storeId);
  return null;
});
method<{ storeId: string }>("recallInputs", (memory, input) => memory.recallInputs(input.storeId));
method<{
  memories: Parameters<MemorySlot["recall"]>[0];
  focus: Parameters<MemorySlot["recall"]>[1];
  all: Parameters<MemorySlot["recall"]>[2];
  context?: Parameters<MemorySlot["recall"]>[3];
}>("recall", (memory, input) =>
  memory.recall(input.memories, input.focus, input.all, input.context),
);
method<{
  query: string;
  corpus: Parameters<NonNullable<MemorySlot["searchMemory"]>>[1];
  options?: Parameters<NonNullable<MemorySlot["searchMemory"]>>[2];
}>("searchMemory", (memory, input) =>
  memory.searchMemory!(input.query, input.corpus, input.options),
);
method<{ storeId: string; focus: string }>("selectLessons", (memory, input) =>
  memory.selectLessons(input.storeId, input.focus),
);
method<{ lessons: Parameters<MemorySlot["lessonBlock"]>[0] }>("lessonBlock", (memory, input) =>
  memory.lessonBlock(input.lessons),
);
method<WriteArgs>("write", (memory, input, _runtime, request) => {
  let after: (() => { renderError?: string }) | undefined;
  const committed = journal.commit(input.context.operationId, request, () => {
    let receipt: string | undefined;
    const result = memory.write(input.request, {
      ...input.context,
      receipt: (record) => (receipt = record),
    });
    after = result.after;
    return toWire({
      content: result.content,
      isError: result.isError,
      record: result.record ?? receipt,
    });
  });
  // A derived file is rendered only after the learned rows and receipt are durably committed.
  const rendered = !committed.replayed && after ? after() : undefined;
  return rendered?.renderError
    ? { ...(committed.value as object), renderError: rendered.renderError }
    : committed.value;
});
method<{ storeId: string; options?: Parameters<NonNullable<MemorySlot["list"]>>[1] }>(
  "list",
  (memory, input) => memory.list!(input.storeId, input.options),
);
method<{ storeId: string; id: string; operationId: string }>(
  "remove",
  (_memory, input, _runtime, request) => {
    const committed = journal.commit(input.operationId, request, () => {
      const item = store.get(input.id);
      if (!item || item.retiredAt || item.storeId !== input.storeId) return false;
      store.retireRows(item.id, "Removed via memory slot");
      return true;
    });
    if (committed.value && !committed.replayed) store.repair(input.storeId);
    return committed.value;
  },
);
method<Parameters<NonNullable<MemorySlot["shouldReflect"]>>[0]>("shouldReflect", (memory, input) =>
  memory.shouldReflect!(input),
);
method<{ storeId: string; focus: string; excludeIds: string[] }>(
  "reflectionCandidates",
  (memory, input) => memory.reflectionCandidates!(input.storeId, input.focus, input.excludeIds),
);
method<Parameters<MemorySlot["reflectionPrompt"]>[0]>("reflectionPrompt", (memory, input) =>
  memory.reflectionPrompt(input),
);
method<{ diagnosis: string; input: Parameters<NonNullable<MemorySlot["curatePrompt"]>>[1] }>(
  "curatePrompt",
  (memory, input) => memory.curatePrompt!(input.diagnosis, input.input),
);
method<{ raw: string }>("parseReflection", (memory, input) => memory.parseReflection(input.raw));
method<{ storeId: string; shown: MemoryShown[] }>("reflectionLessons", (memory, input) => {
  requireLessons(input.storeId, input.shown);
  return memory.reflectionLessons(input.shown);
});
method<ReflectionArgs>("applyReflection", (memory, input, _runtime, request) => {
  const { row, output, options } = input;
  const committed = journal.commit(memoryReflectionOperationId(row.turn_id), request, () => {
    const shown = JSON.parse(row.shown) as MemoryShown[];
    requireLessons(row.store_id, shown);
    requireLessons(row.store_id, options.editableLessons ?? []);
    const permitted = new Set(shown.map((s) => s.id));
    for (const id of options.proposalIds) {
      const proposal = db.prepare("SELECT item_id FROM learned_proposals WHERE id=?").get(id);
      if (proposal && !permitted.has(String(proposal.item_id))) throw invalid();
    }
    const previous = db
      .prepare("SELECT store_id,outcome,outcome_source FROM reflections WHERE turn_id=?")
      .get(row.turn_id);
    if (previous?.store_id && previous.store_id !== row.store_id) throw invalid();
    // A check may have reached the plugin before the reflection did. Retain it if the sent row is still a claim.
    const checked =
      previous && previous.outcome_source !== "claimed" && row.outcome_source === "claimed";
    const current = checked
      ? {
          ...row,
          outcome: String(previous.outcome),
          outcome_source: String(previous.outcome_source),
        }
      : row;
    db.prepare("INSERT OR REPLACE INTO reflections VALUES(?,?,?,?,?,?)").run(
      current.turn_id,
      current.store_id,
      current.outcome,
      current.evidence,
      current.outcome_source,
      current.shown,
    );
    const dropped: string[] = [];
    const changed = memory.applyReflection(current, output, {
      ...options,
      onDrop: (text) => dropped.push(text),
    });
    return { changed, dropped };
  });
  return committed.value;
});
method<{ turnId: string; outcome: string; source: "user" | "verified"; operationId: string }>(
  "verify",
  (memory, input, _runtime, request) => {
    const committed = journal.commit(input.operationId, request, () => {
      const result = memory.verify(input.turnId, input.outcome, input.source);
      if (result.storeId === null) {
        db.prepare(
          "INSERT OR REPLACE INTO reflections(turn_id,outcome,outcome_source) VALUES(?,?,?)",
        ).run(input.turnId, input.outcome, input.source);
      }
      return toWire(result);
    });
    return committed.value;
  },
);
method<{ storeId: string }>("renderLessons", (memory, input) => {
  memory.renderLessons(input.storeId);
  return null;
});
method<{ operationId: string }>("operationStatus", (_memory, input) =>
  journal.status(input.operationId),
);

export const activate = definePlugin({ version: 1, methods, hostMethods: ["memory.embed"] });
