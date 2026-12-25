import type { KeyObject } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createEngine } from "@jai/core-host";
import type {
  ChatEngine,
  ChatEngineOptions,
  PluginInvocation,
  PluginInvocationState,
} from "@jai/engine";
import { createTransport, type Transport } from "@jai/engine/provider-transport";
import { registerCoreTools } from "@jai/engine/tools/core-tools";
import { InstalledDiscovery, installedMemorySearch } from "./installed-discovery.ts";
import type { DiscoveryChange } from "@jai/plugin-api/tools";
import { ToolRegistry } from "@jai/engine/tools/registry";
import { DeveloperLog } from "@jai/plugin-host/developer-log";
import { PluginRefusal } from "@jai/plugin-host/plugin-failure";
import { ManagedTools, type ManagedToolsOptions } from "@jai/plugin-host/managed-tools";
import { sourceNames, type JaiPluginManifest } from "@jai/plugin-api/marketplace";
import { InstalledLedger } from "@jai/plugin-store/ledger";
import { assertKnownArtifact, assertLocalArtifact, initializeTrust } from "@jai/plugin-store/trust";
import { CorePluginRegistry, type PluginContribution } from "@jai/plugin-host/core-registry";
import { InstalledRuntime, type InstalledRuntimeOptions } from "@jai/plugin-host/installed-runtime";
import { InstallSettings } from "@jai/plugin-host/install-settings";
import { savedSettings, settingsService } from "@jai/plugin-host/plugin-settings";
import type { Authority, InstalledBinding, PluginSupervisor } from "@jai/plugin-host/supervisor";
import { prepareDataPaths } from "./data-paths.ts";
import { ownProfile } from "./profile-ownership.ts";
import {
  officialVersion,
  PluginMarketplace,
  type PluginMarketplaceOptions,
} from "./plugin-marketplace.ts";
import { reservedName } from "@jai/plugin-host/served-claims";
import { InstallIntents } from "./plugin-install-intents.ts";
import type { Value } from "@jai/plugin-host/wire";
import type { ClaimBinding } from "@jai/plugin-host/claims";
import { OperationPermissions, type OperationPrompt } from "@jai/plugin-host/operation-permissions";

type EngineHostOptions = Omit<
  ChatEngineOptions,
  | "dbPath"
  | "transport"
  | "pluginInvocationStorage"
  | "routes"
  | "contextManager"
  | "contextSlots"
  | "compactor"
  | "routers"
  | "memory"
  | "memorySlots"
  | "skillSlots"
  | "loggerSlots"
  | "instructionSlots"
  | "memoryOverride"
  | "skills"
  | "skillsOverride"
  | "routerChoice"
  | "routerOverride"
  | "logger"
  | "loggerOverride"
  | "contextOverride"
  | "instructions"
  | "instructionsOverride"
  | "toolRegistry"
  | "toolDiscovery"
  | "planner"
>;

export interface InstalledCoreOptions extends Pick<
  InstalledRuntimeOptions,
  "launcher" | "admission" | "authorizeJournal" | "onUnavailable" | "now" | "installerFault"
> {
  profile: string;
  root: KeyObject;
  marketplaceOrigin: URL;
  fetch: typeof fetch;
  engine?: EngineHostOptions;
  tools?: Pick<ManagedToolsOptions, "host" | "grants">;
  askOperationPermission?(request: OperationPrompt): Promise<boolean>;
  deleteLineageData?(target: { lineage: string; id: string }): Promise<void>;
  /** All adapters are built by the trusted host, with the installed manifest and actual supervisor. */
  prepare(
    engine: ChatEngine,
    supervisor: PluginSupervisor,
    binding: InstalledBinding,
    manifest: JaiPluginManifest,
  ): Promise<PluginContribution>;
  policy(
    engine: ChatEngine,
    manifestFor: (binding: ClaimBinding) => JaiPluginManifest,
    ledger: InstalledLedger,
    supervisor: () => PluginSupervisor,
    transport: Transport,
  ): InstalledRuntimeOptions["policy"];
  onChanged?(): void;
  /** Whether the person saved this key of an installed plugin. */
  hasKey?(binding: InstalledBinding, name: string): Promise<boolean>;
  /** Whether an installed plugin keeps keys for any account. */
  hasAccount?(binding: InstalledBinding): boolean;
  /** Which signed identities the Marketplace labels as official. Without it, none. */
  official?: PluginMarketplaceOptions["official"];
  /** Only JAI run from source: its own plugins may then be unsigned builds. */
  unsignedJaiNames?: PluginMarketplaceOptions["unsignedJaiNames"];
  beforeClose?(engine: ChatEngine): void | Promise<void>;
  withdraw(engine: ChatEngine, bindings: readonly InstalledBinding[]): void | Promise<void>;
}

/** Open only the separately named clean profile. No bundled implementation, credential import or network request is made at startup. */
export async function startInstalledCore(options: InstalledCoreOptions) {
  if (!isAbsolute(options.profile)) throw new Error("Absolute installed Core profile required");
  mkdirSync(options.profile, { recursive: true, mode: 0o700 });
  const profile = realpathSync(options.profile);
  const state = lstatSync(options.profile);
  if (!state.isDirectory() || state.isSymbolicLink() || state.mode & 0o077)
    throw new Error("Unsafe installed Core profile");
  const unlock = ownProfile(profile);
  let engine: ChatEngine | undefined;
  let ledger: InstalledLedger | undefined;
  let runtime: InstalledRuntime | undefined;
  let marketplace: PluginMarketplace | undefined;
  let managedTools: ManagedTools | undefined;
  let discovery: InstalledDiscovery | undefined;
  let permissions: OperationPermissions | undefined;
  let closing: Promise<void> | undefined;
  let ownershipReleased = false;
  let ledgerClosed = false;
  const close = () => {
    if (closing) return closing;
    closing = (async () => {
      const failures: unknown[] = [];
      const attempt = async (operation: () => void | Promise<unknown>) => {
        try {
          await operation();
        } catch (error) {
          failures.push(error);
        }
      };
      marketplace?.close();
      discovery?.suspend();
      engine?.holdPluginAdmission(true);
      // Each independent cleanup runs even if another reported an error.
      await attempt(() => managedTools?.close());
      await attempt(() => engine?.shutdown());
      if (engine) await attempt(() => options.beforeClose?.(engine!));
      if (!ledgerClosed)
        await attempt(async () => {
          if (runtime) await runtime.close();
          else ledger?.close();
          ledgerClosed = true;
        });
      if (engine?.db.isOpen) {
        await attempt(async () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              engine!.whenIdle(),
              new Promise<never>((_, reject) => {
                timer = setTimeout(
                  () => reject(new Error("Core shutdown is waiting for active work")),
                  10_000,
                );
                timer.unref();
              }),
            ]);
            if (engine!.runs.size) throw new Error("Core still has active turns");
            await engine!.close();
          } finally {
            if (timer) clearTimeout(timer);
          }
        });
      }
      await attempt(() => permissions?.close());
      if (ledgerClosed && !engine?.db.isOpen && !ownershipReleased) {
        unlock();
        ownershipReleased = true;
      }
      if (failures.length)
        throw new AggregateError(failures, "Installed Core shutdown needs attention");
    })();
    void closing.catch(() => {
      if (!ownershipReleased) closing = undefined;
    });
    return closing;
  };
  try {
    const transport = createTransport();
    const toolRegistry = new ToolRegistry();
    registerCoreTools(toolRegistry, (slot) => slot !== "memory_search");
    toolRegistry.register("memory_search", installedMemorySearch).select({
      skill_read: "jai-workspace-skill@2",
      ask_user: "jai-questions@2",
    });
    const core = (engine = createEngine({
      ...options.engine,
      dbPath: prepareDataPaths(profile).database,
      logsRoot: join(profile, "logs"),
      transport,
      pluginInvocationStorage: new AsyncLocalStorage<PluginInvocationState>(),
      toolRegistry,
    }));
    core.holdPluginAdmission(true);
    const store = (ledger = new InstalledLedger(profile, initializeTrust(options.root)));
    const settings = new InstallSettings(core.db);
    if (options.tools)
      managedTools = new ManagedTools({
        ...options.tools,
        registry: toolRegistry,
        current: (binding) => runtime?.isApproved(binding) === true,
        onQualifiedUse: (binding, authority, method) =>
          observe(binding, authority, method, null, true),
      });
    discovery = new InstalledDiscovery({
      db: core.db,
      registry: toolRegistry,
      current: (binding) => runtime?.bindingFor(binding.principal) === binding,
      ownerOf: (tool) => managedTools?.ownerOf(tool),
      snapshot: () => toolRegistry.snapshot(core.savedToolSelection()),
    });
    core.toolDiscovery = discovery.host;
    const registry = new CorePluginRegistry(
      core,
      transport,
      async (binding, manifest) => ({
        ...(await options.prepare(core, runtime!.supervisor, binding, manifest)),
        tool: managedTools?.prepare(runtime!.supervisor, binding, manifest),
      }),
      (binding, error) =>
        runtime!.markUnavailable(
          binding,
          error instanceof PluginRefusal ? error.reason : "not-accepted",
        ),
      managedTools,
    );
    const manifestFor = (binding: ClaimBinding) => {
      const lineage = store.read().lineages.find((item) => item.lineage === binding.principal);
      if (
        !lineage?.current ||
        lineage.id !== binding.id ||
        lineage.current.sha256 !== binding.sha256 ||
        lineage.approvalHash !== binding.sha256 ||
        lineage.desired !== "on"
      )
        throw new Error("Plugin binding has no current approved manifest");
      const version = lineage.current;
      if (version.source === "marketplace") {
        if (!version.entry) throw new Error("Missing verified catalog entry");
        assertKnownArtifact(store.trust(), version.entry);
      } else assertLocalArtifact(store.trust(), lineage.id, version.version, version.sha256);
      return version.manifest;
    };
    permissions = new OperationPermissions({
      profile,
      manifest: manifestFor,
      prompt: options.askOperationPermission,
    });
    const permissionContext = (authority: Authority) => {
      const scope = core.currentPluginInvocation();
      const isChat = Boolean(
        core.db.prepare("SELECT 1 FROM chats WHERE id=?").get(authority.chatId),
      );
      return {
        chatId: isChat ? authority.chatId : null,
        turnId: scope?.chatId === authority.chatId ? scope.turnId : authority.turnId,
        planner: isChat && core.isPlannerChat(authority.chatId),
        present:
          authority.userPresent === true ||
          Boolean(scope?.userTurn && scope.chatId === authority.chatId),
        userSent: Boolean(
          scope?.purpose === "turn" && scope.userSent && scope.chatId === authority.chatId,
        ),
      };
    };
    core.on("change", (event: { type: string; removed?: string[] }) => {
      if (event.type === "deleted")
        for (const id of event.removed ?? []) permissions!.deleteChat(id);
    });
    core.skillOperationPermission = (operation, tag, chatId, signal) => {
      const selected = settings.snapshot().values["choice:skills"];
      const [principal, selectedTag] = typeof selected === "string" ? selected.split(":") : [];
      const binding = principal && selectedTag === tag ? runtime?.bindingFor(principal) : undefined;
      if (!binding) throw new Error("Skills plugin permission unavailable");
      return permissions!.authorize(
        binding,
        operation,
        permissionContext({ chatId, ownerChatId: chatId, turnId: "", permissions: new Set() }),
        signal,
      );
    };
    core.skillSavePermission = (proposalId, chatId, save) =>
      permissions!.takeSkillSave(proposalId, chatId, save, (binding) => {
        const selected = settings.snapshot().values["choice:skills"];
        return (
          typeof selected === "string" &&
          selected.startsWith(binding.principal + ":") &&
          runtime?.bindingFor(binding.principal)?.sha256 === binding.sha256
        );
      });
    const policy = options.policy(core, manifestFor, store, () => runtime!.supervisor, transport);
    const uses = new WeakMap<PluginInvocation, Map<string, string>>();
    const qualifyingMethods = new Set([
      "provider.send",
      "provider.managed",
      "context.prepare",
      "router.route",
      "skills.select",
      "instructions.place",
      "logger.close",
      "memory.recallInputs",
      "memory.recall",
      "memory.selectLessons",
      "memory.write",
      "tool.execute",
      "tool.search",
      "tool.read",
      "planner.calendar",
      "planner.todos",
      "planner.mailRead",
      "planner.mailSearch",
    ]);
    const semanticMethods = new Set([
      "context.prepare",
      "router.route",
      "skills.select",
      "instructions.place",
      "logger.close",
      "memory.recall",
      "memory.write",
      "tool.execute",
      "tool.search",
      "tool.read",
    ]);
    const observe = (
      binding: InstalledBinding,
      authority: Authority,
      method: string,
      result: Value,
      qualified = false,
    ) => {
      const scope = core.currentPluginInvocation();
      if (
        !scope ||
        scope.purpose !== "turn" ||
        scope.turnId !== authority.turnId ||
        !qualifyingMethods.has(method) ||
        (semanticMethods.has(method) && !qualified)
      )
        return;
      if (
        result &&
        typeof result === "object" &&
        !Array.isArray(result) &&
        (result.ok === false || result.isError === true)
      )
        return;
      let used = uses.get(scope);
      if (!used) {
        const collected = new Map<string, string>();
        uses.set(scope, collected);
        used = collected;
        core.onPluginInvocationEnd(() => {
          if (core.closed || scope.signal.aborted) return;
          const reply = core.db
            .prepare("SELECT status FROM messages WHERE id=? AND chat_id=?")
            .get(scope.turnId, scope.chatId);
          if (reply?.status !== "complete") return;
          for (const [lineage, hash] of collected)
            void runtime!
              .confirmSuccessfulTurn(lineage, hash)
              .catch(() => console.warn("Plugin update cleanup is pending."));
        });
      }
      used.set(binding.principal, binding.sha256);
    };
    let skillsChoice = settings.snapshot().values["choice:skills"];
    const developerLog = new DeveloperLog(options.now);
    const installed = (runtime = new InstalledRuntime({
      developerLog,
      ledger: store,
      settings,
      launcher: options.launcher,
      admission: options.admission,
      // An older build may have installed one, and Go Back may bring one back: the name is checked here too.
      refusal: ({ id, current }) =>
        reservedName(id) &&
        !options.unsignedJaiNames &&
        !officialVersion(options.official, current, store.trust())
          ? "reserved-name"
          : null,
      policy: {
        ...policy,
        permissionContext,
        authorizeOperation: (binding, operation, context, signal) =>
          permissions!.authorize(binding, operation, context, signal),
        outbound: (binding) =>
          new Map([
            ...policy.outbound(binding),
            ...(managedTools?.outbound(manifestFor(binding)) ?? []),
          ]),
        services: (binding) =>
          new Map([
            ...policy.services(binding),
            ...(managedTools?.services(binding, manifestFor(binding)) ?? []),
          ]),
        base: (binding) =>
          new Map([
            ...(policy.base?.(binding) ?? []),
            [
              "settings.get",
              settingsService((candidate) =>
                savedSettings(
                  manifestFor(candidate),
                  candidate.principal,
                  settings.snapshot().values,
                ),
              ),
            ],
          ]),
        onStatus(binding, status) {
          if (
            status === "off" ||
            status === "revoked" ||
            status === "quarantined" ||
            status === "unavailable"
          )
            permissions!.invalidateLineage(binding.principal);
          policy.onStatus(binding, status);
        },
        onFailure() {
          options.onChanged?.();
        },
        onUse(binding, authority, method, result, qualified) {
          observe(binding, authority, method, result, qualified);
          policy.onUse?.(binding, authority, method, result, qualified);
        },
      },
      environment: (cwd) => {
        const temporary = join(cwd, "tmp");
        mkdirSync(temporary, { recursive: true, mode: 0o700 });
        const info = lstatSync(temporary);
        if (!info.isDirectory() || info.isSymbolicLink() || info.mode & 0o077)
          throw new Error("Unsafe plugin temporary directory");
        return { HOME: cwd, TMPDIR: temporary };
      },
      holdAdmission: (held) => core.holdPluginAdmission(held),
      publish: async (state, values, ready) => {
        const selected = values.values["choice:skills"];
        if (skillsChoice !== selected) {
          permissions!.invalidateSkillSaves();
          skillsChoice = selected;
        }
        discovery!.suspend();
        await registry.publish(state, values, ready);
        const chosen = core.memoryStatus().value;
        const owner =
          chosen === "none@1"
            ? undefined
            : ready.find((binding) => {
                const version = state.lineages.find(
                  (item) => item.lineage === binding.principal,
                )?.current;
                return (
                  version?.manifest.kinds.includes("memory") &&
                  version.manifest.choices.some(
                    (choice) => choice.kind === "memory" && choice.tag === chosen,
                  )
                );
              });
        await discovery!.publish(owner);
        options.onChanged?.();
      },
      revokeGrants: (affected) => discovery!.revokeArtifacts(affected),
      withdraw: async (affected) => {
        for (const binding of affected) permissions!.invalidateLineage(binding.principal);
        discovery!.withdraw(affected);
        await managedTools?.withdraw(affected);
        await options.withdraw(core, affected);
      },
      authorizeJournal: options.authorizeJournal,
      deleteLineageData: options.deleteLineageData,
      now: options.now,
      installerFault: options.installerFault,
      onUnavailable: (id, status) => {
        options.onUnavailable(id, status);
        options.onChanged?.();
      },
    }));
    marketplace = new PluginMarketplace({
      developerLog,
      ledger: store,
      runtime: installed,
      root: options.root,
      origin: options.marketplaceOrigin,
      admission: options.admission,
      fetch: options.fetch,
      now: options.now,
      official: options.official,
      unsignedJaiNames: options.unsignedJaiNames,
      permissionActivity: () => permissions!.activity(),
      hasKey: options.hasKey,
      hasAccount: options.hasAccount,
      connectedProviders: async () => {
        const providers = new Set(
          (await transport.routes({ includeKeys: true, refresh: true })).map(
            (route) => route.provider,
          ),
        );
        return store.read().lineages.flatMap((lineage) => {
          const binding = installed.bindingFor(lineage.lineage);
          if (!binding || lineage.current?.sha256 !== binding.sha256) return [];
          return sourceNames(lineage.current.manifest)
            .providers.filter((provider) => providers.has(provider))
            .map((provider) => ({ lineage: lineage.lineage, hash: binding.sha256, provider }));
        });
      },
    });
    await installed.initialize();
    return {
      engine: core,
      transport,
      ledger: store,
      runtime: installed,
      discovery,
      permissions,
      async changeDiscovery(input: DiscoveryChange) {
        await installed.underAdmissionBarrier(async () => discovery!.change(input));
        return discovery!.settings(input.lineage, input.hash);
      },
      marketplace,
      intents: new InstallIntents(),
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Installed Core startup and cleanup failed");
    }
    throw error;
  }
}
