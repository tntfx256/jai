import type { ChatEngine } from "@jai/engine";
import { createAccounts, type AccountsOptions } from "@jai/accounts/accounts";
import { createGoogleAccounts, type GoogleAccountsOptions } from "@jai/accounts/google";
import { createMicrosoftAccounts, type MicrosoftAccountsOptions } from "@jai/accounts/microsoft";
import { accountSettings } from "./index.ts";

/** User-owned OAuth clients, shared account operations and the engine-owned preferences. */
export function createHostAccounts(
  engine: () => ChatEngine,
  options: Omit<
    AccountsOptions,
    "google" | "microsoft" | "settings" | "legacyStore" | "legacyRecord"
  > &
    Partial<Pick<AccountsOptions, "legacyStore" | "legacyRecord">> & {
      googleClient: GoogleAccountsOptions["client"];
      microsoftClient: MicrosoftAccountsOptions["client"];
      fetch?: GoogleAccountsOptions["fetch"];
      openExternal?: GoogleAccountsOptions["openExternal"];
      now?: () => number;
    },
) {
  const {
    googleClient,
    microsoftClient,
    fetch,
    openExternal,
    now,
    legacyStore,
    legacyRecord,
    ...accountOptions
  } = options;
  const common = { store: options.store, fetch, openExternal, now };
  return createAccounts({
    ...accountOptions,
    legacyStore: legacyStore ?? { getKey: async () => null },
    legacyRecord: legacyRecord ?? { get: () => null, set: (address) => address },
    google: createGoogleAccounts({ ...common, client: googleClient }),
    microsoft: createMicrosoftAccounts({ ...common, client: microsoftClient }),
    settings: accountSettings(engine),
  });
}
