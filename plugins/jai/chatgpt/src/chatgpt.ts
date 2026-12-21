import { createChatGPT, type ChatGPTOptions } from "../../../../packages/providers/src/chatgpt.ts";
import type { ChatGPTAccountSummary } from "../../../../packages/providers/src/chatgpt-accounts.ts";
import { providerRuntime } from "../../../../packages/plugin-host/src/provider-runtime.ts";
import { object } from "../../../../packages/plugin-host/src/provider-wire.ts";
import type { ProviderAccountSummary } from "../../../../packages/plugin-api/src/contracts.ts";

/** OAuth sign-in and credential storage remain in the host. The installed model process sees only its own authorized account and access token. */
export function chatGPTRuntime(fixture?: Pick<ChatGPTOptions, "fetch" | "now" | "sleep">) {
  return providerRuntime(
    (context) => {
      const accounts = {
        list: async (): Promise<ChatGPTAccountSummary[]> => {
          const value = await context.host.call("chatgpt.list", null);
          if (!Array.isArray(value)) throw new Error("Invalid account reply.");
          return value as unknown as ChatGPTAccountSummary[];
        },
        accessToken: async (
          id: string,
          expected: { subject: string; revision: number },
          signal?: AbortSignal,
          options?: { rejected?: string },
        ): Promise<string> => {
          signal?.throwIfAborted();
          const value = await context.host.call("chatgpt.token", {
            id,
            ...expected,
            ...(options?.rejected !== undefined ? { rejected: options.rejected } : {}),
          });
          signal?.throwIfAborted();
          if (object(value) && value.ok === true && typeof value.token === "string")
            return value.token;
          if (object(value) && value.code === "ACCOUNT_REAUTH_REQUIRED")
            throw Object.assign(new Error("ChatGPT requires reauthentication."), {
              code: "ACCOUNT_REAUTH_REQUIRED",
            });
          throw new Error("ChatGPT account is unavailable.");
        },
      };
      const provider = createChatGPT({ ...fixture, accounts });
      const listAccounts = async (): Promise<ProviderAccountSummary[]> => {
        const reply = await context.host.call("chatgpt.accounts", null);
        if (!Array.isArray(reply)) throw new Error("Invalid account reply.");
        return reply as unknown as ProviderAccountSummary[];
      };
      return {
        id: "jai/chatgpt",
        label: "ChatGPT",
        providerIds: ["codex"],
        authority: {
          billing: "subscription",
          sharesResults: true,
          singleActiveAccount: true,
          quotaScope: "account",
          reportsQuota: true,
        },
        routes: ({ pinned, signal } = {}) =>
          pinned && pinned !== "codex" ? Promise.resolve([]) : provider.routes({ signal }),
        async openSession(request) {
          if (request.route.provider !== "codex")
            throw new Error("Route does not belong to ChatGPT.");
          return { session: await provider.open({ ...request, cancelProviderDiscovery: true }) };
        },
        listAccounts,
        async signIn(id) {
          await context.host.call("chatgpt.signIn", id ? { id } : {});
        },
        async useAccount(id) {
          await context.host.call("chatgpt.use", { id });
        },
        async signOut(id) {
          await context.host.call("chatgpt.signOut", { id });
        },
        async status() {
          const found = await listAccounts();
          return [
            {
              id: "codex",
              status: found.some((account) => account.connected && account.inUse !== false)
                ? "connected"
                : "signed-out",
            },
          ];
        },
      };
    },
    [
      "chatgpt.list",
      "chatgpt.accounts",
      { name: "chatgpt.token", timeoutMs: 60_000 },
      "chatgpt.use",
      { name: "chatgpt.signIn", timeoutMs: 600_000 },
      "chatgpt.signOut",
    ],
  );
}
