import { createTransport, type TransportOptions } from "@jai/providers";
import { createChatGPT, type ChatGPTOptions } from "@jai/providers/chatgpt";
import type { ChatGPTAccounts } from "@jai/providers/chatgpt-accounts";
import { createKeyedRouters, type KeyedRoutersOptions } from "@jai/providers/keyed-routers";
import { createSubscriptionAuth } from "@jai/providers/subscription-auth";
import { createAccounts, type AccountsOptions } from "@jai/accounts/accounts";
import { createGoogleAccounts, type GoogleAccountsOptions } from "@jai/accounts/google";
import { createMicrosoftAccounts, type MicrosoftAccountsOptions } from "@jai/accounts/microsoft";
import { createPlanner, type PlannerOptions } from "@jai/accounts/planner";
import type { ChatEngine } from "@jai/engine";
import { accountSettings } from "./host.ts";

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

/** User-owned OAuth clients, shared account operations and the engine-owned preferences. */
export function createCoreAccounts(
  engine: () => ChatEngine,
  options: Omit<AccountsOptions, "google" | "microsoft" | "settings"> & {
    googleClient: GoogleAccountsOptions["client"];
    microsoftClient: MicrosoftAccountsOptions["client"];
    fetch?: GoogleAccountsOptions["fetch"];
    openExternal?: GoogleAccountsOptions["openExternal"];
    now?: () => number;
  },
) {
  const { googleClient, microsoftClient, fetch, openExternal, now, ...accountOptions } = options;
  const common = { store: options.store, fetch, openExternal, now };
  return createAccounts({
    ...accountOptions,
    google: createGoogleAccounts({ ...common, client: googleClient }),
    microsoft: createMicrosoftAccounts({ ...common, client: microsoftClient }),
    settings: accountSettings(engine),
  });
}

/** The host selects the cache/native reminders adapter; the domain tracks writes and account defaults in one place. */
export function createCorePlanner(
  engine: () => ChatEngine,
  accounts: ReturnType<typeof createCoreAccounts>,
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
