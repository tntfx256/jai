import { randomUUID } from "node:crypto";
import type {
  Embedder,
  MemorySlot,
  MemoryMutationStatus,
  MemoryWriteContext,
  MemoryWriteRequest,
} from "@jai/plugin-api/memory";
import { PERSONAL_STORE, memoryReflectionOperationId } from "@jai/plugin-api/memory";
import {
  memoryWireMethods,
  embedRequest,
  embedResult,
  rowToWire,
  type MemoryWireTag,
} from "@jai/plugin-api/memory-wire";
import { toWire } from "@jai/plugin-api/wire-dto";
import type { RecallCandidate, RecallScorer } from "@jai/plugin-api/recall";
import { RemoteMutationJournal, type MutationStatus } from "./mutation-journal.ts";
import type { Authority, InstalledBinding, PluginSupervisor, Service } from "./supervisor.ts";
import type { Method } from "./rpc.ts";
import { PluginRpcError, type Value } from "./wire.ts";

export const memoryMethods: ReadonlyMap<string, Method> = memoryWireMethods;
const denied = () => new PluginRpcError("PERMISSION_DENIED");
const unavailable = () => new PluginRpcError("CAPABILITY_UNAVAILABLE");
export interface MemoryAuthority {
  authority: Authority;
  signal?: AbortSignal;
}
export interface MemoryAuthorityRequest {
  method: string;
  storeId?: string;
  turnId?: string;
}
interface EmbeddingScope {
  remaining: Map<string, number>;
  embedder: Embedder;
  active: boolean;
}
/** Reverse embedding accepts only text from the current Core-selected recall corpus and focus. */
export class MemoryEmbeddingServices {
  readonly #scopes = new Map<string, EmbeddingScope>();
  #key(binding: InstalledBinding, authority: Authority) {
    return JSON.stringify([
      binding.id,
      binding.principal,
      binding.sha256,
      authority.chatId,
      authority.ownerChatId,
      authority.turnId,
    ]);
  }
  register(binding: InstalledBinding, authority: Authority, texts: string[], embedder: Embedder) {
    const key = this.#key(binding, authority);
    if (this.#scopes.has(key)) throw denied();
    const remaining = new Map<string, number>();
    for (const text of texts) remaining.set(text, (remaining.get(text) ?? 0) + 1);
    const scope = { remaining, embedder, active: true };
    this.#scopes.set(key, scope);
    return () => {
      scope.active = false;
      this.#scopes.delete(key);
    };
  }
  services(): ReadonlyMap<string, Service> {
    const scopeFor = (binding: InstalledBinding, authority: Authority) =>
      this.#scopes.get(this.#key(binding, authority));
    return new Map([
      [
        "memory.embed",
        {
          args: embedRequest,
          result: embedResult,
          allowed: (binding, authority) =>
            Boolean(
              scopeFor(binding, authority)?.active && authority.permissions.has("memory.embed"),
            ),
          run: async (raw, invocation, authority, binding) => {
            invocation.check();
            const scope = scopeFor(binding, authority);
            if (!scope?.active) throw denied();
            const texts = raw as string[];
            const charged = new Map<string, number>();
            for (const text of texts) charged.set(text, (charged.get(text) ?? 0) + 1);
            for (const [text, count] of charged)
              if ((scope.remaining.get(text) ?? 0) < count) throw denied();
            for (const [text, count] of charged)
              scope.remaining.set(text, scope.remaining.get(text)! - count);
            const result = scope.embedder.embedMany
              ? await scope.embedder.embedMany(texts)
              : await Promise.all(texts.map((text) => scope.embedder.embed(text)));
            invocation.check();
            if (!scope.active || result.length !== texts.length) throw denied();
            return toWire(result);
          },
        },
      ],
    ]);
  }
}
interface Description {
  id: string;
  version: number;
  capabilities: MemorySlot["capabilities"];
  snapshot: null;
  includeTimestamps?: boolean;
  stableMemoryTools?: boolean;
  stableMemoryPrefix?: boolean;
  searchMemory: boolean;
  shouldReflect: boolean;
  reflectionCandidates: boolean;
  curatePrompt: boolean;
}
export async function memoryProxy({
  supervisor,
  binding,
  tag,
  journal,
  services,
  embedder,
  hostAuthority,
  authorityFor,
}: {
  supervisor: PluginSupervisor;
  binding: InstalledBinding;
  tag: MemoryWireTag;
  journal: RemoteMutationJournal;
  services: MemoryEmbeddingServices;
  embedder?: Embedder;
  hostAuthority: Authority;
  authorityFor: (request: MemoryAuthorityRequest) => MemoryAuthority | undefined;
}): Promise<MemorySlot> {
  const request = (input: unknown) => toWire({ tag, input });
  const scope = (method: string, storeId?: string, turnId?: string) => {
    const result = authorityFor({ method, storeId, turnId });
    if (!result || (turnId && result.authority.turnId !== turnId)) throw denied();
    result.signal?.throwIfAborted();
    return result;
  };
  const call = async (method: string, value: Value, allowed: MemoryAuthority) => {
    const lease = supervisor.acquire(binding.id, binding);
    try {
      return await lease.call(method, value, allowed.authority, { signal: allowed.signal });
    } finally {
      lease.release();
    }
  };
  async function read<T>(
    name: string,
    input: unknown,
    storeId?: string,
    turnId?: string,
  ): Promise<T> {
    const method = `memory.${name}`;
    return (await call(method, request(input), scope(method, storeId, turnId))) as unknown as T;
  }
  const lookup = async (operationId: string, allowed: MemoryAuthority): Promise<MutationStatus> => {
    return (await call(
      "memory.operationStatus",
      request({ operationId }),
      allowed,
    )) as unknown as MutationStatus;
  };
  async function mutate<T>(
    name: string,
    input: unknown,
    operationId: string,
    storeId?: string,
    turnId?: string,
  ): Promise<T> {
    const method = `memory.${name}`;
    const allowed = scope(method, storeId, turnId);
    const body = request(input);
    if (!memoryMethods.get(method)?.args(body)) throw new PluginRpcError("INVALID_ARGUMENT");
    const result = await journal.run(
      binding,
      operationId,
      body,
      () => call(method, body, allowed),
      () => lookup(operationId, allowed),
    );
    if (!memoryMethods.get(method)?.result(result)) throw new PluginRpcError("OUTCOME_UNKNOWN");
    if (method === "memory.write") supervisor.recordUse(binding, allowed.authority, method, result);
    return result as unknown as T;
  }
  const status = async (operationId: string): Promise<MemoryMutationStatus> => {
    // A receipt can only be recovered for this exact verified package and a Core-owned intent.
    const turnId = operationId.startsWith("reflection:")
      ? operationId.slice("reflection:".length)
      : undefined;
    const allowed = scope("memory.operationStatus", undefined, turnId);
    return await journal.resolve(binding, operationId, () => lookup(operationId, allowed));
  };
  const description = (await call("memory.describe", request({}), {
    authority: hostAuthority,
  })) as unknown as Description;
  if (`${description.id}@${description.version}` !== tag || description.snapshot !== null)
    throw unavailable();
  const recall: RecallScorer = async (memories, focus, all, context) => {
    const method = "memory.recall";
    const allowed = scope(method, PERSONAL_STORE);
    const query = Array.isArray(focus) ? focus.join(" ") : focus;
    const mayEmbed =
      tag === "learned@3" && embedder && allowed.authority.permissions.has("memory.embed");
    const close = mayEmbed
      ? services.register(
          binding,
          allowed.authority,
          [query, ...memories.map((m) => `${m.name}: ${m.text}`)],
          embedder,
        )
      : undefined;
    try {
      const values = (await call(
        method,
        request({ memories, focus, all, context }),
        allowed,
      )) as unknown as (RecallCandidate & { score: number })[];
      const originals = new Map(memories.map((m) => [m.source, m]));
      const seen = new Set<string>();
      const hits = values.map((hit) => {
        const original = originals.get(hit.source);
        if (!original || seen.has(hit.source)) throw new PluginRpcError("INVALID_ARGUMENT");
        seen.add(hit.source);
        return { ...original, score: hit.score };
      });
      supervisor.recordUse(binding, allowed.authority, method, toWire(hits));
      return hits;
    } finally {
      close?.();
    }
  };
  const slot: MemorySlot = {
    id: description.id,
    version: description.version,
    capabilities: description.capabilities,
    snapshot: null,
    includeTimestamps: description.includeTimestamps,
    stableMemoryTools: description.stableMemoryTools,
    stableMemoryPrefix: description.stableMemoryPrefix,
    operationStatus: status,
    repair: async (storeId = PERSONAL_STORE) => {
      await read("repair", { storeId }, storeId);
    },
    recallInputs: (storeId) => read("recallInputs", { storeId }, storeId),
    recall,
    ...(description.searchMemory
      ? {
          searchMemory: async (query, corpus, options) => {
            const results = await read<{ key: number; score: number }[]>(
              "searchMemory",
              { query, corpus, options },
              PERSONAL_STORE,
            );
            if (
              results.some((r) => r.key >= corpus.length) ||
              new Set(results.map((r) => r.key)).size !== results.length
            )
              throw new PluginRpcError("INVALID_ARGUMENT");
            return results;
          },
        }
      : {}),
    selectLessons: (storeId, focus) => read("selectLessons", { storeId, focus }, storeId),
    lessonBlock: (lessons) => read("lessonBlock", { lessons }, PERSONAL_STORE),
    write: (input: MemoryWriteRequest, context: MemoryWriteContext) => {
      const { storeId, turnId, handWritten, operationId } = context;
      if (!operationId) return Promise.reject(new PluginRpcError("INVALID_ARGUMENT"));
      return mutate(
        "write",
        { request: input, context: { storeId, turnId, handWritten, operationId } },
        operationId,
        storeId,
        turnId ?? undefined,
      );
    },
    list: (storeId, options) => read("list", { storeId, options }, storeId),
    remove: (storeId, id) => {
      const operationId = `remove:${randomUUID()}`;
      return mutate("remove", { storeId, id, operationId }, operationId, storeId);
    },
    ...(description.shouldReflect
      ? { shouldReflect: (value) => read<boolean>("shouldReflect", value, PERSONAL_STORE) }
      : {}),
    ...(description.reflectionCandidates
      ? {
          reflectionCandidates: (storeId, focus, excludeIds) =>
            read("reflectionCandidates", { storeId, focus, excludeIds }, storeId),
        }
      : {}),
    reflectionPrompt: (input) => read("reflectionPrompt", input, PERSONAL_STORE),
    ...(description.curatePrompt
      ? {
          curatePrompt: (diagnosis, input) =>
            read("curatePrompt", { diagnosis, input }, PERSONAL_STORE),
        }
      : {}),
    parseReflection: (raw) => read("parseReflection", { raw }, PERSONAL_STORE),
    reflectionLessons: (shown, storeId = PERSONAL_STORE) =>
      read("reflectionLessons", { storeId, shown }, storeId),
    applyReflection: (row, output, options) => {
      const { labels, reply, promptedOutcome, proposalIds, editableLessons } = options;
      return mutate(
        "applyReflection",
        {
          row: rowToWire(row),
          output,
          options: { labels, reply, promptedOutcome, proposalIds, editableLessons },
        },
        memoryReflectionOperationId(row.turn_id),
        row.store_id,
        row.turn_id,
      );
    },
    verify: (turnId, outcome, source, operationId) => {
      if (!operationId) return Promise.reject(new PluginRpcError("INVALID_ARGUMENT"));
      return mutate(
        "verify",
        { turnId, outcome, source, operationId },
        operationId,
        undefined,
        turnId,
      );
    },
    renderLessons: async (storeId) => {
      await read("renderLessons", { storeId }, storeId);
    },
  };
  return slot;
}
