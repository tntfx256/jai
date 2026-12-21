import type { RuntimeContext } from "../../../../packages/plugin-api/src/runtime.ts";
import {
  createKeyedRouters,
  type KeyedRoutersOptions,
} from "../../../../packages/providers/src/keyed-routers.ts";
import { providerRuntime } from "../../../../packages/plugin-host/src/provider-runtime.ts";

const names = { openrouter: "OpenRouter", orcarouter: "OrcaRouter" } as const;
export type KeyedProvider = keyof typeof names;
const secret = { scope: "plugin", key: "api-key" } as const;
/** Each installed gateway runs alone and can ask only for its own lineage's protected API key. */
export function keyedRuntime(
  provider: KeyedProvider,
  fixture?: Pick<KeyedRoutersOptions, "fetch" | "now">,
) {
  return providerRuntime(
    (context: RuntimeContext) => {
      const router = createKeyedRouters({
        ...fixture,
        getKey: async (name) => {
          if (name !== provider) return null;
          const value = await context.host.call("secrets.get", secret);
          if (value !== null && typeof value !== "string")
            throw new Error("Invalid protected-store reply.");
          return value;
        },
      });
      return {
        id: `jai/${provider}`,
        label: names[provider],
        providerIds: [provider],
        authority: {
          billing: "api-key",
          sharesResults: false,
          explicitOnly: true,
          quotaScope: "account",
        },
        routes: ({ pinned, signal } = {}) => {
          signal?.throwIfAborted();
          return pinned && pinned !== provider ? Promise.resolve([]) : router.routes({ provider });
        },
        async openSession(request) {
          if (request.route.provider !== provider)
            throw new Error("Route does not belong to this provider.");
          return { session: await router.open(request) };
        },
        status: async () => (await router.statuses()).filter(({ id }) => id === provider),
        async saveKey(key) {
          await router.validateKey(provider, key);
          context.signal.throwIfAborted();
          await context.host.call("secrets.set", { ...secret, value: key.trim() });
        },
        async removeKey() {
          await context.host.call("secrets.delete", secret);
        },
      };
    },
    ["secrets.get", "secrets.set", "secrets.delete"],
  );
}
