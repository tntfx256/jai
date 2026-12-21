import type {
  ContextPrepareHost,
  ContextRoute,
  ContextSlot,
  ShapeResultItem,
} from "@jai/plugin-api/context";
import { withoutRefContent, type HistoryMessage } from "@jai/plugin-api/history";
import {
  attachmentResponse,
  compactionRequest,
  compactionResponse,
  compactionFailureCodes,
  contextBudgetRequest,
  contextBudgetResponse,
  contextChoice,
  contextDescription,
  contextDrop,
  contextPrepareRequest,
  contextPrepareResult,
  contextShapeRequest,
  ids,
  record,
  retrievalRequest,
  retrievalResponse,
  text,
  texts,
  toolMetadataResponse,
  toWire,
  type WireRecord,
} from "@jai/plugin-api/context-wire";
import type {
  Authority,
  InstalledBinding,
  PluginSupervisor,
  Service,
  ServiceInvocation,
} from "./supervisor.ts";
import type { Method } from "./rpc.ts";
import { PluginRpcError, type Value } from "./wire.ts";

export const contextMethods = new Map<string, Method>([
  ["context.describe", { args: contextChoice, result: contextDescription }],
  ["context.budget", { args: contextBudgetRequest, result: contextBudgetResponse }],
  ["context.shape", { args: contextShapeRequest, result: texts }],
  [
    "context.prepare",
    { args: contextPrepareRequest, result: contextPrepareResult, timeoutMs: 300_000 },
  ],
  ["context.dropChat", { args: contextDrop, result: (value) => value === null }],
]);
export interface ContextAuthority {
  authority: Authority;
  signal?: AbortSignal;
}
interface Scope {
  binding: InstalledBinding;
  chatId: string;
  host: ContextPrepareHost;
  messages: Map<string, HistoryMessage>;
  attachments: Set<string>;
  active: boolean;
  compactionCalls: number;
  compactionBytes: number;
  failure?: unknown;
  failureCode?: (typeof compactionFailureCodes)[number];
}
const denied = () => new PluginRpcError("PERMISSION_DENIED");
const methods = [
  "context.modelCall",
  "context.retrieve",
  "context.loadToolCalls",
  "context.loadAttachmentText",
] as const;
/** Reverse calls are fenced by the initiating invocation's host-owned authority and exact supplied IDs. */
export class ContextHostServices {
  readonly #scopes = new Map<string, Scope>();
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
  register(
    binding: InstalledBinding,
    authority: Authority,
    request: WireRecord,
    host: ContextPrepareHost,
  ) {
    if (authority.chatId !== request.chatId) throw denied();
    const key = this.#key(binding, authority);
    if (this.#scopes.has(key)) throw denied();
    const messages = new Map<string, HistoryMessage>();
    const attachments = new Set<string>();
    for (const raw of request.messages as WireRecord[]) {
      const message = raw as unknown as HistoryMessage;
      if (message.id) messages.set(message.id, message);
      for (const attachment of message.attachments ?? [])
        if (attachment.id) attachments.add(attachment.id);
      for (const part of message.parts ?? [])
        if (part.attachmentId) attachments.add(part.attachmentId);
      for (const own of message.userMessages ?? [])
        for (const part of own.parts ?? [])
          if (part.attachmentId) attachments.add(part.attachmentId);
    }
    const scope: Scope = {
      binding,
      chatId: authority.chatId,
      host,
      messages,
      attachments,
      active: true,
      compactionCalls: 0,
      compactionBytes: 0,
    };
    this.#scopes.set(key, scope);
    const offered = [
      ...(host.modelCall ? [methods[0]] : []),
      ...(host.retrieve ? [methods[1]] : []),
      ...(host.loadToolCalls ? [methods[2]] : []),
      methods[3],
    ];
    // The host's permission set is authoritative. A callback's presence does not widen it.
    const permissions = new Set(offered.filter((method) => authority.permissions.has(method)));
    return {
      scope,
      authority: { ...authority, permissions },
      close: () => {
        scope.active = false;
        this.#scopes.delete(key);
      },
    };
  }
  #scope(binding: InstalledBinding, authority: Authority, name: string): Scope {
    const scope = this.#scopes.get(this.#key(binding, authority));
    if (
      !scope?.active ||
      !authority.permissions.has(name) ||
      scope.chatId !== authority.chatId ||
      scope.binding.principal !== binding.principal ||
      scope.binding.sha256 !== binding.sha256 ||
      scope.binding.id !== binding.id
    )
      throw denied();
    return scope;
  }
  services(): ReadonlyMap<string, Service> {
    const make = (
      name: string,
      args: Method["args"],
      result: Method["result"],
      operation: (scope: Scope, value: Value, invocation: ServiceInvocation) => Promise<Value>,
    ): Service => ({
      args,
      result,
      allowed: (binding, authority) => {
        try {
          this.#scope(binding, authority, name);
          return true;
        } catch {
          return false;
        }
      },
      run: async (value, invocation, authority, binding) => {
        invocation.check();
        const scope = this.#scope(binding, authority, name);
        const output = await operation(scope, value, invocation);
        invocation.check();
        this.#scope(binding, authority, name);
        return output;
      },
    });
    return new Map([
      [
        methods[0],
        make(
          methods[0],
          compactionRequest,
          compactionResponse,
          async (scope, value, invocation): Promise<Value> => {
            if (scope.failureCode) return { status: "failed", code: scope.failureCode };
            if (
              !scope.host.modelCall ||
              ++scope.compactionCalls > 128 ||
              (scope.compactionBytes += Buffer.byteLength(JSON.stringify(value))) > 8 * 1024 * 1024
            )
              throw denied();
            invocation.check();
            try {
              return {
                status: "ok",
                text: await scope.host.modelCall(
                  value as unknown as Parameters<NonNullable<ContextPrepareHost["modelCall"]>>[0],
                  invocation.signal,
                ),
              };
            } catch (error) {
              const code =
                (error as { code?: unknown; name?: unknown })?.name === "AbortError"
                  ? "CANCELLED"
                  : (error as { code?: unknown })?.code;
              if (!compactionFailureCodes.includes(code as (typeof compactionFailureCodes)[number]))
                throw error;
              // The original provider error never crosses the process boundary. Core owns its route metadata and failover decision.
              scope.failure = error;
              scope.failureCode = code as (typeof compactionFailureCodes)[number];
              return { status: "failed", code: scope.failureCode };
            }
          },
        ),
      ],
      [
        methods[1],
        make(methods[1], retrievalRequest, retrievalResponse, async (scope, value, invocation) => {
          if (!scope.host.retrieve) throw denied();
          const request = value as WireRecord;
          if (
            scope.chatId !== request.chatId ||
            (request.excludeIds as string[]).some((id) => !scope.messages.has(id))
          )
            throw denied();
          const messages = (request.messages as WireRecord[]).map((item) => {
            const original = scope.messages.get(String(item.id));
            if (!original) throw denied();
            return withoutRefContent(original);
          });
          // Hydrate only attachment text belonging to the approved records, not arbitrary plugin-supplied content.
          const missing = [
            ...new Set(
              messages.flatMap((message) =>
                (message.attachments ?? [])
                  .filter((a) => a.id && !a.extractedText)
                  .map((a) => a.id!),
              ),
            ),
          ];
          const hydrated: Record<string, string> = {};
          for (let offset = 0; offset < missing.length; offset += 128) {
            invocation.check();
            Object.assign(
              hydrated,
              await scope.host.loadAttachmentText(missing.slice(offset, offset + 128)),
            );
          }
          const safeMessages = messages.map((message) => ({
            ...message,
            ...(message.attachments
              ? {
                  attachments: message.attachments.map((a) =>
                    a.id && typeof hydrated[a.id] === "string"
                      ? { ...a, extractedText: hydrated[a.id] }
                      : a,
                  ),
                }
              : {}),
          }));
          invocation.check();
          const result = await scope.host.retrieve({
            chatId: scope.chatId,
            messages: safeMessages,
            focus: String(request.focus),
            excludeIds: request.excludeIds as string[],
          });
          const output = toWire(result);
          if (!retrievalResponse(output)) throw denied();
          // Retrieval is already Core's chat-scoped source. IDs must still belong to the approved history.
          if (
            (output as WireRecord).messages instanceof Array &&
            ((output as WireRecord).messages as WireRecord[]).some(
              (item) => item.id !== undefined && !scope.messages.has(String(item.id)),
            )
          )
            throw denied();
          return output;
        }),
      ],
      [
        methods[2],
        make(methods[2], ids, toolMetadataResponse, async (scope, value, invocation) => {
          if (
            !scope.host.loadToolCalls ||
            (value as string[]).some((id) => !scope.messages.has(id))
          )
            throw denied();
          const wanted = new Set(value as string[]);
          invocation.check();
          const loaded = await scope.host.loadToolCalls(value as string[]);
          const metadata = loaded.map((item) => {
            if (
              !record(item) ||
              !text(item.messageId) ||
              !wanted.has(item.messageId) ||
              !text(item.name)
            )
              throw denied();
            return {
              messageId: item.messageId,
              name: item.name,
              arguments: item.arguments,
              status: item.status,
              fields: item.fields,
            };
          });
          return toWire(metadata);
        }),
      ],
      [
        methods[3],
        make(methods[3], ids, attachmentResponse, async (scope, value, invocation) => {
          const requested = value as string[];
          if (requested.some((id) => !scope.attachments.has(id))) throw denied();
          invocation.check();
          const loaded = await scope.host.loadAttachmentText(requested);
          return toWire(
            Object.fromEntries(
              requested.flatMap((id) => (typeof loaded[id] === "string" ? [[id, loaded[id]]] : [])),
            ),
          );
        }),
      ],
    ]);
  }
}

/** Acquire every call against the exact installed artifact. No stale proxy can use its replacement. */
export async function contextProxy(options: {
  supervisor: PluginSupervisor;
  binding: InstalledBinding;
  tag: string;
  services: ContextHostServices;
  hostAuthority: Authority;
  authorityFor(chatId: string): ContextAuthority;
  authorityForDeletion?(chatId: string): ContextAuthority;
}): Promise<ContextSlot> {
  const { supervisor, binding, tag, services, hostAuthority } = options;
  const call = async (
    method: string,
    args: Value,
    authority = hostAuthority,
    signal?: AbortSignal,
  ) => {
    const lease = supervisor.acquire(binding.id, binding);
    try {
      return await lease.call(method, args, authority, { signal });
    } finally {
      lease.release();
    }
  };
  const description = await call("context.describe", { tag });
  if (
    !contextDescription(description) ||
    !record(description) ||
    !record(description.records) ||
    `${description.id}@${description.version}` !== tag
  )
    throw denied();
  const shapeResults = async (items: readonly ShapeResultItem[]) => {
    const results: string[] = [];
    for (let offset = 0; offset < items.length; offset += 128) {
      const slice = items.slice(offset, offset + 128);
      const shaped = await call("context.shape", toWire({ tag, items: slice }));
      if (!texts(shaped) || shaped.length !== slice.length) throw denied();
      results.push(...shaped);
    }
    return results;
  };
  // Core uses the supplied batch shaper, never this synchronous fallback, on the remote branch.
  const shapeResult = (value: string) => value;
  return {
    id: String(description.id),
    version: Number(description.version),
    label: String(description.label),
    hint: String(description.hint),
    ...(typeof description.resultChars === "number"
      ? { resultChars: description.resultChars }
      : {}),
    records: {
      share: description.records.share === null ? Infinity : Number(description.records.share),
      keepLabels: Boolean(description.records.keepLabels),
    },
    retriesRefused: Boolean(description.retriesRefused),
    shapeResult,
    shapeResults,
    async budget(route: ContextRoute) {
      const info = await call("context.budget", toWire({ tag, route }));
      if (!contextBudgetResponse(info)) throw denied();
      if (!record(info)) return null;
      return {
        soft: Number(info.soft),
        hard: info.hard === null ? Infinity : Number(info.hard),
        maskInTurn: Boolean(info.maskInTurn),
        ...(typeof info.resultChars === "number" ? { resultChars: info.resultChars } : {}),
        shapeResult,
        shapeResults,
      };
    },
    createManager() {
      throw new Error("Installed Context uses process prepare");
    },
    async prepare(chatId, input, host) {
      const request = toWire(input);
      if (!record(request) || request.chatId !== chatId || !Array.isArray(request.messages))
        throw denied();
      const { authority, signal } = options.authorityFor(chatId);
      const scoped = services.register(binding, authority, request, host);
      try {
        const flags = {
          modelCall: scoped.authority.permissions.has(methods[0]),
          retrieve: scoped.authority.permissions.has(methods[1]),
          loadToolCalls: scoped.authority.permissions.has(methods[2]),
        };
        const result = await call(
          "context.prepare",
          toWire({ tag, request, services: flags }),
          scoped.authority,
          signal,
        );
        if (scoped.scope.failureCode) throw scoped.scope.failure;
        if (!contextPrepareResult(result) || !record(result)) throw denied();
        // Core materializes returned attachment IDs; never accept IDs outside the invocation's approved history.
        for (const message of result.messages as WireRecord[])
          for (const part of (message.parts ?? []) as WireRecord[]) {
            if (
              part.attachmentId !== undefined &&
              (!text(part.attachmentId) || !scoped.scope.attachments.has(part.attachmentId))
            )
              throw denied();
          }
        for (const key of ["compactedThrough", "recordsFrom"])
          if (result[key] != null && !scoped.scope.messages.has(String(result[key])))
            throw denied();
        supervisor.recordUse(binding, scoped.authority, "context.prepare", result);
        return result;
      } catch (error) {
        if (scoped.scope.failureCode) throw scoped.scope.failure;
        throw error;
      } finally {
        scoped.close();
      }
    },
    async dropChat(chatId) {
      const { authority, signal } = (options.authorityForDeletion ?? options.authorityFor)(chatId);
      await call("context.dropChat", { tag, chatId }, authority, signal);
    },
  };
}
