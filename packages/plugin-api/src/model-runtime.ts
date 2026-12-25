import { randomUUID } from "node:crypto";
import type { PluginRuntime, RuntimeContext } from "./runtime.ts";
import type { ProviderPlugin, RunRequest, ToolHost, RouteQuota, WireEvent } from "./contracts.ts";
import {
  ContextExhaustedError,
  OutputLimitError,
  type ModelSession,
  type RetryOptions,
  type RoundCall,
  type RoundResult,
  type MaskOptions,
} from "./model-session.ts";
import {
  dto,
  object,
  providerMethods,
  ERROR_CODES,
  type ErrorDTO,
  type OpenDTO,
  type JSONObject,
} from "./model-wire.ts";
import { type Value, PluginRpcError } from "./wire-value.ts";

/** A provider may read a key only through the host capability granted to the actual invocation. */
export type ProviderFactory = (
  context: RuntimeContext,
) => ProviderPlugin<ModelSession, RetryOptions>;
type Session = {
  session: ModelSession;
  controller: AbortController;
  busy: boolean;
  emit?: OrderedEvents;
  context?: RuntimeContext;
  commit?: () => void | Promise<void>;
  routeModel: string;
};
const MAX_SESSIONS = 32;
const MAX_PENDING_EVENTS = 1024;
const MAX_PENDING_BYTES = 8 * 1024 * 1024;

/** Adapters report synchronous text callbacks. This bounded queue serializes acknowledgments without buffering an entire reply. */
class OrderedEvents {
  #tail: Promise<void> = Promise.resolve();
  #pending = 0;
  #bytes = 0;
  #failed: unknown;
  readonly #context: RuntimeContext;
  readonly #stop: AbortController;
  constructor(context: RuntimeContext, stop: AbortController) {
    this.#context = context;
    this.#stop = stop;
  }
  push(value: unknown): void {
    if (this.#failed || this.#stop.signal.aborted) return;
    let event: Value;
    try {
      event = dto(value);
    } catch (error) {
      this.#failed = error;
      this.#stop.abort();
      return;
    }
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (++this.#pending > MAX_PENDING_EVENTS || (this.#bytes += bytes) > MAX_PENDING_BYTES) {
      this.#failed = new PluginRpcError("BUSY");
      this.#stop.abort();
      return;
    }
    this.#tail = this.#tail.then(async () => {
      try {
        if (!this.#failed) await this.#context.emit(event);
      } catch (error) {
        this.#failed = error;
        this.#stop.abort();
      } finally {
        this.#pending--;
        this.#bytes -= bytes;
      }
    });
  }
  async flush(): Promise<void> {
    await this.#tail;
    if (this.#failed) throw this.#failed;
  }
}
const alive = (signal: AbortSignal, controller: AbortController): (() => void) => {
  const cancel = () => controller.abort();
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  return () => signal.removeEventListener("abort", cancel);
};
const nonnegative = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;
function failure(error: unknown, current?: Session): ErrorDTO {
  // Never serialize exception text, stack, request body, or credentials from the provider.
  if (error instanceof OutputLimitError) {
    const continuation = error.continuation;
    if (current && continuation && (continuation.commit || current.session.commitContinuation)) {
      current.commit = continuation.commit ?? (() => current.session.commitContinuation!());
      return {
        kind: "outputLimit",
        usage: error.usage,
        continuation: { chars: continuation.chars, includesText: continuation.includesText },
      };
    }
    return { kind: "outputLimit", usage: error.usage };
  }
  if (error instanceof ContextExhaustedError)
    return {
      kind: "context",
      requestTokens: error.requestTokens,
      beforeAnyWork: error.beforeAnyWork,
    };
  const e = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  return {
    kind: "provider",
    code: typeof e.code === "string" && ERROR_CODES.has(e.code) ? e.code : undefined,
    transient:
      e.transient === true ||
      (error instanceof TypeError && /fetch failed|terminated|network|socket/i.test(error.message)),
    status: nonnegative(e.status) && e.status <= 599 ? e.status : undefined,
    resetSeconds: nonnegative(e.resetSeconds) ? e.resetSeconds : undefined,
    retryAt: nonnegative(e.retryAt) ? e.retryAt : undefined,
    scope:
      e.scope === "account" ||
      e.scope === "route" ||
      (typeof e.scope === "string" && e.scope === current?.routeModel)
        ? e.scope
        : undefined,
    quotaInfo: typeof e.quotaInfo === "boolean" ? e.quotaInfo : undefined,
    emptyReply: e.emptyReply === true || undefined,
  };
}
const okay = (value: unknown) => dto({ ok: true, value: value ?? null });
const failed = (error: unknown, current?: Session) =>
  dto({ ok: false, error: failure(error, current) });

/**
 * The part of a model plugin that runs inside its process: it answers JAI's calls from a ProviderPlugin. No SQL handles, model
 * callback closures or live objects cross the process boundary.
 *
 * Needed of the plugin: `routes` and `openSession`, and of the session `send`, `results` and, when there is something to clean
 * up, `close`. Everything else is optional, and JAI gets "unavailable" for a call the plugin does not have.
 */
export function providerRuntime(
  create: ProviderFactory,
  hostMethods: PluginRuntime["hostMethods"],
): PluginRuntime {
  const sessions = new Map<string, Session>();
  let opening = 0;
  const handlers: Record<string, (args: JSONObject, ctx: RuntimeContext) => Promise<Value>> = {};
  const find = (id: unknown) => {
    const current = sessions.get(String(id));
    if (!current) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    return current;
  };
  const method = (
    name: string,
    run: (args: JSONObject, ctx: RuntimeContext) => unknown | Promise<unknown>,
  ) => {
    handlers[name] = async (args, ctx) => {
      try {
        return okay(await run(args, ctx));
      } catch (error) {
        return failed(error);
      }
    };
  };
  const session = (
    name: string,
    run: (current: Session, args: JSONObject, ctx: RuntimeContext) => unknown | Promise<unknown>,
  ) => {
    handlers[name] = async (args, ctx) => {
      let current: Session | undefined;
      let unlink: (() => void) | undefined;
      let acquired = false;
      try {
        current = find(args.id);
        if (current.busy) throw new PluginRpcError("BUSY");
        current.busy = acquired = true;
        if (name !== "provider.close") {
          current.controller.signal.throwIfAborted();
          unlink = alive(ctx.signal, current.controller);
        }
        current.emit = new OrderedEvents(ctx, current.controller);
        current.context = ctx;
        try {
          return okay(await run(current, args, ctx));
        } finally {
          await current.emit.flush();
          ctx.signal.throwIfAborted();
        }
      } catch (error) {
        return failed(error, current);
      } finally {
        unlink?.();
        if (acquired && current) {
          current.emit = undefined;
          current.context = undefined;
          current.busy = false;
          if (name !== "provider.close" && current.controller.signal.aborted) {
            sessions.delete(String(args.id));
            await Promise.resolve(current.session.close?.()).catch(() => {});
          }
        }
      }
    };
  };
  method("provider.routes", async (args, ctx) =>
    create(ctx).routes({
      pinned: typeof args.pinned === "string" ? args.pinned : undefined,
      timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
      signal: ctx.signal,
    }),
  );
  handlers["provider.open"] = async (args, ctx) => {
    if (sessions.size + opening >= MAX_SESSIONS) return failed(new PluginRpcError("BUSY"));
    opening++;
    const controller = new AbortController();
    const unlink = alive(ctx.signal, controller);
    const events = new OrderedEvents(ctx, controller);
    const {
      route,
      messages,
      definitions,
      systemChannel,
      userTurn,
      chatPick,
      cacheKey,
      retryRateLimits,
      trace,
    } = args as unknown as OpenDTO;
    let current: Session | undefined;
    let opened: ModelSession | undefined;
    try {
      const activeContext = () => {
        const active = current ? current.context : ctx;
        if (!active) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
        return active;
      };
      const plugin = create({
        signal: controller.signal,
        host: { call: (name, value) => activeContext().host.call(name, value) },
        emit: (value) => activeContext().emit(value),
      });
      if (!plugin.openSession) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
      // The engine alone executes tool calls; a session only needs the definitions to build its request.
      const tools: ToolHost | undefined = definitions.length
        ? {
            definitions,
            call: async () => ({ content: "Tool execution belongs to the host.", isError: true }),
          }
        : undefined;
      const request: RunRequest = {
        route,
        messages,
        tools,
        systemChannel,
        userTurn,
        chatPick,
        cacheKey,
        retryRateLimits,
        signal: controller.signal,
        onQuota: (value: RouteQuota) => (current?.emit ?? events).push({ type: "quota", value }),
        ...(trace
          ? {
              trace: (value: WireEvent) => (current?.emit ?? events).push({ type: "trace", value }),
            }
          : {}),
      };
      opened = (await plugin.openSession(request)).session;
      current = { session: opened, controller, busy: false, routeModel: route.model };
      await events.flush();
      controller.signal.throwIfAborted();
      const id = randomUUID();
      const methods = [
        "beforeCall",
        "maskObservations",
        "maskableChars",
        "steer",
        "commitContinuation",
      ].filter(
        (name) => typeof (opened as unknown as Record<string, unknown>)[name] === "function",
      );
      const media = opened.media ?? opened.mediaPolicy;
      const result = okay({
        id,
        size: opened.size,
        contextWindow: opened.contextWindow,
        methods,
        ...(media ? { media: { bytes: media.bytes, units: media.units } } : {}),
      });
      sessions.set(id, current);
      return result;
    } catch (error) {
      controller.abort();
      await opened?.close?.();
      return failed(error);
    } finally {
      unlink();
      opening--;
    }
  };
  session("provider.send", async (current, args) => {
    current.commit = undefined;
    return current.session.send({
      final: args.final === true,
      signal: current.controller.signal,
      onText: (text) => current.emit?.push({ type: "text", text }),
      onRequest: (chars, bytes) => current.emit?.push({ type: "request", chars, bytes }),
      ...(args.trace === true
        ? { trace: (value: WireEvent) => current.emit?.push({ type: "trace", value }) }
        : {}),
    });
  });
  session("provider.results", async (current, args) => {
    await current.session.results(args.results as unknown as RoundResult[], {
      checkpoint: args.checkpoint === true,
    });
  });
  session("provider.beforeCall", (current, args) => {
    if (!current.session.beforeCall) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    return current.session.beforeCall(args.call as unknown as RoundCall);
  });
  session("provider.mask", async (current, args) => {
    if (!current.session.maskObservations) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    const result = await current.session.maskObservations(
      Number(args.keep),
      args.options as MaskOptions | undefined,
    );
    const media = current.session.media ?? current.session.mediaPolicy;
    return media && typeof result === "number"
      ? { reclaimed: result, mediaUnits: media.units, mediaBytes: media.bytes }
      : result;
  });
  session("provider.maskable", (current, args) => {
    if (!current.session.maskableChars) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    return current.session.maskableChars(
      Number(args.keep),
      args.options as MaskOptions | undefined,
    );
  });
  session("provider.steer", (current, args) => {
    if (!current.session.steer) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    return current.session.steer(args.messages as string[]);
  });
  session("provider.commit", async (current) => {
    const commit = current.commit;
    if (!commit) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    current.commit = undefined;
    await commit();
  });
  session("provider.close", async (current, args) => {
    sessions.delete(String(args.id));
    current.controller.abort();
    await current.session.close?.();
  });
  method("provider.status", async (_args, ctx) => {
    const plugin = create(ctx);
    if (!plugin.status) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    return (await plugin.status()).map(({ id, status }) => ({ id, status }));
  });
  method("provider.saveKey", async (args, ctx) => {
    const plugin = create(ctx);
    if (!plugin.saveKey) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    await plugin.saveKey(String(args.key));
  });
  method("provider.removeKey", async (_args, ctx) => {
    const plugin = create(ctx);
    if (!plugin.removeKey) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    await plugin.removeKey();
  });
  handlers["provider.managed"] = async (args, ctx) => {
    const controller = new AbortController();
    const unlink = alive(ctx.signal, controller);
    const events = new OrderedEvents(ctx, controller);
    try {
      const plugin = create(ctx);
      if (!plugin.runManagedSession) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
      const selection = args.agentSession as { chatId: string; interactive: boolean };
      const request: RunRequest = {
        route: args.route as unknown as RunRequest["route"],
        messages: args.messages as unknown as RunRequest["messages"],
        agentSession: { ...selection, cwd: null },
        signal: controller.signal,
        userTurn: args.userTurn === true,
        chatPick: args.chatPick === true,
        systemChannel: args.systemChannel === true,
        onDelta: (text) => events.push({ type: "text", text }),
        onQuota: (value) => events.push({ type: "quota", value }),
        ...(args.trace === true
          ? { trace: (value: WireEvent) => events.push({ type: "trace", value }) }
          : {}),
      };
      const result = await plugin.runManagedSession(request);
      await events.flush();
      controller.signal.throwIfAborted();
      return okay(result);
    } catch (error) {
      await events.flush();
      return failed(error);
    } finally {
      unlink();
    }
  };
  method("provider.listAccounts", async (_args, ctx) => {
    const plugin = create(ctx);
    if (!plugin.listAccounts) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    return plugin.listAccounts();
  });
  method("provider.useAccount", async (args, ctx) => {
    const plugin = create(ctx);
    if (!plugin.useAccount) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    await plugin.useAccount(String(args.accountId));
  });
  method("provider.signIn", async (args, ctx) => {
    const plugin = create(ctx);
    if (!plugin.signIn) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    await plugin.signIn(typeof args.accountId === "string" ? args.accountId : undefined);
  });
  method("provider.signOut", async (args, ctx) => {
    const plugin = create(ctx);
    if (!plugin.signOut) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    await plugin.signOut(String(args.accountId));
  });
  return {
    version: 1,
    hostMethods,
    methods: Object.fromEntries(
      [...providerMethods].map(([name, spec]) => [
        name,
        {
          args: spec.args,
          result: spec.result,
          event: spec.event,
          timeoutMs: spec.timeoutMs,
          mutates: spec.mutates,
          run: (args: Value, ctx: RuntimeContext) => handlers[name](object(args) ? args : {}, ctx),
        },
      ]),
    ),
  };
}
