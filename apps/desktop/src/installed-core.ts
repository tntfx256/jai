import type { KeyObject } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createEngine } from "@jai/core-host";
import type { ChatEngine, ChatEngineOptions, PluginInvocationState } from "@jai/engine";
import { createTransport } from "@jai/engine/provider-transport";
import type { JaiPluginManifest } from "@jai/plugin-api/marketplace";
import { InstalledLedger } from "@jai/plugin-store/ledger";
import { initializeTrust } from "@jai/plugin-store/trust";
import { CorePluginRegistry, type PluginContribution } from "@jai/plugin-host/core-registry";
import { InstalledRuntime, type InstalledRuntimeOptions } from "@jai/plugin-host/installed-runtime";
import { InstallSettings } from "@jai/plugin-host/install-settings";
import type { InstalledBinding, PluginSupervisor } from "@jai/plugin-host/supervisor";
import { prepareDataPaths } from "./data-paths.ts";
import { ownProfile } from "./profile-ownership.ts";
import { PluginMarketplace } from "./plugin-marketplace.ts";
import { InstallIntents } from "./plugin-install-intents.ts";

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
  | "planner"
>;

export interface InstalledCoreOptions extends Pick<
  InstalledRuntimeOptions,
  "launcher" | "admission" | "authorizeJournal" | "onUnavailable"
> {
  profile: string;
  root: KeyObject;
  marketplaceOrigin: URL;
  fetch: typeof fetch;
  engine?: EngineHostOptions;
  /** All adapters are built by the trusted host, with the installed manifest and actual supervisor. */
  prepare(
    engine: ChatEngine,
    supervisor: PluginSupervisor,
    binding: InstalledBinding,
    manifest: JaiPluginManifest,
  ): Promise<PluginContribution>;
  policy(engine: ChatEngine): InstalledRuntimeOptions["policy"];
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
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      marketplace?.close();
      try {
        await engine?.shutdown();
      } finally {
        try {
          if (runtime) await runtime.close();
          else ledger?.close();
        } finally {
          try {
            engine?.close();
          } finally {
            unlock();
          }
        }
      }
    })());
  try {
    const transport = createTransport();
    const core = (engine = createEngine({
      ...options.engine,
      dbPath: prepareDataPaths(profile).database,
      logsRoot: join(profile, "logs"),
      transport,
      pluginInvocationStorage: new AsyncLocalStorage<PluginInvocationState>(),
    }));
    core.holdPluginAdmission(true);
    const store = (ledger = new InstalledLedger(profile, initializeTrust(options.root)));
    const settings = new InstallSettings(core.db);
    const registry = new CorePluginRegistry(
      core,
      transport,
      (binding, manifest) => options.prepare(core, runtime!.supervisor, binding, manifest),
      (binding) => runtime!.markUnavailable(binding),
    );
    const installed = (runtime = new InstalledRuntime({
      ledger: store,
      settings,
      launcher: options.launcher,
      admission: options.admission,
      policy: options.policy(core),
      environment: (cwd) => {
        const temporary = join(cwd, "tmp");
        mkdirSync(temporary, { recursive: true, mode: 0o700 });
        const info = lstatSync(temporary);
        if (!info.isDirectory() || info.isSymbolicLink() || info.mode & 0o077)
          throw new Error("Unsafe plugin temporary directory");
        return { HOME: cwd, TMPDIR: temporary };
      },
      holdAdmission: (held) => core.holdPluginAdmission(held),
      publish: (state, values, ready) => registry.publish(state, values, ready),
      withdraw: (affected) => options.withdraw(core, affected),
      authorizeJournal: options.authorizeJournal,
      onUnavailable: options.onUnavailable,
    }));
    marketplace = new PluginMarketplace({
      ledger: store,
      runtime: installed,
      root: options.root,
      origin: options.marketplaceOrigin,
      admission: options.admission,
      fetch: options.fetch,
    });
    await installed.initialize();
    return {
      engine: core,
      transport,
      ledger: store,
      runtime: installed,
      marketplace,
      intents: new InstallIntents(),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
