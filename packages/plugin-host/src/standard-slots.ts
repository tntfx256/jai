import type { ChatEngine, PluginInvocation } from "@jai/engine";
import type { JaiPluginManifest } from "@jai/plugin-api/marketplace";
import { PERSONAL_STORE, type Embedder } from "@jai/plugin-api/memory";
import { memoryChoice } from "@jai/plugin-api/memory-wire";
import { ContextHostServices, contextMethods, contextProxy } from "./context-proxy.ts";
import { loggerMethods, loggerProxy } from "./logger-proxy.ts";
import { MemoryEmbeddingServices, memoryMethods, memoryProxy } from "./memory-proxy.ts";
import { RemoteMutationJournal } from "./mutation-journal.ts";
import { DiscoveryScopes } from "./instruction-scopes.ts";
import {
  acquireSlotInvocation,
  createInstructionsProxy,
  createRouterProxy,
  createSkillsProxy,
  INSTRUCTIONS_METHODS,
  ROUTER_METHODS,
  SKILLS_METHODS,
  type SlotInvocation,
} from "./slot-proxies.ts";
import type { PluginContribution } from "./core-registry.ts";
import type { Authority, InstalledBinding, PluginSupervisor, Service } from "./supervisor.ts";
import type { Method } from "./rpc.ts";
import { PluginRpcError } from "./wire.ts";

const denied = () => new PluginRpcError("PERMISSION_DENIED");
const hostAuthority: Authority = {
  chatId: "host",
  ownerChatId: "host",
  turnId: "host",
  permissions: new Set(),
};
const scopeAuthority = (
  scope: PluginInvocation,
  permissions: readonly string[] = [],
): Authority => ({
  chatId: scope.chatId,
  ownerChatId: scope.chatId,
  turnId: scope.turnId,
  permissions: new Set(permissions),
});

/** Standard Core slot adapters. All reverse services remain scoped to host-created invocations. */
export class StandardSlots {
  readonly #engine: ChatEngine;
  readonly #embedder?: Embedder;
  readonly #context = new ContextHostServices();
  readonly #instructions = new DiscoveryScopes();
  readonly #memory = new MemoryEmbeddingServices();
  readonly #journal: RemoteMutationJournal;
  constructor(engine: ChatEngine, embedder?: Embedder) {
    this.#engine = engine;
    this.#embedder = embedder;
    this.#journal = new RemoteMutationJournal(engine.db);
  }
  outbound(manifest: JaiPluginManifest): ReadonlyMap<string, Method> {
    const methods = new Map<string, Method>();
    const byKind = {
      context: contextMethods,
      router: ROUTER_METHODS,
      skills: SKILLS_METHODS,
      instructions: INSTRUCTIONS_METHODS,
      logs: loggerMethods,
      memory: memoryMethods,
    };
    for (const kind of manifest.kinds)
      if (Object.hasOwn(byKind, kind))
        for (const [name, method] of byKind[kind as keyof typeof byKind]) methods.set(name, method);
    return methods;
  }
  services(manifest: JaiPluginManifest): ReadonlyMap<string, Service> {
    const services = new Map<string, Service>();
    if (manifest.kinds.includes("context"))
      for (const [name, service] of this.#context.services()) services.set(name, service);
    if (manifest.kinds.includes("instructions"))
      for (const [name, service] of this.#instructions.services()) services.set(name, service);
    if (manifest.kinds.includes("memory"))
      for (const [name, service] of this.#memory.services()) services.set(name, service);
    return services;
  }
  async prepare(
    supervisor: PluginSupervisor,
    binding: InstalledBinding,
    manifest: JaiPluginManifest,
  ): Promise<PluginContribution> {
    const slots: NonNullable<PluginContribution["slots"]> = {};
    const invocations = new WeakMap<PluginInvocation, SlotInvocation>();
    const invocation = (method: string): SlotInvocation => {
      const scope = this.#engine.currentPluginInvocation();
      if (!scope) {
        if (
          ![
            "skills.describe",
            "skills.select",
            "instructions.discover",
            "instructions.place",
          ].includes(method)
        )
          throw denied();
        return acquireSlotInvocation(supervisor, binding, hostAuthority);
      }
      const previous = invocations.get(scope);
      if (previous) return previous;
      const active = {
        ...acquireSlotInvocation(supervisor, binding, scopeAuthority(scope), scope.signal),
        releaseAfterCall: false,
      };
      try {
        this.#engine.onPluginInvocationEnd(() => active.lease.release());
      } catch (error) {
        active.lease.release();
        throw error;
      }
      invocations.set(scope, active);
      return active;
    };
    for (const choice of manifest.choices) {
      const tag = choice.tag;
      switch (choice.kind) {
        case "context": {
          const slot = await contextProxy({
            supervisor,
            binding,
            tag,
            services: this.#context,
            hostAuthority,
            authorityFor: (chatId) => {
              const scope = this.#engine.currentPluginInvocation();
              if (!scope || scope.chatId !== chatId) throw denied();
              return {
                authority: scopeAuthority(scope, [
                  "context.modelCall",
                  "context.retrieve",
                  "context.loadToolCalls",
                  "context.loadAttachmentText",
                ]),
                signal: scope.signal,
              };
            },
            authorityForDeletion: (chatId) => ({
              authority: { ...hostAuthority, chatId, ownerChatId: chatId },
            }),
          });
          slots.context = { ...slots.context, [tag]: slot };
          break;
        }
        case "router":
          slots.router = { ...slots.router, [tag]: createRouterProxy(tag, invocation) };
          break;
        case "skills": {
          const has = (id: string) => manifest.operations.some((op) => op.id === id);
          const slot = await createSkillsProxy(tag, invocation, {
            search: has("skill.search"),
            write: has("skill.write"),
          });
          slots.skills = { ...slots.skills, [tag]: slot };
          break;
        }
        case "instructions":
          slots.instructions = {
            ...slots.instructions,
            [tag]: createInstructionsProxy(tag, invocation, this.#instructions),
          };
          break;
        case "logs": {
          if (tag !== "file@1") throw denied();
          slots.logs = {
            ...slots.logs,
            [tag]: loggerProxy({
              supervisor,
              binding,
              hostAuthority,
              authorityFor: (chatId) => {
                const scope = this.#engine.currentPluginInvocation();
                if (scope) {
                  if (scope.chatId !== chatId && scope.workspaceChatId !== chatId) throw denied();
                  return { ...scopeAuthority(scope), chatId };
                }
                return { ...hostAuthority, chatId, ownerChatId: chatId };
              },
            }),
          };
          break;
        }
        case "memory": {
          if (!memoryChoice(tag)) throw denied();
          const slot = await memoryProxy({
            supervisor,
            binding,
            tag,
            journal: this.#journal,
            services: this.#memory,
            embedder: this.#embedder,
            hostAuthority,
            authorityFor: ({ method, storeId, turnId }) => {
              if (storeId !== undefined && storeId !== PERSONAL_STORE) return undefined;
              const active = this.#engine.currentPluginInvocation();
              if (active) {
                if (turnId && active.turnId !== turnId) return undefined;
                return {
                  authority: scopeAuthority(active, ["memory.embed"]),
                  signal: active.signal,
                };
              }
              if (
                ![
                  "memory.repair",
                  "memory.list",
                  "memory.remove",
                  "memory.renderLessons",
                  "memory.recallInputs",
                  "memory.verify",
                  "memory.operationStatus",
                ].includes(method)
              )
                return undefined;
              if (turnId) {
                const row = this.#engine.db
                  .prepare("SELECT chat_id FROM reflections WHERE turn_id=?")
                  .get(turnId);
                if (!row) return undefined;
                const chatId = String(row.chat_id);
                return { authority: { ...hostAuthority, chatId, ownerChatId: chatId, turnId } };
              }
              return { authority: hostAuthority };
            },
          });
          slots.memory = { ...slots.memory, [tag]: () => slot };
          break;
        }
      }
    }
    return { slots };
  }
}
