import type { Transport } from "@jai/engine/provider-transport";
import type { JaiPluginManifest, SettingValue } from "@jai/plugin-api/marketplace";
import type { InstalledVersion } from "@jai/plugin-store/ledger";
import { sameIdentity } from "@jai/plugin-store/pack";
import { PluginRefusal } from "@jai/plugin-host/plugin-failure";
import { reviewedOrganizer } from "@jai/plugin-host/served-claims";
import { ClaimRegistry, type ClaimBinding } from "@jai/plugin-host/claims";
import { PluginStorage, type PluginSecretStore } from "@jai/plugin-host/storage";
import {
  InstalledProviders,
  type InstalledProvidersOptions,
  type ProviderSetting,
  type ReviewedProvider,
} from "@jai/plugin-host/installed-providers";
import type { ChatGPTAccountBackend } from "@jai/plugin-host/chatgpt-account-services";
import type { NativeModelServices } from "@jai/plugin-host/native-model-services";
import {
  ACCOUNT_METHODS,
  PluginAccounts,
  type PluginAccountsOptions,
} from "@jai/plugin-host/plugin-accounts";
import { PluginRpcError } from "@jai/plugin-host/wire";
import { StandardSlots } from "@jai/plugin-host/standard-slots";
import {
  plannerMethods,
  plannerProxy,
  type PlannerHostServices,
  type PlannerProxyOptions,
} from "@jai/plugin-host/planner-proxy";
import type { InstalledBinding, Authority } from "@jai/plugin-host/supervisor";
import { startInstalledCore, type InstalledCoreOptions } from "./installed-core.ts";

interface ModelsOptions {
  review(
    binding: InstalledBinding,
    version: InstalledVersion,
    manifest: JaiPluginManifest,
  ): ReviewedProvider | undefined;
  consent: InstalledProvidersOptions["consent"];
  settingsAllowed: InstalledProvidersOptions["settingsAllowed"];
  nativeKey?: InstalledProvidersOptions["nativeKey"];
  chatgptBackend?(binding: InstalledBinding): Promise<ChatGPTAccountBackend>;
  native?(policy: {
    allowed(binding: InstalledBinding, authority: Authority, method: string): boolean;
    modelAllowed(binding: InstalledBinding, authority: Authority, model: string): boolean;
  }): NativeModelServices;
}
export type AccountRequest =
  | { kind: "list" }
  | { kind: "cancel" }
  | { kind: "use" | "signOut"; id: string }
  | { kind: "signIn"; id: string | null };
interface PlannerOptions extends Pick<PlannerProxyOptions, "authorize" | "approve" | "onProgress"> {
  services: PlannerHostServices;
}
export interface ReviewedInstalledCoreOptions extends Omit<
  InstalledCoreOptions,
  "policy" | "prepare" | "withdraw" | "deleteLineageData" | "hasKey" | "hasAccount"
> {
  secrets: PluginSecretStore;
  /** Asks the person before a plugin's sign-in opens the browser, and opens it. Without both no plugin can sign in. */
  signIn?: Pick<PluginAccountsOptions, "confirm" | "openExternal" | "timeoutMs">;
  /** Where an older JAI kept a key of this plugin. It is moved to the plugin's own address. */
  oldKeys?(
    owner: Pick<InstalledBinding, "id" | "principal">,
  ): Parameters<PluginStorage["moveKeys"]>[0];
  models: ModelsOptions;
  planner?: PlannerOptions;
  deleteLineageHostData?(target: { lineage: string; id: string }): Promise<void>;
}

/** Desktop composition of verified standard slots, Models, native tool host capabilities and optional Planner services. */
export async function startReviewedInstalledCore(options: ReviewedInstalledCoreOptions) {
  let slots: StandardSlots;
  let providers: InstalledProviders;
  let native: NativeModelServices | undefined;
  let transport: Transport;
  const accountBackends = new Map<string, ChatGPTAccountBackend>();
  const bindings = new Map<string, InstalledBinding>();
  const organizers = new Map<string, ReturnType<typeof plannerProxy>>();
  let review: InstalledProvidersOptions["review"];
  let storage: PluginStorage;
  let accounts: PluginAccounts;
  const check = (binding: InstalledBinding) => () => {
    if (!host.runtime.isApproved(binding)) throw new Error("Plugin approval changed");
  };
  const host = await startInstalledCore({
    ...options,
    hasAccount: (binding) => storage.hasAccount(binding),
    hasKey: async (binding, name) => (await storage.key(binding, name, check(binding))) !== null,
    async deleteLineageData(target) {
      await storage.deleteLineage(target.id, target.lineage);
      await options.deleteLineageHostData?.(target);
    },
    policy(engine, manifestFor, ledger, supervisor, providerTransport) {
      transport = providerTransport;
      const current = (binding: ClaimBinding) => {
        try {
          manifestFor(binding);
          return true;
        } catch {
          return false;
        }
      };
      review = (binding, manifest) => {
        if (!current(binding)) return undefined;
        const version = ledger
          .read()
          .lineages.find((item) => item.lineage === binding.principal)?.current;
        if (!version) return undefined;
        return options.models.review(binding, version, manifest);
      };
      slots = new StandardSlots(engine);
      const claims = new ClaimRegistry(engine.db, current);
      storage = new PluginStorage(
        engine.db,
        {
          current,
          // Plugins get only the calls in `base`. Keys that belong to one chat, and storage.*, are not connected.
          allowed: () => false,
          ownsChat: () => false,
          signingIn: (binding, authority) => accounts.signingIn(binding, authority),
        },
        options.secrets,
      );
      void storage.moveKeys(
        ledger
          .read()
          .lineages.flatMap(
            ({ id, lineage }) => options.oldKeys?.({ id, principal: lineage }) ?? [],
          ),
      );
      accounts = new PluginAccounts({
        supervisor,
        label: (binding) => manifestFor(binding).label,
        confirm: async () => false,
        openExternal: () => {
          throw new Error("Opening the browser is unavailable");
        },
        ...options.signIn,
        forget: (binding, account) => storage.deleteAccount(binding, account),
      });
      native = options.models.native?.({
        allowed: (binding, authority, method) => providers.allowed(binding, authority, method),
        modelAllowed: (binding, authority, model) =>
          providers.modelAllowed(binding, authority, model),
      });
      providers = new InstalledProviders({
        engine,
        supervisor,
        claims,
        storage,
        current,
        review,
        samePublisher(earlier, binding) {
          // The list of plugins keeps an install's publisher, also after Delete Data.
          const { lineages } = ledger.read();
          const before = lineages.find((item) => item.lineage === earlier)?.identity;
          const now = lineages.find((item) => item.lineage === binding.principal)?.identity;
          return Boolean(before && now && sameIdentity(before, now));
        },
        chatgpt: (binding) => accountBackends.get(binding.principal),
        native,
        nativeKey: options.models.nativeKey,
        consent: options.models.consent,
        settingsAllowed: options.models.settingsAllowed,
      });
      return {
        current,
        outbound(binding) {
          const manifest = manifestFor(binding);
          return new Map([
            ...slots.outbound(manifest),
            ...providers.outbound(binding, manifest),
            ...(manifest.signIn ? ACCOUNT_METHODS : []),
            ...(reviewedOrganizer(manifest) && options.planner ? plannerMethods : []),
          ]);
        },
        services(binding) {
          const manifest = manifestFor(binding);
          return new Map([
            ...slots.services(manifest),
            ...providers.services(binding, manifest),
            ...(reviewedOrganizer(manifest) && options.planner
              ? options.planner.services.services()
              : []),
          ]);
        },
        base: () => new Map([...storage.base(), ...accounts.services()]),
        onStatus(binding, status) {
          if (
            status === "off" ||
            status === "revoked" ||
            status === "quarantined" ||
            status === "unavailable"
          )
            void native?.stopBinding(binding).catch(() => {});
        },
      };
    },
    async prepare(_engine, supervisor, binding, manifest) {
      const standard = await slots.prepare(supervisor, binding, manifest);
      if (manifest.kinds.includes("provider")) {
        if (
          review(binding, manifest)?.kind === "chatgpt" &&
          !accountBackends.has(binding.principal) &&
          options.models.chatgptBackend
        )
          accountBackends.set(binding.principal, await options.models.chatgptBackend(binding));
        const models = await providers.prepare(binding, manifest);
        if (!models.providers.length)
          throw new PluginRefusal("provider-review", "No reviewed provider interface is available");
        bindings.set(binding.principal, binding);
        return { ...standard, ...models };
      }
      if (manifest.kinds.includes("organizer")) {
        if (!reviewedOrganizer(manifest))
          throw new Error(
            "Organizer operation declarations were not approved for the Planner adapter",
          );
        if (!options.planner) throw new Error("Planner host services are unavailable");
        const organizer = plannerProxy({ supervisor, binding, ...options.planner });
        organizers.set(binding.principal, organizer);
        return { ...standard, planner: organizer.factory };
      }
      return standard;
    },
    async withdraw(_engine, affected) {
      accounts.cancel(affected.map((binding) => binding.principal));
      for (const binding of affected) {
        bindings.delete(binding.principal);
        organizers.delete(binding.principal);
        accountBackends.delete(binding.principal);
      }
      await providers.withdraw(affected);
      transport.invalidateRoutes();
    },
    async beforeClose(engine) {
      accounts?.cancel();
      if (providers) await providers.withdraw([...bindings.values()]);
      await native?.close();
      await options.beforeClose?.(engine);
    },
  });
  return {
    ...host,
    key: (binding: InstalledBinding, name: string, check: () => void) =>
      storage.key(binding, name, check),
    setKey: (binding: InstalledBinding, name: string, value: string | null, check: () => void) =>
      storage.setKey(binding, name, value, check),
    /** One setting from the plugin's form: a key goes to the protected store, everything else to the saved settings. */
    async setPluginSetting(lineage: string, id: string, value: SettingValue | null) {
      const binding = host.runtime.bindingFor(lineage);
      const manifest = host.ledger.read().lineages.find((item) => item.lineage === lineage)
        ?.current?.manifest;
      const declared = manifest?.settings.find((setting) => setting.id === id);
      if (!binding || !manifest || !declared) throw new Error("Plugin setting is unavailable");
      if (declared.type !== "secret")
        return host.marketplace.changePluginSetting(lineage, id, value);
      // A model's key also changes its account, so it has its own way in: modelSettings.
      if (manifest.kinds.includes("provider") || (value !== null && typeof value !== "string"))
        throw new Error("Plugin setting is unavailable");
      const finish = host.discovery.beginKeyChange(binding);
      try {
        await storage.setKey(binding, id, value || null, check(binding));
      } finally {
        finish();
        options.onChanged?.();
      }
    },
    /** The window that showed the sign-in is gone, so nobody could cancel it. */
    cancelSignIn: () => accounts.cancel(),
    /** What the person does with a plugin's accounts in its form. */
    async pluginAccount(lineage: string, request: AccountRequest) {
      // Also for a plugin that is stopping, or can't be used any more.
      if (request.kind === "cancel") return accounts.cancel([lineage]);
      const binding = host.runtime.bindingFor(lineage);
      const manifest = host.ledger.read().lineages.find((item) => item.lineage === lineage)
        ?.current?.manifest;
      if (!binding || !manifest?.signIn) throw new Error("Plugin accounts are unavailable");
      if (request.kind === "list") return accounts.list(binding);
      try {
        if (request.kind === "use") return await accounts.use(binding, request.id);
        if (request.kind === "signOut")
          return { told: await accounts.signOut(binding, request.id) };
        await accounts.signIn(binding, request.id);
        return { signedIn: true };
      } catch (error) {
        // The person pressed Cancel, here or in the question, which is not a failure.
        if (
          request.kind === "signIn" &&
          error instanceof PluginRpcError &&
          error.code === "CANCELLED"
        )
          return { signedIn: false };
        if (request.kind === "signIn" && error instanceof PluginRpcError && error.code === "BUSY")
          return { signedIn: false, busy: true };
        throw error;
      } finally {
        options.onChanged?.();
      }
    },
    async modelSettings(lineage: string, setting: ProviderSetting) {
      const perform = async () => {
        const binding = bindings.get(lineage);
        if (!binding) throw new Error("Model provider is unavailable");
        try {
          return await providers.settings(binding, setting);
        } finally {
          host.transport.invalidateRoutes();
        }
      };
      // Credential changes exclude provider review but never delay trust reconciliation.
      // Sign-in cancellation must still reach an in-progress sign-in.
      return ["connection", "status", "listAccounts", "cancelSignIn"].includes(setting.kind)
        ? perform()
        : host.runtime.withConnectionMutation(perform);
    },
    organizer(lineage: string) {
      return organizers.get(lineage);
    },
  };
}
