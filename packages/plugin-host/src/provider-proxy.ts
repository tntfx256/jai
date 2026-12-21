import type {
  ProviderPlugin,
  ProviderAuthority,
  Route,
  RunRequest,
  RouteQuota,
  WireEvent,
} from "@jai/plugin-api/contracts";
import {
  ContextExhaustedError,
  OutputLimitError,
  type ModelSession,
  type RetryOptions,
  type RoundOutcome,
  type RoundResult,
  type RoundCall,
  type MaskOptions,
  type SendOptions,
} from "@jai/engine/rounds";
import type { PluginSupervisor, InstalledBinding, Authority } from "./supervisor.ts";
import {
  isAutomaticFreeRoute,
  type ClaimRegistry,
  type RouteIntent,
  type ProviderPolicy,
  type AuthorizedRoute,
} from "./claims.ts";
import { dto, object, isOpened, isRoute, isProviderError, type ErrorDTO } from "./provider-wire.ts";
import { type Value, PluginRpcError } from "./wire.ts";

export type ProviderPurpose =
  | "routes"
  | "open"
  | "send"
  | "status"
  | "saveKey"
  | "removeKey"
  | "listAccounts"
  | "useAccount"
  | "signIn"
  | "signOut";
export interface ProviderProxyOptions {
  supervisor: PluginSupervisor;
  binding: InstalledBinding;
  claims: ClaimRegistry;
  policy: ProviderPolicy;
  label: string;
  /** Host supplies actual chat/turn/owner/grants or its explicit settings capability. Never copy a scope from plugin data. */
  scope(purpose: ProviderPurpose, request?: RunRequest, accountId?: string): Authority;
  /** Host-reviewed connection behavior, independent of plugin-advertised metadata. */
  accountManagement?: boolean | "read-only";
  keyManagement?: boolean;
  reportsQuota?: boolean;
  singleActiveAccount?: boolean;
  /** Host resolves the advertised account to a previously registered local account identifier. */
  accountFor(route: Route): string;
  /** Optional host-only catalog approval hook. It must register only reviewed route identities and account claims, never arbitrary names. */
  reviewRoutes?(routes: readonly Route[]): void;
  /** Read current turn intent, pinned model, foreground/background and billing consent at every send. */
  intent(request: RunRequest): RouteIntent;
  /** Optional retry plan owned by the host. The remote cannot supply a retry callback or increase host-approved attempts. */
  retry?: RetryOptions;
}
const deny = () => new PluginRpcError("PERMISSION_DENIED");
function remoteError(error: ErrorDTO, model?: string): Error {
  if (error.kind === "outputLimit")
    return new OutputLimitError(
      "The provider reached its reply length limit.",
      error.usage,
      error.continuation,
    );
  if (error.kind === "context") {
    const e = new ContextExhaustedError(error.requestTokens);
    e.beforeAnyWork = error.beforeAnyWork;
    return e;
  }
  const messages: Record<string, string> = {
    KEY_REJECTED: "The provider rejected the saved API key.",
    KEY_CREDITS: "The provider reported insufficient credits or a spending limit.",
    ACCESS_DENIED: "The provider denied access.",
    QUOTA_EXHAUSTED: "The provider reached a usage limit.",
    RATE_LIMITED: "The provider reached a rate limit.",
    ACCOUNT_REAUTH_REQUIRED: "The provider requires reauthentication.",
  };
  return Object.assign(
    new Error(messages[error.code ?? ""] ?? "The provider could not complete the request."),
    error.code ? { code: error.code } : {},
    {
      transient: error.transient,
      status: error.status,
      resetSeconds: error.resetSeconds,
      retryAt: error.retryAt,
      scope:
        error.scope === "account" || error.scope === "route" || error.scope === model
          ? error.scope
          : undefined,
      quotaInfo: error.quotaInfo,
      emptyReply: error.emptyReply,
    },
  );
}
const unwrap = (raw: Value, model?: string): Value => {
  if (!object(raw)) throw new PluginRpcError("INVALID_ARGUMENT");
  if (raw.ok === true && Object.hasOwn(raw, "value")) return raw.value;
  if (raw.ok === false && isProviderError(raw.error)) throw remoteError(raw.error, model);
  throw new PluginRpcError("INVALID_ARGUMENT");
};
const event = (request: RunRequest, options?: SendOptions) => (value: Value) => {
  if (!object(value)) throw new PluginRpcError("INVALID_ARGUMENT");
  if (value.type === "text" && options) options.onText(String(value.text));
  else if (value.type === "request" && options)
    options.onRequest?.(
      Number(value.chars),
      typeof value.bytes === "number" ? value.bytes : undefined,
    );
  else if (value.type === "quota") request.onQuota?.(value.value as unknown as RouteQuota);
  else if (value.type === "trace")
    (options?.trace ?? request.trace)?.(value.value as unknown as WireEvent);
  else throw new PluginRpcError("INVALID_ARGUMENT");
};

/** A real ProviderPlugin consumed unchanged by providerPluginEntry and Core's runRounds. */
export function providerProxy(
  options: ProviderProxyOptions,
): ProviderPlugin<ModelSession, RetryOptions> {
  const { supervisor, binding, claims, policy } = options;
  const cache = new Map<string, Route>();
  const authority: ProviderAuthority = {
    billing: policy.billing,
    sharesResults: policy.sharesResults,
    explicitOnly: policy.explicitOnly && !policy.automaticFreeKey,
    quotaScope: policy.quotaScope,
    managedSession: policy.managedSession,
    reportsQuota: options.reportsQuota,
    singleActiveAccount: options.singleActiveAccount,
  };
  const acquire = () => supervisor.acquire(binding.id, binding);
  const scoped = (purpose: ProviderPurpose, request?: RunRequest, route?: AuthorizedRoute) => {
    const scope = options.scope(purpose, request, route?.accountId);
    if (!route) return scope;
    if (scope.accountId && scope.accountId !== route.accountId) throw deny();
    return { ...scope, accountId: route.accountId };
  };
  const callOnce = async (
    purpose: ProviderPurpose,
    name: string,
    args: unknown,
    signal?: AbortSignal,
    accountId?: string,
  ) => {
    const lease = acquire();
    try {
      return unwrap(
        await lease.call(name, dto(args), options.scope(purpose, undefined, accountId), { signal }),
      );
    } finally {
      lease.release();
    }
  };
  const live = (request: RunRequest) => {
    const route = claims.authorizeRoute(binding, request.route.id, options.intent(request));
    if (
      request.route.identity !== route.identity ||
      (request.route.profileId !== undefined && request.route.profileId !== route.accountId)
    )
      throw deny();
    return route;
  };
  const sanitizedRoute = (route: Route, authorized: AuthorizedRoute): Route => {
    if (
      route.identity !== authorized.identity ||
      (route.profileId !== undefined && route.profileId !== authorized.accountId)
    )
      throw deny();
    // The bridge presently accepts keyed-router wire models. An alternate wire model/effort mapping needs a host-reviewed adapter.
    if (route.wireModel || route.effortModels || route.tier) throw deny();
    const {
      id,
      model,
      provider,
      displayName,
      description,
      account,
      contextWindow,
      efforts,
      defaultEffort,
      pricing,
      supportsTools,
      supportsImages,
      supportedImageFormats,
      supportsPdf,
      effortCapabilities,
      legacyEfforts,
      exhausted,
      pickerVisible,
    } = route;
    return {
      id,
      model,
      provider,
      displayName,
      description,
      account,
      contextWindow,
      efforts,
      defaultEffort,
      pricing,
      supportsTools,
      supportsImages,
      supportedImageFormats,
      supportsPdf,
      effortCapabilities,
      legacyEfforts,
      exhausted,
      pickerVisible,
      identity: authorized.identity,
      ...(route.profileId ? { profileId: authorized.accountId } : {}),
      free: authorized.free,
      billing: policy.billing === "api-key" ? "key" : undefined,
      managedSession: policy.managedSession,
      userTurnOnly: policy.userTurnOnly,
      chatPickOnly: policy.explicitOnly && !isAutomaticFreeRoute(authorized),
      providerLabel: options.label,
    };
  };
  let activeSignIn: { promise: Promise<void>; controller: AbortController } | undefined;
  return {
    id: binding.id,
    label: options.label,
    providerIds: [policy.provider],
    authority,
    async routes(query = {}) {
      try {
        const raw = await callOnce(
          "routes",
          "provider.routes",
          { pinned: query.pinned, timeoutMs: query.timeoutMs },
          query.signal,
        );
        if (!Array.isArray(raw) || !raw.every(isRoute)) throw deny();
        const routes: Route[] = raw;
        for (const route of routes) {
          if (
            route.provider !== policy.provider ||
            (route.billing === "key") !== (policy.billing === "api-key") ||
            (route.managedSession ?? false) !== policy.managedSession ||
            (route.userTurnOnly ?? false) !== policy.userTurnOnly ||
            (route.chatPickOnly === false && policy.explicitOnly) ||
            route.wireModel ||
            route.effortModels ||
            route.tier
          )
            throw deny();
        }
        options.reviewRoutes?.(routes);
        const approved = claims.refresh(
          binding,
          routes.map((route) => ({
            ...policy,
            id: route.id,
            provider: route.provider,
            model: route.model,
            accountId: options.accountFor(route),
            aliases: Object.keys(route.legacyEfforts ?? {}),
            free: route.free === true,
          })),
        );
        const safe = routes.map((route, index) => sanitizedRoute(route, approved[index]));
        cache.clear();
        for (const route of safe) cache.set(route.id, structuredClone(route));
        // Core caches this provider's catalog across pins and selects the pinned model itself.
        // It also needs the other reviewed same-account models for the configured compaction choice.
        return safe;
      } catch (error) {
        cache.clear();
        // A failed refresh must not publish an unverified new snapshot (or reuse a stale one).
        try {
          claims.refresh(binding, []);
        } catch {
          /* Revoked or unavailable binding is already fenced. */
        }
        throw error;
      }
    },
    ...(!policy.managedSession
      ? {
          async openSession(request: RunRequest) {
            const approved = live(request);
            const selected = cache.get(request.route.id);
            if (
              !selected ||
              selected.identity !== approved.identity ||
              selected.provider !== request.route.provider ||
              selected.model !== request.route.model ||
              (request.route.effort && !selected.efforts?.includes(request.route.effort))
            )
              throw deny();
            const route: Route = { ...selected, effort: request.route.effort };
            const lease = acquire();
            try {
              const result = unwrap(
                await lease.call(
                  "provider.open",
                  dto({
                    route,
                    messages: request.messages,
                    definitions: request.tools?.definitions ?? [],
                    systemChannel: request.systemChannel,
                    userTurn: request.userTurn,
                    chatPick: request.chatPick,
                    cacheKey: request.cacheKey,
                    retryRateLimits: request.retryRateLimits,
                    trace: !!request.trace,
                  }),
                  scoped("open", request, approved),
                  { signal: request.signal, onEvent: event(request) },
                ),
              );
              if (!isOpened(result)) throw new PluginRpcError("INVALID_ARGUMENT");
              const { id, size, contextWindow, methods, media } = result;
              let closed = false;
              let interrupted = false;
              const invoke = async (
                name: string,
                fields: Record<string, unknown> = {},
                signal = request.signal,
                callbacks?: SendOptions,
              ) => {
                if (closed) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
                try {
                  const route = live(request);
                  if (
                    route.id !== approved.id ||
                    route.accountId !== approved.accountId ||
                    route.identity !== approved.identity
                  )
                    throw deny();
                  return unwrap(
                    await lease.call(name, dto({ id, ...fields }), scoped("send", request, route), {
                      signal,
                      ...(name === "provider.send" ? { onEvent: event(request, callbacks) } : {}),
                    }),
                    route.model,
                  );
                } catch (error) {
                  interrupted = true;
                  throw error;
                }
              };
              const session: ModelSession = {
                size,
                contextWindow,
                ...(media
                  ? {
                      mediaPolicy: {
                        route: { provider: selected.provider, model: selected.model },
                        bytes: media.bytes,
                        units: media.units,
                      },
                    }
                  : {}),
                send: async (send) =>
                  (await invoke(
                    "provider.send",
                    { final: send.final, trace: !!send.trace },
                    send.signal && request.signal
                      ? AbortSignal.any([send.signal, request.signal])
                      : (send.signal ?? request.signal),
                    send,
                  )) as unknown as RoundOutcome,
                results: async (results: RoundResult[], { checkpoint }) => {
                  await invoke("provider.results", { results, checkpoint });
                },
                ...(methods.includes("beforeCall")
                  ? {
                      beforeCall: async (call: RoundCall) => {
                        await invoke("provider.beforeCall", { call });
                      },
                    }
                  : {}),
                ...(methods.includes("maskObservations")
                  ? {
                      maskObservations: async (keep: number, options?: MaskOptions) =>
                        (await invoke("provider.mask", { keep, options })) as unknown as Awaited<
                          ReturnType<NonNullable<ModelSession["maskObservations"]>>
                        >,
                    }
                  : {}),
                ...(methods.includes("maskableChars")
                  ? {
                      maskableChars: async (keep: number, options?: MaskOptions) =>
                        Number(await invoke("provider.maskable", { keep, options })),
                    }
                  : {}),
                ...(methods.includes("steer")
                  ? {
                      steer: async (messages: string[]) => {
                        const value = await invoke("provider.steer", { messages });
                        return typeof value === "number" ? value : undefined;
                      },
                    }
                  : {}),
                // A reported output-cap DTO carries its staged continuation ID implicitly in the pinned session. Commit is exactly once there.
                commitContinuation: async () => {
                  await invoke("provider.commit");
                },
                close: async () => {
                  if (closed) return;
                  closed = true;
                  try {
                    unwrap(
                      await lease.call(
                        "provider.close",
                        dto({ id }),
                        scoped("send", request, approved),
                      ),
                    );
                  } catch (error) {
                    if (!interrupted && !request.signal?.aborted) throw error;
                  } finally {
                    lease.release();
                  }
                },
              };
              return { session, retry: options.retry };
            } catch (error) {
              lease.release();
              throw error;
            }
          },
        }
      : {
          async runManagedSession(request: RunRequest) {
            const approved = live(request);
            const selected = cache.get(request.route.id);
            if (
              !selected ||
              selected.identity !== approved.identity ||
              selected.provider !== request.route.provider ||
              selected.model !== request.route.model ||
              request.route.effort !== undefined ||
              !request.agentSession?.interactive ||
              !request.userTurn
            )
              throw deny();
            const scope = scoped("send", request, approved);
            if (scope.chatId !== request.agentSession.chatId) throw deny();
            const lease = acquire();
            try {
              const result = unwrap(
                await lease.call(
                  "provider.managed",
                  dto({
                    route: selected,
                    messages: request.messages,
                    agentSession: { chatId: request.agentSession.chatId, interactive: true },
                    userTurn: request.userTurn,
                    chatPick: request.chatPick,
                    systemChannel: request.systemChannel,
                    trace: !!request.trace,
                  }),
                  scope,
                  {
                    signal: request.signal,
                    onEvent: event(request, {
                      final: true,
                      onText: (text) => request.onDelta?.(text),
                      trace: request.trace,
                    }),
                  },
                ),
                selected.model,
              );
              if (!object(result) || typeof result.content !== "string")
                throw new PluginRpcError("INVALID_ARGUMENT");
              return { content: result.content };
            } finally {
              lease.release();
            }
          },
        }),
    status: async () =>
      (await callOnce("status", "provider.status", null)) as unknown as Awaited<
        ReturnType<NonNullable<ProviderPlugin["status"]>>
      >,
    ...((options.keyManagement ?? policy.billing === "api-key")
      ? {
          saveKey: async (key: string) => {
            await callOnce("saveKey", "provider.saveKey", { key });
            cache.clear();
          },
          removeKey: async () => {
            await callOnce("removeKey", "provider.removeKey", null);
            cache.clear();
          },
        }
      : {}),
    ...(options.accountManagement
      ? {
          listAccounts: async () =>
            (await callOnce("listAccounts", "provider.listAccounts", null)) as unknown as Awaited<
              ReturnType<NonNullable<ProviderPlugin["listAccounts"]>>
            >,
        }
      : {}),
    ...(options.accountManagement === true
      ? {
          useAccount: async (accountId: string) => {
            await callOnce(
              "useAccount",
              "provider.useAccount",
              { accountId },
              undefined,
              accountId,
            );
            cache.clear();
          },
          signIn: async (accountId?: string) => {
            if (activeSignIn) throw new PluginRpcError("BUSY");
            const controller = new AbortController();
            const promise = callOnce(
              "signIn",
              "provider.signIn",
              { accountId },
              controller.signal,
              accountId,
            ).then(() => {
              cache.clear();
            });
            activeSignIn = { promise, controller };
            try {
              await promise;
            } finally {
              activeSignIn = undefined;
            }
          },
          cancelSignIn: async () => {
            if (activeSignIn) {
              activeSignIn.controller.abort();
              await activeSignIn.promise.catch(() => {});
            }
          },
          signOut: async (accountId: string) => {
            await callOnce("signOut", "provider.signOut", { accountId }, undefined, accountId);
            cache.clear();
          },
          settle: async () => {
            const pending = activeSignIn;
            if (!pending) return;
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                pending.promise.catch(() => {}),
                new Promise<void>((resolve) => {
                  timer = setTimeout(() => {
                    pending.controller.abort();
                    resolve();
                  }, 20_000);
                }),
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          },
        }
      : {}),
  };
}
