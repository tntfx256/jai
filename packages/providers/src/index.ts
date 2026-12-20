import { setTimeout as wait } from "node:timers/promises";
import { modelKey, matchesModelSelection } from "@jai/plugin-api/models";
import type {
  CodedError,
  ModelSession,
  RetryOptions,
  RouteProvider,
  RunRequest,
  RunResult,
} from "./native-tools.ts";
import { runRounds } from "./native-tools.ts";
import type {
  ChatMessage,
  DiscoveryProblem,
  ManagedSessionHost,
  ProviderAuthority,
  ProviderPlugin,
  Route,
  RouteCooldown,
  RouteQuota,
} from "@jai/plugin-api/contracts";
import type { KeyedRouters } from "./keyed-routers.ts";
export { modelKey } from "@jai/plugin-api/models";
export type {
  ChatMessage,
  CodedError,
  JsonSchema,
  Route,
  RouteProvider,
  RouteQuota,
  RunRequest,
  RunResult,
  ToolCall,
  ToolDefinition,
  ToolHost,
  ToolResult,
  Usage,
} from "./native-tools.ts";

/** An account of a subscription provider, as the provider lists it. */
export interface SubscriptionAccount {
  id: string;
  label?: string;
  email?: string | null;
  needsConsent?: boolean;
  connected?: boolean;
  canSignOut?: boolean;
  signInAvailable?: boolean;
  subscriptionType?: string;
  /** Removing it from JAI leaves its CLI signed in (Claude Code's or Antigravity CLI's own Terminal sign-in). */
  keepsCliSignIn?: boolean;
  /** ChatGPT: the one account turns run on. */
  inUse?: boolean;
  /** A short note Settings shows with the account. */
  detail?: string;
}

/** A provider whose subscription accounts are connected through JAI. */
export interface SubscriptionAdapter extends RouteProvider {
  listAccounts(): Promise<SubscriptionAccount[]>;
  open?(request: RunRequest): Promise<ModelSession>;
  retry?: RetryOptions;
}

/** What Settings shows about one subscription connection. */
export type SubscriptionStatus = {
  id: string;
  status: "connected" | "signed-out" | "unavailable";
  profileId?: string;
  account?: string;
  email?: string;
  needsConsent?: boolean;
  canSignOut?: boolean;
  signInAvailable?: boolean;
  keepsCliSignIn?: boolean;
  inUse?: boolean;
  detail?: string;
};

/** The part of the subscription sign-in the transport calls. */
export interface SubscriptionSignIn {
  signIn(provider: string, profile?: string): Promise<void>;
}

/**
 * One provider as the transport knows it. Everything the transport does differently per provider is stated here, so adding a
 * provider is adding an entry: the transport itself names none.
 */
export interface ProviderEntry {
  /** The `route.provider` values this entry serves. */
  ids: readonly string[];
  /** What the person calls it, for a discovery that could not reach it ("ChatGPT could not be reached."). The first id when absent. */
  label?: string;
  /** The routes it offers. `pinned` is the provider a pinned selection names (one of `ids`), absent for the picker and Automatic. */
  routes(options: {
    pinned?: string;
    matchesPin?: (route: Route) => boolean;
    signal?: AbortSignal;
  }): Promise<Route[]>;
  /** Session opener for Routes A & B so Core (`ChatEngine`) runs `runRounds` directly instead of inside the provider. */
  open?(
    request: RunRequest,
  ): Promise<ModelSession | { session: ModelSession; retry?: RetryOptions }>;
  retry?: RetryOptions;
  /** Route C (managed ACP) turn runner with host `askPermission` RPC. */
  runManagedSession?(request: RunRequest, host?: ManagedSessionHost): Promise<RunResult>;
  run?: (request: RunRequest) => Promise<RunResult>;
  /** ADR 0001 D15 core routing-authority metadata. */
  authority?: ProviderAuthority;
  /** Billed to an API key: left out of a discovery that excludes keys. */
  keyed?: boolean;
  /** Available through a user selection, outside Automatic discovery. */
  explicitOnly?: boolean;
  /** The picker and Automatic stop waiting for its routes after this long; a pin waits for its model. */
  discoveryTimeoutMs?: number;
  /** 'account' (the default): a usage limit and the reported quota belong to the account. 'route': to one model of it. */
  quotaScope?: "account" | "route";
  /** It reports quota from response headers during a turn. */
  reportsQuota?: boolean;
  /** Its routes depend on the pinned selection, so discoveries for different pins are cached apart. */
  routesDependOnPin?: boolean;
}

/** Wraps any uniform `ProviderPlugin` (Routes A/B HTTP & CLI, or Route C managed ACP) as a `ProviderEntry`. */
export function providerPluginEntry(
  plugin: ProviderPlugin<ModelSession, RetryOptions>,
  host?: ManagedSessionHost,
): ProviderEntry {
  const { authority } = plugin;
  return {
    ids: plugin.providerIds,
    label: plugin.label,
    authority,
    keyed: authority.billing === "api-key",
    explicitOnly: authority.explicitOnly,
    discoveryTimeoutMs: authority.discoveryTimeoutMs,
    quotaScope: authority.quotaScope,
    reportsQuota: authority.reportsQuota,
    routesDependOnPin: authority.routesDependOnPin,
    routes: async ({ pinned, matchesPin, signal }) =>
      (
        await plugin.routes({
          pinned,
          matchesPin,
          signal,
          ...(pinned ? {} : { timeoutMs: authority.discoveryTimeoutMs }),
        })
      ).map((route) => ({
        ...route,
        ...(authority.billing === "api-key" ? { billing: "key" } : {}),
        ...(authority.managedSession ? { managedSession: true } : {}),
        providerLabel: route.providerLabel ?? plugin.label,
        pickerVisible: route.pickerVisible ?? true,
      })),
    ...(plugin.openSession
      ? {
          open: (request) => plugin.openSession!(request),
          run: async (request) => {
            const opened = await plugin.openSession!(request);
            return runRounds(opened.session, { ...request, retry: opened.retry });
          },
        }
      : plugin.runManagedSession
        ? {
            runManagedSession: (request, overrideHost) =>
              plugin.runManagedSession!(request, overrideHost ?? host),
            run: (request) => plugin.runManagedSession!(request, host),
          }
        : {
            run: async () => {
              throw new Error(
                `Provider plugin "${plugin.id}" implements neither openSession nor runManagedSession.`,
              );
            },
          }),
  };
}

export interface TransportOptions {
  now?: () => number;
  /** Google through Antigravity CLI. With listAccounts, Settings lists its accounts like the other subscriptions. */
  antigravity?: RouteProvider & {
    explicitOnly?: boolean;
    listAccounts?: () => Promise<SubscriptionAccount[]>;
  };
  chatgpt?: SubscriptionAdapter;
  claude?: SubscriptionAdapter;
  keyedRouters?: KeyedRouters;
  /** More providers, after the built-in ones. */
  providers?: readonly ProviderEntry[];
  /** How long a model discovery is reused. */
  routeCacheMs?: number;
}

export interface RoutesOptions {
  /** 'automatic', or a model selection whose provider (the part before the first colon) limits the discovery. */
  preferred?: string;
  includeKeys?: boolean;
  /** Skip these providers before route discovery can acquire credentials or make requests. */
  excludeProviders?: readonly string[];
  signal?: AbortSignal;
  /** Skips the cached discovery. */
  refresh?: boolean;
}

const keyedProviders = new Set(["openrouter", "orcarouter"]);

/** The words for a provider that was asked for its models and did not answer; fixed sentences, never the provider's own text. */
function problemOf(entry: ProviderEntry, error: unknown, ms: number): DiscoveryProblem {
  const label = entry.label ?? entry.ids[0];
  const e = (typeof error === "object" && error !== null ? error : {}) as {
    name?: string;
    code?: string;
    status?: number;
    cause?: { code?: string };
    message?: string;
  };
  const status = Number.isInteger(e.status) ? e.status : undefined;
  const code = e.code ?? e.cause?.code;
  const base = {
    providers: [...entry.ids],
    keyed: Boolean(entry.keyed),
    ms: Math.max(0, Math.round(ms)),
  };
  // A deadline that passed: the provider's own (an abort or timeout) or the transport's wait for it.
  if (typeof error === "symbol" || e.name === "TimeoutError" || code === "ETIMEDOUT")
    return { ...base, kind: "timeout", message: `${label} took too long to answer.` };
  if (status === 401 || status === 403)
    return { ...base, kind: "signin", status, message: `${label} did not accept the sign-in.` };
  if (status !== undefined)
    return {
      ...base,
      kind: "http",
      status,
      message: `${label} answered with an error (HTTP ${status}).`,
    };
  if (
    e.name === "AbortError" ||
    (e.name === "TypeError" && /fetch failed/i.test(e.message ?? "")) ||
    /ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT/.test(
      code ?? "",
    ) ||
    /could not be reached/i.test(e.message ?? "")
  )
    return { ...base, kind: "unreachable", message: `${label} could not be reached.` };
  return { ...base, kind: "failed", message: `${label} could not list its models.` };
}

export function createTransport({
  now = Date.now,
  antigravity,
  chatgpt,
  claude,
  keyedRouters,
  providers = [],
  routeCacheMs = 30_000,
}: TransportOptions = {}) {
  const subscriptions = new Map<string, SubscriptionAdapter | undefined>([["codex", chatgpt]]);
  // The registry: the built-in providers as entries, then any passed in. Discovery returns routes in this order.
  const registry: ProviderEntry[] = [
    ...[...subscriptions].flatMap(([id, adapter]): ProviderEntry[] =>
      adapter
        ? [
            {
              ids: [id],
              label: "ChatGPT",
              routes: ({ signal }) => adapter.routes({ signal }),
              ...(adapter.open
                ? { open: (request) => adapter.open!(request), retry: adapter.retry }
                : {}),
              run: (request) => adapter.run(request),
              authority: {
                billing: "subscription",
                sharesResults: true,
                singleActiveAccount: true,
                quotaScope: "account",
                reportsQuota: true,
              },
              reportsQuota: true,
            },
          ]
        : [],
    ),
    ...(claude
      ? [
          {
            ids: ["claude"],
            label: "Claude",
            routes: () => claude.routes(),
            ...(claude.open
              ? { open: (request) => claude.open!(request), retry: claude.retry }
              : {}),
            run: (request) => claude.run(request),
            authority: {
              billing: "subscription",
              sharesResults: true,
              quotaScope: "account",
              explicitOnly: true,
              discoveryTimeoutMs: 6_000,
            },
            explicitOnly: true,
            discoveryTimeoutMs: 6_000,
          } satisfies ProviderEntry,
        ]
      : []),
    ...(antigravity
      ? [
          {
            ids: ["antigravity"],
            label: "Google",
            explicitOnly: antigravity.explicitOnly,
            routes: ({ matchesPin }) => antigravity.routes({ timeoutMs: 4500, matchesPin }),
            run: (request) => antigravity.run(request),
            authority: {
              billing: "subscription",
              sharesResults: false,
              quotaScope: "route",
              explicitOnly: antigravity.explicitOnly,
              discoveryTimeoutMs: 6500,
              routesDependOnPin: true,
              managedSession: true,
            },
            quotaScope: "route",
            discoveryTimeoutMs: 6500,
            routesDependOnPin: true,
          } satisfies ProviderEntry,
        ]
      : []),
    ...(keyedRouters
      ? [
          {
            ids: [...keyedProviders],
            label: "The API-key routers",
            routes: ({ pinned }) => keyedRouters.routes({ provider: pinned }),
            ...(keyedRouters.open
              ? { open: (request) => keyedRouters.open!(request), retry: keyedRouters.retry }
              : {}),
            run: (request) => keyedRouters.run(request),
            authority: {
              billing: "api-key",
              sharesResults: false,
              quotaScope: "account",
              discoveryTimeoutMs: 5500,
            },
            keyed: true,
            discoveryTimeoutMs: 5500,
          } satisfies ProviderEntry,
        ]
      : []),
    ...providers,
  ];
  const entryFor = (provider: string | undefined) =>
    registry.find((entry) => entry.ids.includes(provider!));
  const authorityFor = (provider: string | undefined): ProviderAuthority | undefined => {
    const entry = entryFor(provider);
    if (!entry) return undefined;
    return (
      entry.authority ?? {
        billing: entry.keyed ? "api-key" : "subscription",
        sharesResults: false,
        quotaScope: entry.quotaScope ?? "account",
        reportsQuota: entry.reportsQuota,
        routesDependOnPin: entry.routesDependOnPin,
        explicitOnly: entry.explicitOnly,
        discoveryTimeoutMs: entry.discoveryTimeoutMs,
      }
    );
  };
  const exhausted = new Map<string, { until: number; estimated: boolean }>();
  let knownRoutes: Route[] = [];
  const accountRemovals = new Map<string, number>();
  const accountRemovalKey = (route: Route) =>
    route.profileId ? `${route.provider}:${route.profileId}` : undefined;
  // What each account last reported about its quota, and when JAI last used it. Automatic spreads load with these.
  const quota = new Map<string, RouteQuota>();
  const noteQuota = (route: Route, patch: RouteQuota) =>
    quota.set(quotaKey(route), { ...quota.get(quotaKey(route)), ...patch });
  const discovered = new Map<
    string,
    { until: number; routes: Route[]; problems: DiscoveryProblem[] }
  >();
  // The ChatGPT account the last discovery offered: another account's cooldown is not this one's wait.
  let chatgptOffered = new Set<string>();
  // Each invalidation starts a new generation. A discovery that began before it must not fill the cache afterwards.
  let generation = 0;
  const invalidateRoutes = () => {
    generation++;
    discovered.clear();
  };
  const cooldownMs = 5 * 60 * 1000;
  const quotaKey = (route: Route) =>
    entryFor(route.provider)?.quotaScope === "route"
      ? route.id
      : `${route.provider}:${route.identity}`;
  const modelQuotaKey = (route: Route) => `model:${route.id}`;
  function rememberQuota(route: Route, { resetSeconds, scope }: RouteQuota) {
    const resetMs = Number.isFinite(resetSeconds) ? resetSeconds! * 1000 : 0;
    const key = scope === route.model ? modelQuotaKey(route) : quotaKey(route);
    const known = Number.isFinite(resetMs) && resetMs > now() && resetMs < now() + 366 * 86400_000;
    exhausted.set(key, { until: known ? resetMs : now() + cooldownMs, estimated: !known });
  }
  function inCooldown(key: string): boolean {
    const state = exhausted.get(key);
    if (!state) return false;
    if (state.until <= now()) {
      exhausted.delete(key);
      return false;
    }
    return true;
  }
  function forgetAccount(provider: string, profileId: string) {
    const key = `${provider}:${profileId}`;
    invalidateRoutes();
    accountRemovals.set(key, generation);
    const removed = knownRoutes.filter(
      (route) => route.provider === provider && route.profileId === profileId,
    );
    for (const route of removed) {
      exhausted.delete(quotaKey(route));
      exhausted.delete(modelQuotaKey(route));
      quota.delete(quotaKey(route));
    }
    knownRoutes = knownRoutes.filter((route) => !removed.includes(route));
  }
  function cooldowns(): RouteCooldown[] {
    const result = new Map<string, RouteCooldown>();
    for (const route of knownRoutes) {
      if (route.billing === "key") continue;
      if (route.provider === "codex" && chatgptOffered.size && !chatgptOffered.has(route.identity!))
        continue;
      const times = [quotaKey(route), modelQuotaKey(route)]
        .filter(inCooldown)
        .map((key) => exhausted.get(key)!);
      if (!times.length) continue;
      const latest = times.reduce((a, b) => (a.until >= b.until ? a : b));
      const {
        id: routeId,
        provider,
        model,
        account,
        identity,
        displayName,
        contextWindow,
        legacyEfforts,
        supportsTools,
        supportsImages,
        supportedImageFormats,
        supportsPdf,
        effortCapabilities,
      } = route;
      const entry: RouteCooldown = {
        routeId,
        provider,
        model,
        resetAt: latest.until,
        estimated: latest.estimated,
        ...(account ? { account } : {}),
        ...(identity ? { identity } : {}),
        ...(displayName ? { displayName } : {}),
        ...(typeof contextWindow === "number" && contextWindow > 0 ? { contextWindow } : {}),
        ...(legacyEfforts ? { legacyEfforts } : {}),
        ...(supportsTools === false ? { supportsTools } : {}),
        ...(supportsImages !== undefined ? { supportsImages } : {}),
        ...(supportedImageFormats !== undefined
          ? { supportedImageFormats: [...supportedImageFormats] }
          : {}),
        ...(supportsPdf !== undefined ? { supportsPdf } : {}),
        ...(effortCapabilities !== undefined ? { effortCapabilities } : {}),
      };
      result.set(entry.routeId, entry);
    }
    return [...result.values()];
  }
  async function subscriptionStatuses(): Promise<SubscriptionStatus[]> {
    const listed: [string, string, Pick<SubscriptionAdapter, "listAccounts"> | undefined][] = [
      ...[...subscriptions].map(
        ([id, adapter]): [
          string,
          string,
          Pick<SubscriptionAdapter, "listAccounts"> | undefined,
        ] => [id, "ChatGPT", adapter],
      ),
      ...(claude ? [["claude", "Claude", claude] as [string, string, SubscriptionAdapter]] : []),
      ...(antigravity?.listAccounts
        ? [
            ["antigravity", "Google", antigravity] as [
              string,
              string,
              Pick<SubscriptionAdapter, "listAccounts">,
            ],
          ]
        : []),
    ];
    const groups = await Promise.all(
      listed.map(async ([id, label, adapter]): Promise<SubscriptionStatus[]> => {
        try {
          const accounts = (await adapter?.listAccounts()) ?? [];
          if (!accounts.length)
            return [
              {
                id,
                status: "signed-out",
                account: label,
              },
            ];
          return accounts.map((account) => ({
            id,
            profileId: account.id,
            account: account.label || label,
            ...(account.email ? { email: account.email } : {}),
            ...(account.keepsCliSignIn ? { keepsCliSignIn: true } : {}),
            ...(account.inUse !== undefined ? { inUse: account.inUse } : {}),
            ...(account.needsConsent
              ? { needsConsent: true, detail: "Authorize ChatGPT plan usage for this account." }
              : {}),
            ...(account.canSignOut && !account.connected && !account.needsConsent
              ? { canSignOut: true }
              : {}),
            ...(account.signInAvailable === false
              ? {
                  signInAvailable: false,
                  detail: account.detail ?? "Use Add account to sign in again.",
                }
              : account.detail && !account.needsConsent
                ? { detail: account.detail }
                : {}),
            status: account.connected ? "connected" : "signed-out",
          }));
        } catch (error) {
          const detail = (error as { detail?: unknown } | undefined)?.detail;
          return [
            {
              id,
              status: "unavailable",
              ...(typeof detail === "string" ? { signInAvailable: false, detail } : {}),
              ...(typeof detail === "string" ? {} : { detail: `Check the ${label} connection.` }),
            },
          ];
        }
      }),
    );
    return groups.flat();
  }
  async function signIn(
    subscriptionAuth: SubscriptionSignIn,
    provider: string,
    profileId?: string,
  ) {
    invalidateRoutes();
    try {
      return await subscriptionAuth.signIn(provider, profileId);
    } finally {
      // A discovery started while sign-in was open may still describe the old connection.
      invalidateRoutes();
    }
  }
  // Model discovery is reused briefly. Sign-in, a key change or a failed turn clears it.
  async function routes(options: RoutesOptions = {}): Promise<Route[]> {
    return (await routesDetailed(options)).routes;
  }
  /** `routes`, and the providers that were asked and did not answer. A cached discovery returns the problems it had. */
  async function routesDetailed({
    preferred = "automatic",
    includeKeys = true,
    refresh = false,
    excludeProviders = [],
    signal,
  }: RoutesOptions = {}): Promise<{ routes: Route[]; problems: DiscoveryProblem[] }> {
    signal?.throwIfAborted();
    const pinned = preferred === "automatic" ? null : preferred.split(":")[0];
    const excluded = new Set(excludeProviders);
    const key = `${pinned && entryFor(pinned)?.routesDependOnPin ? preferred : pinned || "*"}:${includeKeys}:${[...excluded].sort().join(",")}`,
      cached = discovered.get(key);
    let all: Route[] | null = !refresh && cached && cached.until > now() ? cached.routes : null;
    let problems: DiscoveryProblem[] = all ? (cached?.problems ?? []) : [];
    // A result made stale by an invalidation is neither cached nor returned: discovery runs again.
    for (let tries = 0; !all; tries++) {
      const started = generation;
      const { routes: found, problems: missed } = await discover({
        pinned,
        preferred,
        includeKeys,
        excluded,
        signal,
      });
      signal?.throwIfAborted();
      if (started === generation) {
        // An absent route can be caused by a partial, failed or filtered discovery. Keep active cooldown metadata.
        const retained = knownRoutes.filter(
          (route) =>
            excluded.has(route.provider) ||
            inCooldown(quotaKey(route)) ||
            inCooldown(modelQuotaKey(route)) ||
            (pinned && (route.provider !== pinned || entryFor(pinned)?.routesDependOnPin)),
        );
        knownRoutes = [
          ...new Map([...retained, ...found].map((route) => [route.id, route])).values(),
        ];
        discovered.set(key, { until: now() + routeCacheMs, routes: found, problems: missed });
        const offered = found.filter((route) => route.provider === "codex" && route.identity);
        if (offered.length) chatgptOffered = new Set(offered.map((route) => route.identity!));
        all = found;
        problems = missed;
      } else if (tries >= 2) {
        all = found.filter((route) => {
          const account = accountRemovalKey(route);
          return !account || (accountRemovals.get(account) ?? 0) <= started;
        });
        problems = missed;
      }
    }
    return {
      routes: all.filter(
        (route) => !inCooldown(quotaKey(route)) && !inCooldown(modelQuotaKey(route)),
      ),
      problems: [...problems],
    };
  }
  async function discover({
    pinned,
    preferred,
    includeKeys,
    excluded,
    signal,
  }: {
    pinned: string | null;
    preferred?: string;
    includeKeys: boolean;
    excluded: ReadonlySet<string>;
    signal?: AbortSignal;
  }): Promise<{ routes: Route[]; problems: DiscoveryProblem[] }> {
    const matchesPin = pinned
      ? (route: Route) =>
          matchesModelSelection(route, preferred!) &&
          !inCooldown(quotaKey(route)) &&
          !inCooldown(modelQuotaKey(route))
      : undefined;
    const problems: DiscoveryProblem[] = [];
    // Every provider is asked at once. A provider that fails offers nothing, and the reason is kept (`problems`); one with a deadline
    // is not waited for past it, so the picker and Automatic always answer. A pin waits for its model.
    const found = registry
      .filter(
        (entry) =>
          !entry.ids.some((id) => excluded.has(id)) &&
          (!pinned || entry.ids.includes(pinned)) &&
          (includeKeys || (!entry.keyed && (pinned || !entry.explicitOnly))),
      )
      .map(async (entry): Promise<Route[]> => {
        const asked = now();
        let gone = false;
        // Called inside a promise, so a provider that throws before it returns one offers nothing, like one that rejects.
        const routes = Promise.resolve()
          .then(() => {
            signal?.throwIfAborted();
            return entry.routes({ ...(pinned ? { pinned } : {}), matchesPin, signal });
          })
          .catch((error: unknown) => {
            // One problem for a provider: past its deadline it has already been counted as late.
            if (!gone) problems.push(problemOf(entry, error, now() - asked));
            return [] as Route[];
          });
        if (pinned || !entry.discoveryTimeoutMs) return routes;
        const late = Symbol("late");
        const first = await Promise.race([
          routes,
          wait(entry.discoveryTimeoutMs, late, { ref: false }),
        ]);
        if (first !== late) return first as Route[];
        gone = true;
        problems.push(problemOf(entry, late, now() - asked));
        return [];
      });
    const routes = (await Promise.all(found))
      .flat()
      .filter((route) => includeKeys || pinned || !route.managedSession);
    signal?.throwIfAborted();
    // A copy: what the cache keeps and the callers read does not change afterwards.
    return { routes, problems: [...problems] };
  }
  const recordFailure = (
    entry: ProviderEntry,
    route: Route,
    accountUnchanged: () => boolean,
    error: unknown,
  ) => {
    if ((error as CodedError | undefined)?.code === "QUOTA_EXHAUSTED" && accountUnchanged()) {
      // Where a limit belongs to one model, it does so even when the service omits the scope.
      if (entry.quotaScope === "route" && (error as CodedError).scope === undefined)
        (error as CodedError).scope = route.model;
      knownRoutes = [...new Map([...knownRoutes, route].map((item) => [item.id, item])).values()];
      rememberQuota(route, error as CodedError);
    }
    if ((error as Error | undefined)?.name !== "AbortError") invalidateRoutes();
  };
  const buildEntryRequest = (
    entry: ProviderEntry,
    request: RunRequest,
    accountUnchanged: () => boolean,
  ): RunRequest => ({
    route: request.route,
    messages: request.messages,
    signal: request.signal,
    ...(request.cancelProviderDiscovery ? { cancelProviderDiscovery: true } : {}),
    onDelta: request.onDelta ?? (() => {}),
    onUsage: request.onUsage ?? (() => {}),
    ...(request.onRound ? { onRound: request.onRound } : {}),
    ...(request.tools ? { tools: request.tools } : {}),
    ...(request.cacheKey ? { cacheKey: request.cacheKey } : {}),
    ...(request.agentSession ? { agentSession: request.agentSession } : {}),
    systemChannel: request.systemChannel ?? false,
    ...(request.contextBudget ? { contextBudget: request.contextBudget } : {}),
    ...(request.userTurn ? { userTurn: request.userTurn } : {}),
    ...(request.chatPick ? { chatPick: request.chatPick } : {}),
    retryRateLimits: request.retryRateLimits,
    ...(request.keepRecentRounds !== undefined
      ? { keepRecentRounds: request.keepRecentRounds }
      : {}),
    ...(request.proactiveKeepRecentRounds !== undefined
      ? { proactiveKeepRecentRounds: request.proactiveKeepRecentRounds }
      : {}),
    ...(request.proactiveMaskMinChars !== undefined
      ? { proactiveMaskMinChars: request.proactiveMaskMinChars }
      : {}),
    ...(request.proactiveMinBudgetShare !== undefined
      ? { proactiveMinBudgetShare: request.proactiveMinBudgetShare }
      : {}),
    ...(request.pollSteering ? { pollSteering: request.pollSteering } : {}),
    ...(request.trace ? { trace: request.trace } : {}),
    ...(entry.reportsQuota
      ? {
          onQuota: (patch: RouteQuota) => {
            if (accountUnchanged()) noteQuota(request.route, patch);
          },
        }
      : {}),
  });
  const unwrapOpened = (
    opened: ModelSession | { session: ModelSession; retry?: RetryOptions },
    fallbackRetry?: RetryOptions,
  ) =>
    "session" in opened && opened.session
      ? { session: opened.session, retry: opened.retry ?? fallbackRetry }
      : { session: opened as ModelSession, retry: fallbackRetry };
  /** Opens a session so Core (`ChatEngine`) can run `runRounds` directly; returns `null` for managed/legacy providers. */
  async function openSession(request: RunRequest) {
    const entry = entryFor(request.route?.provider);
    if (!entry) throw new Error("Unknown route");
    if (!entry.open) return null;
    noteQuota(request.route, { lastUsedAt: now() });
    const accountKey = accountRemovalKey(request.route);
    const removal = accountKey ? accountRemovals.get(accountKey) : undefined;
    const accountUnchanged = () => !accountKey || accountRemovals.get(accountKey) === removal;
    try {
      const prepared = buildEntryRequest(entry, request, accountUnchanged);
      const { session, retry } = unwrapOpened(await entry.open(prepared), entry.retry);
      return {
        session,
        retry,
        finalize: (error?: unknown) => {
          if (error !== undefined) recordFailure(entry, request.route, accountUnchanged, error);
        },
      };
    } catch (error) {
      recordFailure(entry, request.route, accountUnchanged, error);
      throw error;
    }
  }
  async function run(request: RunRequest): Promise<RunResult> {
    const entry = entryFor(request.route?.provider);
    if (!entry) throw new Error("Unknown route");
    noteQuota(request.route, { lastUsedAt: now() });
    const accountKey = accountRemovalKey(request.route);
    const removal = accountKey ? accountRemovals.get(accountKey) : undefined;
    const accountUnchanged = () => !accountKey || accountRemovals.get(accountKey) === removal;
    try {
      const prepared = buildEntryRequest(entry, request, accountUnchanged);
      if (entry.open) {
        const { session, retry } = unwrapOpened(await entry.open(prepared), entry.retry);
        return await runRounds(session, { ...prepared, retry });
      }
      if (entry.runManagedSession) return await entry.runManagedSession(prepared);
      if (entry.run) return await entry.run(prepared);
      throw new Error("Unknown route");
    } catch (error) {
      recordFailure(entry, request.route, accountUnchanged, error);
      throw error;
    }
  }
  return {
    routes,
    routesDetailed,
    openSession,
    authorityFor,
    hasProviders: () => registry.length > 0,
    run,
    subscriptionStatuses,
    signIn,
    invalidateRoutes,
    forgetAccount,
    cooldowns,
    quotaFor: (route: Route) => quota.get(quotaKey(route)),
    isQuotaError: (error: unknown) => (error as CodedError | undefined)?.code === "QUOTA_EXHAUSTED",
  };
}

export type Transport = ReturnType<typeof createTransport>;
