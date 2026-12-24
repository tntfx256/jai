import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { createNativeShellRunner } from "@jai/native-shell/bash-jobs";
import { toolImage } from "@jai/plugin-api/media";
import { createChatGPTAccountBackend } from "@jai/plugin-host/chatgpt-account-backend";
import type { InstalledBinding } from "@jai/plugin-host/supervisor";
import type { OperationPrompt } from "@jai/plugin-host/operation-permissions";
import { deletePrivateLineageDirectory } from "@jai/plugin-store/data-backup";
import {
  NativeModelServices,
  type NativeModelPermission,
} from "@jai/plugin-host/native-model-services";
import { providerReviews } from "./provider-reviews.ts";
import { preparePrivateProfile } from "./installed-profile.ts";
import type { PathRequest } from "@jai/plugin-host/native-tool-services";
import type { AsyncSafeStorage } from "./router-key-store.ts";
import { pluginSecretStore } from "./plugin-secret-store.ts";
import { utilityPluginLauncher } from "./plugin-utility.ts";
import { isOfficialPublisher, type MarketplaceConfig } from "./marketplace-config.ts";
import {
  startReviewedInstalledCore,
  type ReviewedInstalledCoreOptions,
} from "./reviewed-installed-core.ts";

interface Options {
  config: MarketplaceConfig;
  profile: string;
  workspaceRoot: string;
  bootstrap: string;
  safeStorage: AsyncSafeStorage;
  openExternal(url: string): unknown;
  fetch: typeof fetch;
  engine: ReviewedInstalledCoreOptions["engine"];
  approveShellCommand: Parameters<typeof createNativeShellRunner>[0]["approveShellCommand"];
  allowOutsidePath(request: PathRequest): Promise<boolean>;
  planner?: ReviewedInstalledCoreOptions["planner"];
  onUnavailable(id: string): void;
  onChanged?(): void;
  askNativePermission(request: NativeModelPermission): Promise<boolean>;
  askOperationPermission(request: OperationPrompt): Promise<boolean>;
  now?: ReviewedInstalledCoreOptions["now"];
  installerFault?: ReviewedInstalledCoreOptions["installerFault"];
}
const inside = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
};
const keyFor = (binding: Pick<InstalledBinding, "id" | "principal">, key: string) =>
  "jai.plugin." +
  createHash("sha256")
    .update(JSON.stringify([binding.id, binding.principal, key]))
    .digest("hex");

/** Electron host composition used by the installed-plugin desktop entry. */
export async function startInstalledDesktop(options: Options) {
  preparePrivateProfile(options.profile);
  options = { ...options, profile: realpathSync(options.profile) };
  const secrets = pluginSecretStore(options.profile, options.safeStorage);
  let host: Awaited<ReturnType<typeof startReviewedInstalledCore>>;
  const check = (binding: InstalledBinding) => {
    if (!host.runtime.isApproved(binding)) throw new Error("Plugin approval changed");
  };
  const reviews = providerReviews(options.profile, (binding) =>
    secrets.get(keyFor(binding, "native-api-key"), () => check(binding)),
  );
  const protection = {
    seal: async (plaintext: string) => {
      if (!(await options.safeStorage.isAsyncEncryptionAvailable()))
        throw new Error("Secure storage is unavailable");
      return (await options.safeStorage.encryptStringAsync(plaintext)).toString("base64");
    },
    open: async (ciphertext: string) => {
      if (!(await options.safeStorage.isAsyncEncryptionAvailable()))
        throw new Error("Secure storage is unavailable");
      return (await options.safeStorage.decryptStringAsync(Buffer.from(ciphertext, "base64")))
        .result;
    },
  };
  host = await startReviewedInstalledCore({
    profile: options.profile,
    root: options.config.root,
    marketplaceOrigin: options.config.origin,
    fetch: options.fetch,
    now: options.now,
    installerFault: options.installerFault,
    engine: options.engine,
    launcher: utilityPluginLauncher(options.bootstrap),
    admission: { apiVersion: "1.0.0" },
    authorizeJournal() {},
    onUnavailable: options.onUnavailable,
    onChanged: options.onChanged,
    official: (identity, verifiedPredecessors) =>
      isOfficialPublisher(options.config, identity, verifiedPredecessors),
    askOperationPermission: options.askOperationPermission,
    async deleteLineageHostData(target) {
      const binding = { id: target.id, principal: target.lineage };
      // The committed lifecycle supplies this exact lineage, after stopping its process.
      for (const key of ["native-api-key", "tavily"])
        await secrets.delete(keyFor(binding, key), () => {});
      await deletePrivateLineageDirectory(
        options.profile,
        ["host-accounts", "chatgpt"],
        target.lineage,
      );
      await deletePrivateLineageDirectory(options.profile, ["native-models"], target.lineage);
    },
    secrets,
    planner: options.planner,
    models: {
      review(binding, version) {
        if (
          version.source !== "marketplace" ||
          !version.entry ||
          !isOfficialPublisher(options.config, version.entry.identity, version.publisherAnchors)
        ) {
          const reviewed = reviews.review(binding, version);
          if (reviewed?.kind === "native") {
            mkdirSync(reviewed.configuration.tmp, { recursive: true, mode: 0o700 });
            const state = lstatSync(reviewed.configuration.tmp);
            if (!state.isDirectory() || state.isSymbolicLink() || state.mode & 0o077)
              throw new Error("Unsafe native provider temporary directory");
          }
          return reviewed;
        }
        if (binding.id === "jai/chatgpt") return { kind: "chatgpt" };
        if (binding.id === "jai/openrouter" || binding.id === "jai/orcarouter")
          return {
            kind: "keyed",
            provider: binding.id === "jai/openrouter" ? "openrouter" : "orcarouter",
          };
        return reviews.review(binding, version);
      },
      consent(_binding, invocation) {
        const email = host?.engine.externalEmailContext(invocation.chatId) ?? true;
        const background = Boolean(host?.engine.chatGPTBackgroundConsent && !email);
        return {
          allowed: invocation.userTurn || background,
          backgroundConsent: background,
          billingConsent: invocation.userTurn && invocation.preferred !== "automatic",
          automaticKeyBilling: false,
          incomingEmail: email,
        };
      },
      settingsAllowed: () => true,
      native: (policy) =>
        new NativeModelServices({
          ...policy,
          configuration: reviews.configuration,
          askPermission: (_binding, _authority, request) => options.askNativePermission(request),
        }),
      nativeKey: async (binding, value) => {
        if (value === null)
          await secrets.delete(keyFor(binding, "native-api-key"), () => check(binding));
        else await secrets.set(keyFor(binding, "native-api-key"), value, () => check(binding));
      },
      chatgptBackend: (binding) =>
        createChatGPTAccountBackend({
          profile: options.profile,
          lineage: binding.principal,
          protection,
          openExternal: options.openExternal,
        }),
    },
    tools: {
      grants: (_binding, manifest) => new Set(manifest.operations.map(({ id }) => id)),
      host: (binding, family) => ({
        workspaceRoot: options.workspaceRoot,
        allowPath: async (request) => {
          const root =
            request.execution.workspaceFolder ??
            join(options.workspaceRoot, request.execution.chatId);
          return inside(root, request.canonical) || (await options.allowOutsidePath(request));
        },
        ...(family === "web"
          ? {
              tavilyKey: async () =>
                (await secrets.get(keyFor(binding, "tavily"), () => check(binding))) ?? undefined,
              fetch: options.fetch,
              webDiscoveryAccess: (operation, scope) =>
                host?.discovery.webAccess(binding, operation, scope) ?? null,
            }
          : {}),
        ...(family === "bash"
          ? {
              shell: createNativeShellRunner({
                workspaceRoot: options.workspaceRoot,
                approveShellCommand: options.approveShellCommand,
                wakeOnEnd: true,
                keepRunning: true,
              }),
            }
          : {}),
        picture: async (bytes, name, signal) => (await toolImage(bytes, name, signal)).image,
      }),
    },
  });
  return {
    ...host,
    async modelSettings(lineage, setting) {
      try {
        return await host.modelSettings(lineage, setting);
      } finally {
        if (!["connection", "status", "listAccounts"].includes(setting.kind)) {
          void host.engine.accountChanged();
          options.onChanged?.();
        }
      }
    },
    async readiness() {
      const modelsConnected =
        host.transport.hasProviders() &&
        (await host.transport.routes({ includeKeys: true })).length > 0;
      const contextReady = Boolean(host.engine.contextStatus().system);
      const settings = await host.runtime.settings();
      return {
        modelsConnected,
        contextReady,
        requiredReady: modelsConnected && contextReady,
        settingsRevision: settings.revision,
        // A choice is saved as `lineage:tag`. A plugin with none of its choices saved is installed and does nothing.
        inUse: Object.entries(settings.values).flatMap(([key, value]) =>
          key.startsWith("choice:") && typeof value === "string" ? [value.split(":")[0]!] : [],
        ),
      };
    },
    lineageForProvider(provider: string) {
      return host.marketplace
        .listInstalled()
        .lineages.find((item) => item.status === "ready" && item.manifest.routes.includes(provider))
        ?.lineage;
    },
    async toolSetting(lineage: string, key: string, value: string | null) {
      const binding = host.runtime.bindingFor(lineage);
      const declaration = host.ledger
        .read()
        .lineages.find((item) => item.lineage === lineage)
        ?.current?.manifest.settings.find(
          (setting) => setting.id === key && setting.type === "secret",
        );
      if (!binding || !declaration || binding.id !== "jai/web" || key !== "tavily")
        throw new Error("Protected plugin setting is unavailable");
      const finish = host.discovery.beginKeyChange(binding);
      try {
        if (value === null) await secrets.delete(keyFor(binding, key), () => check(binding));
        else await secrets.set(keyFor(binding, key), value, () => check(binding));
      } finally {
        finish();
      }
    },
    async toolKey(id: string) {
      const item = host.marketplace
        .listInstalled()
        .lineages.find(
          (plugin) =>
            plugin.id === "jai/web" &&
            plugin.status === "ready" &&
            plugin.manifest.settings.some(
              (setting) => setting.id === id && setting.type === "secret",
            ),
        );
      const binding = item && host.runtime.bindingFor(item.lineage);
      return binding ? await secrets.get(keyFor(binding, id), () => check(binding)) : null;
    },
  };
}
