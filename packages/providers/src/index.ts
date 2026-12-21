import {
  createTransport as createNeutralTransport,
  type ProviderEntry,
  type SubscriptionAdapter,
  type SubscriptionAccount,
  type RouteProvider,
} from "@jai/engine/provider-transport";
import type { KeyedRouters } from "./keyed-routers.ts";
export * from "@jai/engine/provider-transport";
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

const keyedProviders = new Set(["openrouter", "orcarouter"]);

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
  // Existing compositions keep their provider order.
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
  const accountListings: [string, string, Pick<SubscriptionAdapter, "listAccounts"> | undefined][] =
    [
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
  return createNeutralTransport({ now, providers: registry, accountListings, routeCacheMs });
}

export type Transport = ReturnType<typeof createTransport>;
