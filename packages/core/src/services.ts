import { createTransport, type TransportOptions } from "@jai/providers";
import { createChatGPT, type ChatGPTOptions } from "@jai/providers/chatgpt";
import type { ChatGPTAccounts } from "@jai/providers/chatgpt-accounts";
import { createKeyedRouters, type KeyedRoutersOptions } from "@jai/providers/keyed-routers";
import { createSubscriptionAuth } from "@jai/providers/subscription-auth";
import type { createHostAccounts } from "@jai/core-host/accounts";
import { createPlanner, type PlannerOptions } from "@jai/accounts/planner";
import type { ChatEngine } from "@jai/engine";

/** Same subscription/key routing for both official hosts. The launcher supplies its secure account and key stores. */
export function createCoreProviders(options: {
  accounts: ChatGPTAccounts;
  getKey: KeyedRoutersOptions["getKey"];
  fetch?: ChatGPTOptions["fetch"];
  now?: () => number;
  providers?: TransportOptions["providers"];
}) {
  const keyedRouters = createKeyedRouters({
    getKey: options.getKey,
    fetch: options.fetch,
    now: options.now,
  });
  const transport = createTransport({
    chatgpt: createChatGPT({ accounts: options.accounts, fetch: options.fetch, now: options.now }),
    keyedRouters,
    providers: options.providers,
    now: options.now,
  });
  return {
    keyedRouters,
    transport,
    subscriptionAuth: createSubscriptionAuth({ chatgptAccounts: options.accounts }),
  };
}

export { createHostAccounts as createCoreAccounts } from "@jai/core-host/accounts";

/** The host selects the cache/native reminders adapter; the domain tracks writes and account defaults in one place. */
export function createCorePlanner(
  engine: () => ChatEngine,
  accounts: ReturnType<typeof createHostAccounts>,
  options: Omit<PlannerOptions, "google" | "microsoft" | "defaults" | "told">,
) {
  return createPlanner({
    ...options,
    google: accounts.google,
    microsoft: accounts.microsoft,
    defaults: () => accounts.settle(),
    told: (change) => engine().plannerUserChanged(change),
  });
}
