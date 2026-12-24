import type { IpcMainInvokeEvent } from "electron";
import { parseInstallLink } from "@jai/plugin-api/marketplace-links";
import type { protectIpc } from "./trusted-ipc.ts";
import type { PluginMarketplace } from "./plugin-marketplace.ts";
import type { InstallIntents } from "./plugin-install-intents.ts";
import type { DiscoveryChange, DiscoverySettings } from "@jai/plugin-api/tools";
import type { AccountRequest } from "./reviewed-installed-core.ts";
import type { SettingValue } from "@jai/plugin-api/marketplace";
import type { ProviderSetting } from "@jai/plugin-host/installed-providers";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const text = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= limit;
const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
function replacements(value: unknown): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 128 ||
    !value.every(uuid) ||
    new Set(value).size !== value.length
  )
    throw new Error("Invalid replacement approval");
  return value;
}

/** Why a connection change failed, as far as the renderer may know: a fixed code, never the provider's text or the key. */
const connectionFailures = new Set([
  "KEY_REJECTED",
  "KEY_CREDITS",
  "ACCESS_DENIED",
  "QUOTA_EXHAUSTED",
  "RATE_LIMITED",
  "PERMISSION_DENIED",
]);
/** An error's `code` does not cross `ipcRenderer.invoke`, so a known one is returned as data. */
async function connectionChange(change: Promise<unknown>) {
  try {
    return await change;
  } catch (error) {
    const { code, transient } = error as { code?: unknown; transient?: unknown };
    const failed =
      typeof code === "string" && connectionFailures.has(code)
        ? code
        : transient === true
          ? "TEMPORARY"
          : null;
    if (!failed) throw error;
    console.warn("Provider connection failed:", failed);
    return { failed };
  }
}

/** What each plugin is chosen for. A choice is saved as `lineage:tag`; a plugin with none of its choices saved is installed only. */
export function choicesInUse(values: Readonly<Record<string, unknown>>) {
  return Object.entries(values).flatMap(([key, value]) =>
    key.startsWith("choice:") && typeof value === "string"
      ? [{ kind: key.split(":")[1]!, lineage: value.split(":")[0]! }]
      : [],
  );
}

/** The renderer sees verified catalog IDs and opaque review tokens. File selection and session identity belong to main. */
export function registerMarketplaceIpc(options: {
  ipc: Pick<ReturnType<typeof protectIpc>, "handle" | "removeHandler">;
  marketplace: PluginMarketplace;
  intents: InstallIntents;
  sessionFor(event: IpcMainInvokeEvent): string | undefined;
  pickLocal(mode: "archive" | "folder"): Promise<string | null>;
  pickOffline?(): Promise<readonly string[] | null>;
  readiness?(): Promise<{
    modelsConnected: boolean;
    contextReady: boolean;
    requiredReady: boolean;
    settingsRevision: string;
    inUse: { kind: string; lineage: string }[];
  }>;
  modelSetting?(lineage: string, setting: ProviderSetting): Promise<unknown>;
  discoverySettings?(lineage: string, hash: string): DiscoverySettings;
  discoveryChange?(input: DiscoveryChange): Promise<DiscoverySettings>;
  pluginAccount?(lineage: string, request: AccountRequest): Promise<unknown>;
  pluginSetting?(lineage: string, id: string, value: SettingValue | null): Promise<void>;
}) {
  const { ipc, marketplace, intents } = options;
  const channels: string[] = [];
  const bind = (
    channel: string,
    listener: (session: string, input: unknown, event: IpcMainInvokeEvent) => unknown,
  ) => {
    channels.push(channel);
    ipc.handle(channel, (event, input) => {
      const session = options.sessionFor(event);
      if (!session) throw new Error("Marketplace session is unavailable");
      return listener(session, input, event);
    });
  };
  bind("jai:marketplace-readiness", () => {
    if (!options.readiness) throw new Error("Installed Core is unavailable");
    return options.readiness();
  });
  bind("jai:marketplace-model-setting", (_session, input) => {
    if (!options.modelSetting || !object(input) || !uuid(input.lineage) || !object(input.setting))
      throw new Error("Invalid provider setting");
    const setting = input.setting;
    const kind = setting.kind;
    if (
      kind === "connection" ||
      kind === "status" ||
      kind === "listAccounts" ||
      kind === "cancelSignIn"
    )
      return options.modelSetting(input.lineage, { kind });
    if (kind === "removeKey")
      return connectionChange(options.modelSetting(input.lineage, { kind }));
    if (kind === "saveKey" && text(setting.key, 1024) && /^[!-~]+$/.test(setting.key))
      return connectionChange(options.modelSetting(input.lineage, { kind, key: setting.key }));
    if ((kind === "useAccount" || kind === "signOut") && text(setting.accountId, 512))
      return connectionChange(
        options.modelSetting(input.lineage, { kind, accountId: setting.accountId }),
      );
    if (kind === "signIn" && (setting.accountId === undefined || text(setting.accountId, 512)))
      return connectionChange(
        options.modelSetting(input.lineage, { kind, accountId: setting.accountId }),
      );
    throw new Error("Invalid provider setting");
  });
  bind("jai:marketplace-choice", (_session, input) => {
    if (
      !object(input) ||
      !uuid(input.lineage) ||
      !text(input.kind, 32) ||
      (input.tag !== null && !text(input.tag, 128)) ||
      (input.revision !== undefined && !text(input.revision, 128))
    )
      throw new Error("Invalid plugin choice");
    return marketplace.changeChoice({
      lineage: input.lineage,
      kind: input.kind,
      tag: input.tag,
      revision: input.revision,
    });
  });
  bind("jai:marketplace-discovery-settings", (_session, input) => {
    if (
      !options.discoverySettings ||
      !object(input) ||
      !uuid(input.lineage) ||
      typeof input.hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(input.hash)
    )
      throw new Error("Invalid discovery settings request");
    return options.discoverySettings(input.lineage, input.hash);
  });
  bind("jai:marketplace-discovery-change", (_session, input) => {
    if (
      !options.discoveryChange ||
      !object(input) ||
      !uuid(input.lineage) ||
      typeof input.hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(input.hash) ||
      typeof input.source !== "string" ||
      !/^[0-9a-f]{64}$/.test(input.source) ||
      typeof input.enabled !== "boolean"
    )
      throw new Error("Invalid discovery grant request");
    return options.discoveryChange({
      lineage: input.lineage,
      hash: input.hash,
      source: input.source,
      enabled: input.enabled,
    });
  });
  bind("jai:marketplace-settings", (_session, input) => {
    if (!uuid(input)) throw new Error("Invalid plugin settings request");
    return marketplace.pluginSettings(input);
  });
  bind("jai:marketplace-setting", (_session, input) => {
    if (
      !options.pluginSetting ||
      !object(input) ||
      !uuid(input.lineage) ||
      !text(input.id, 128) ||
      !(
        input.value === null ||
        typeof input.value === "boolean" ||
        (typeof input.value === "number" && Number.isFinite(input.value)) ||
        (typeof input.value === "string" &&
          input.value.length <= 16384 &&
          !input.value.includes("\0"))
      )
    )
      throw new Error("Invalid plugin setting");
    return options.pluginSetting(input.lineage, input.id, input.value);
  });
  bind("jai:marketplace-account", (_session, input) => {
    if (!options.pluginAccount || !object(input) || !uuid(input.lineage))
      throw new Error("Invalid plugin account request");
    const { kind, id } = input;
    if (kind === "list" || kind === "cancel") return options.pluginAccount(input.lineage, { kind });
    if ((kind === "use" || kind === "signOut") && text(id, 256))
      return options.pluginAccount(input.lineage, { kind, id });
    if (kind === "signIn" && (id === null || text(id, 256)))
      return options.pluginAccount(input.lineage, { kind, id });
    throw new Error("Invalid plugin account request");
  });
  bind("jai:marketplace-developer-log", (_session, input) => {
    if (!object(input) || !uuid(input.lineage) || typeof input.clear !== "boolean")
      throw new Error("Invalid developer log request");
    return marketplace.readDeveloperLog(input.lineage, input.clear);
  });
  bind("jai:marketplace-list", () => marketplace.listInstalledForReview());
  bind("jai:marketplace-refresh", (_session, input) => {
    if (input !== undefined && typeof input !== "boolean")
      throw new Error("Invalid refresh request");
    return marketplace.refresh(input === true);
  });
  bind("jai:marketplace-prepare", (session, input) => {
    if (
      !object(input) ||
      (input.kind !== "plugin" && input.kind !== "pack") ||
      !text(input.id, 129) ||
      !text(input.version, 128) ||
      typeof input.sha256 !== "string" ||
      !/^([0-9a-f]{64})$/.test(input.sha256)
    )
      throw new Error("Invalid catalogue selection");
    if (
      !parseInstallLink(`jai://${input.kind === "plugin" ? "install" : "install-pack"}/${input.id}`)
    )
      throw new Error("Invalid catalogue identity");
    return marketplace.prepareCatalog(session, {
      kind: input.kind,
      id: input.id,
      version: input.version,
      sha256: input.sha256,
      replacements: replacements(input.replacements),
    });
  });
  bind("jai:marketplace-local", async (session, input, event) => {
    if (
      !object(input) ||
      (input.mode !== "archive" && input.mode !== "folder" && input.mode !== "offline") ||
      typeof input.linked !== "boolean" ||
      (input.linked && input.mode !== "folder") ||
      (input.reuseLineage !== undefined && (!uuid(input.reuseLineage) || input.mode === "offline"))
    )
      throw new Error("Invalid local selection");
    const approvedReplacements = replacements(input.replacements);
    if (input.mode === "offline") {
      if (!options.pickOffline) throw new Error("Offline Marketplace import is unavailable");
      const selected = await options.pickOffline();
      if (options.sessionFor(event) !== session)
        throw new Error("Marketplace session changed during file selection");
      return selected === null
        ? null
        : marketplace.prepareOfflineSelection(session, selected, approvedReplacements);
    }
    const selected = await options.pickLocal(input.mode);
    if (options.sessionFor(event) !== session)
      throw new Error("Marketplace session changed during file selection");
    return selected === null
      ? null
      : marketplace.prepareLocalSelection(
          session,
          selected,
          input.linked,
          input.reuseLineage,
          approvedReplacements,
        );
  });
  bind("jai:marketplace-lifecycle", (session, input) => {
    if (!object(input)) throw new Error("Invalid lifecycle operation");
    if (input.kind === "rollback")
      return marketplace.prepareLifecycle(session, { kind: "rollback" });
    if (
      (input.kind !== "off" &&
        input.kind !== "on" &&
        input.kind !== "remove" &&
        input.kind !== "remove-pack" &&
        input.kind !== "remove-direct" &&
        input.kind !== "delete-data" &&
        input.kind !== "reapprove" &&
        input.kind !== "refresh-link") ||
      !uuid(input.target)
    )
      throw new Error("Invalid lifecycle operation");
    return marketplace.prepareLifecycle(session, { kind: input.kind, target: input.target });
  });
  bind("jai:marketplace-approve", (session, input) => {
    if (!uuid(input)) throw new Error("Invalid installation review");
    return marketplace.approve(session, input);
  });
  bind("jai:marketplace-cancel", (session, input) => {
    if (input !== undefined && !uuid(input)) throw new Error("Invalid installation review");
    marketplace.cancel(session, input);
  });
  bind("jai:marketplace-intent", (session) => {
    intents.ready(session);
    return marketplace.catalogReady()
      ? intents.next(session, (link) => marketplace.known(link.kind, link.id))
      : null;
  });
  bind("jai:marketplace-intent-closed", (session, input) => {
    if (!uuid(input)) throw new Error("Invalid install intent");
    return intents.acknowledge(session, input);
  });
  return () => {
    for (const channel of channels) ipc.removeHandler(channel);
  };
}
